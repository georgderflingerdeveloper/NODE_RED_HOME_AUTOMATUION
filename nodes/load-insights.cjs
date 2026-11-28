'use strict';
const ledger=require('./load-ledger.cjs');
const {shape,meter,hour}=require('./load-profile.cjs');

function setFeedback(db,run,correct) {
 if(typeof correct!=='boolean')throw Error('Bitte die Zuordnung bestätigen oder verneinen.');
 const result=db.prepare('UPDATE load_match SET correct=? WHERE run=?').run(Number(correct),run);
 if(!result.changes)throw Error('Für diesen Lauf liegt kein Vorschlag vor.');
 const record=db.prepare("SELECT * FROM load_run WHERE id=? AND state='observed'").get(run);
 if(!record)return;
 if(!correct && record.source==='Lichtrückmeldung · bestätigte Differenzmessung'){
  db.prepare('DELETE FROM load_segment WHERE run=?').run(run);
  db.prepare("UPDATE load_run SET wh=NULL,source='Lichtrückmeldung' WHERE id=?").run(run);
 }else if(correct)fillConfirmed(db,record);
}
function fillConfirmed(db,r){
 if(r.wh!=null)return false;
 const match=db.prepare('SELECT watts FROM load_match WHERE run=? AND correct=1 AND measured_end=?').get(r.id,r.end);
 if(!Number.isFinite(match?.watts) || r.end<=r.start || db.prepare('SELECT 1 FROM load_segment WHERE run=?').get(r.id))return false;
 db.prepare('INSERT INTO load_segment(run,start,end,watts) VALUES(?,?,?,?)').run(r.id,r.start,r.end,match.watts);
 db.prepare("UPDATE load_run SET wh=?,source='Lichtrückmeldung · bestätigte Differenzmessung' WHERE id=?").run(match.watts*(r.end-r.start)/hour,r.id);
 ledger.job(db,'Lichtverbrauch zuordnen','Bestätigte Smartmeterdifferenz zeitanteilig auf das gemeldete Einschaltintervall angewandt.',{run:r.id,from:r.start,to:r.end});
 return true;
}

function analyzeLight(db,now) {
 // The monitor can extend an observed run. Revisit it only if its end changed.
 const run=db.prepare(`SELECT r.* FROM load_run r LEFT JOIN load_match m ON m.run=r.id
  WHERE r.state='observed' AND r.end<=? AND (m.run IS NULL OR m.measured_end<>r.end)
  ORDER BY r.end DESC LIMIT 1`).get(now-100000);
 if(!run)return;
 const measured=run.end-run.start>48*hour ? {issue:'Messfenster länger als 48 Stunden.'} :
  shape(meter(db,run.start-100000,run.end+100000),run.start,run.end,'light');
 const rating=db.prepare('SELECT watts FROM load_active_rating WHERE device=? AND at<=? ORDER BY at DESC,id DESC LIMIT 1').get(run.device,run.start);
 const watts=measured.watts??null;
 const similarity=watts!==null && rating?.watts>0 ? Math.min(watts,rating.watts)/Math.max(watts,rating.watts) : null;
 db.prepare(`INSERT INTO load_match(run,device,measured_end,similarity,watts,detail) VALUES(?,?,?,?,?,?)
  ON CONFLICT(run) DO UPDATE SET measured_end=excluded.measured_end,similarity=excluded.similarity,
  watts=excluded.watts,detail=excluded.detail,correct=NULL`).run(run.id,run.device,run.end,similarity,watts,
  measured.issue || 'Laständerung auf L'+measured.phase+' während der Lichtrückmeldung.');
 ledger.job(db,'Lichtrückmeldung prüfen',measured.issue||'Phasendifferenz '+Math.round(watts)+' W als Prüfvorschlag gespeichert.',{run:run.id,from:run.start,to:run.end,status:measured.issue?'unklar':'zur Prüfung'});
}

function evidence(db) {
 const rows=db.prepare(`SELECT m.device,count(*) n,sum(m.correct) hits FROM load_match m JOIN load_run r ON r.id=m.run
  WHERE m.correct IS NOT NULL AND r.state<>'removed' GROUP BY m.device`).all();
 return new Map(rows.map(row=>[row.device,row]));
}
function describe(row,votes) {
 const n=votes?.n||0;
 return {...row,examples:n,correctExamples:votes?.hits||0,
  probability:n>=3 ? Math.round(100*(votes.hits+1)/(n+2)) : null};
}

function period(db,from,to,now) {
 const rows=db.prepare(`SELECT r.id,r.device,d.name,d.room,r.program,r.state,r.source,
   max(r.start,?) start,min(coalesce(r.end,?),?) end,m.similarity,m.watts,m.device proposed,m.detail,m.correct
  FROM load_run r JOIN load_device d ON d.id=r.device LEFT JOIN load_match m ON m.run=r.id
  WHERE r.start<? AND coalesce(r.end,?)>? AND r.state IN
   ('observed','recording','review','saved','learned','confirmed','automatic','candidate')
  ORDER BY r.start DESC,r.id DESC`).all(from,now,to,to,now,from);
 const votes=evidence(db);
 return rows.map(r=>describe(r,votes.get(r.proposed)));
}
function saveHint(db,b,now){
 const note=typeof b.note==='string'?b.note.trim():'';
 if(!Number.isSafeInteger(b.from)||!Number.isSafeInteger(b.to)||b.from<=0||b.to<=b.from||b.from>now||b.to>now+86400000||
    !note||note.length>250)throw Error('Bitte einen gültigen Zeitraum und einen Hinweis mit bis zu 250 Zeichen angeben.');
 db.prepare('INSERT OR IGNORE INTO load_period_hint(start,end,note) VALUES(?,?,?)').run(b.from,b.to,note);
}
function hints(db,from,to){
 return db.prepare('SELECT id,start,end,note FROM load_period_hint WHERE end>? AND start<? ORDER BY start DESC,id DESC').all(from,to);
}
module.exports={fillConfirmed,saveHint,hints,analyzeLight,evidence,describe,period,setFeedback};
