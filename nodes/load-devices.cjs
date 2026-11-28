'use strict';
const {meter,shape,distance,hour,minute,label,median}=require('./load-profile.cjs');
const io=require('./living-room-io.cjs');
const night=require('./load-night.cjs');
const insights=require('./load-insights.cjs');
const pi=require('./home-automation-piante-room.js');
const rooms={ante:'Vorhaus',upper:'Galerie oben',bath:'Bad'};
function channels(){
 const items=io.lights.map(l=>({key:'living/'+l.id,name:l.name,room:'Wohnzimmer',single:l.channels.length===1,side:l.serial===io.west?'west':'east'}));
 for(const [key,roomName] of Object.entries(rooms)){
  pi.rooms[key].names.forEach((name,index)=>{
   if(key==='ante' && [2,3].includes(index))return; // dieselben Ausgänge wie Galerie oben
   items.push({key:key+'/'+index,name,room:roomName,single:true,side:'ante'});
  });
 }
 return items;
}
const inputs=channels();
const cloudAnalysis=require('./load-cloud.cjs');
function fail(message){throw new Error(message);}
function text(v){return String(v??'').trim().slice(0,100);}
function stamp(v){const t=Number(v);if(!Number.isSafeInteger(t)||t<=0||t>Date.now()+1000)fail('Zeitpunkt ungültig.');return t;}
function number(v,max){if(typeof v!=='number'||!Number.isFinite(v)||v<0||v>max)fail('Zahlenwert ungültig.');return v;}
function initialize(db,now=Date.now()){
 // Older releases stored ratings without a run ID. Link only uniquely attributable measurements.
 db.exec(`INSERT OR IGNORE INTO load_rating_origin(rating,run)
  SELECT a.id,min(r.id) FROM load_rating a JOIN load_run r ON r.device=a.device
  LEFT JOIN load_cloud c ON c.run=r.id WHERE r.state='learned' AND r.end<=a.at AND (
    (a.source='Cloud-Musteranalyse' AND c.status='done' AND a.watts=c.watts AND abs(a.at-c.finished)<=1000) OR
    (a.source='Differenzmessung' AND c.run IS NULL AND abs(a.watts-r.wh*3600000./(r.end-r.start))<0.01))
  GROUP BY a.id HAVING count(*)=1`);
 const q=db.prepare("INSERT OR IGNORE INTO load_device(name,kind,since) VALUES(?,'cycle',?)");
 for(const n of ['Waschmaschine','Geschirrspüler'])q.run(n,now);
}
function measure(db,r,dev){
 if(r.interference)return {issue:'Überlagerung durch einen weiteren Verbraucher markiert.'};
 return shape(meter(db,r.start-100000,r.end+100000),r.start,r.end,dev.kind);
}
function archive(db,id,m){
 db.prepare('DELETE FROM load_segment WHERE run=?').run(id);
 const put=db.prepare('INSERT INTO load_segment(run,start,end,watts) VALUES(?,?,?,?)');
 for(const s of m.segments||[])put.run(id,s.start,s.end,s.watts);
 db.prepare('UPDATE load_run SET phase=?,wh=?,signature=? WHERE id=?').run(m.phase??null,m.wh??null,m.bins?JSON.stringify(m.bins):null,id);
}
const counted="('learned','saved','confirmed','automatic','observed')";
function range(db,from,to){
 const devices=db.prepare('SELECT * FROM load_device ORDER BY room,name').all();
 const members=db.prepare('SELECT g.device,d.name,d.room FROM load_group_member g JOIN load_device d ON d.id=g.member ORDER BY d.room,d.name').all();
 const excluded=new Set(db.prepare('SELECT device FROM load_night_excluded').all().map(row=>row.device));
 for(const d of devices){
  d.nightEligible=inputs.some(c=>c.key===d.channel && c.single);
  d.nightEnabled=d.nightEligible && !excluded.has(d.id);
  if(d.kind==='group')d.members=members.filter(m=>m.device===d.id).map(m=>[m.room,m.name].filter(Boolean).join(' · '));
  const rating=db.prepare('SELECT * FROM load_active_rating WHERE device=? ORDER BY at DESC,id DESC LIMIT 1').get(d.id);
  const sums=db.prepare(`SELECT sum(min(end,?)-max(start,?)) AS ms,
   sum(CASE WHEN hours_label=? THEN min(end,?)-max(start,?) ELSE 0 END) AS estimated,count(*) AS runs,
   sum(CASE WHEN wh IS NULL THEN 1 ELSE 0 END) AS unknown FROM load_run WHERE device=? AND state IN ${counted} AND end>? AND start<?`);
  const totals=(a,b)=>sums.get(b,a,label,b,a,d.id,a,b);
  const total=totals(d.since,Date.now()),period=totals(from,to);
  Object.assign(d,{rating,period,allHours:d.opening_hours+(total.ms||0)/hour,estimatedHours:(total.estimated||0)/hour,
   wh:db.prepare(`SELECT sum(s.watts*(min(s.end,?)-max(s.start,?))/3600000.) wh FROM load_segment s JOIN load_run r ON r.id=s.run WHERE r.device=? AND r.state IN ${counted} AND s.end>? AND s.start<?`).get(to,from,d.id,from,to).wh,
   learned:db.prepare("SELECT count(*) n FROM load_run WHERE device=? AND state='learned'").get(d.id).n});
 }
 return devices;
}
function act(db,b,now=Date.now()){
 const dev=db.prepare('SELECT * FROM load_device WHERE id=?').get(b.device??0);
 const r=db.prepare('SELECT * FROM load_run WHERE id=?').get(b.run??0);
 const action=b.action;
 if(action==='periodHint'){insights.saveHint(db,b,now);return {};}
 if(action==='nightEnabled' || action==='nightDevice'){
  if(action==='nightDevice' && !inputs.some(c=>c.key===dev?.channel && c.single))fail('Bitte einen einzelnen Lichtkreis wählen.');
  night.setEnabled(db,b);return {};
 }
 if(action==='add'){
  const c=inputs.find(c=>c.key===b.channel),name=c?.name||text(b.name);
  if(!name)fail('Bitte einen Gerätenamen eingeben.');
  const kind=c?'light':['cycle','group'].includes(b.kind)?b.kind:'constant';
  let members=[];
  if(kind==='group'){
   if(!Array.isArray(b.members))fail('Bitte mindestens zwei Geräte auswählen.');
   members=[...new Set(b.members)];
   const valid=db.prepare("SELECT 1 FROM load_device WHERE id=? AND kind<>'group'");
   if(members.length<2||members.some(id=>!Number.isSafeInteger(id)||!valid.get(id)))fail('Bitte mindestens zwei vorhandene Einzelgeräte auswählen.');
  }
  const id=Number(db.prepare('INSERT INTO load_device(name,room,kind,channel,since,opening_hours) VALUES(?,?,?,?,?,?)').run(name,c?.room||text(b.room),kind,c?.key??null,stamp(b.since??now),number(b.opening??0,1e7)).lastInsertRowid);
  for(const member of members)db.prepare('INSERT INTO load_group_member(device,member) VALUES(?,?)').run(id,member);
  if(b.watts!=null)act(db,{action:'rate',device:id,watts:b.watts},now);
  return {id};
 }
 if(!dev)fail('Gerät unbekannt.');
 if(action==='counter'){
  const since=stamp(b.since);
  const first=db.prepare('SELECT min(start) t FROM load_run WHERE device=?').get(dev.id).t;
  if(first && since>first)fail('Startdatum liegt nach der ersten Aufnahme.');
  db.prepare('UPDATE load_device SET since=?,opening_hours=? WHERE id=?').run(since,number(b.opening,1e7),dev.id);return {};
 }
 if(action==='rate'){
  db.prepare("INSERT INTO load_rating(device,at,watts,source) VALUES(?,?,?,'Manuelle Eingabe')").run(dev.id,now,number(b.watts,1e7));return {};
 }
 if(['prepare','start'].includes(action) && night.nightInProgress(db,now))fail('Bitte den Nachtlernlauf einschließlich Nachlauf abwarten.');
 if(action==='prepare'){
  if(dev.since>now)fail('Zählerbeginn liegt in der Zukunft.');
  if(db.prepare("SELECT 1 FROM load_run WHERE state IN ('baseline','recording') OR (device=? AND state='review')").get(dev.id))
   fail('Bitte zuerst die offene Aufnahme beenden.');
  const id=Number(db.prepare("INSERT INTO load_run(device,program,start,state,source,hours_label) VALUES(?,?,?,'baseline','Geführte Messung','Manuell bestätigt')").run(dev.id,text(b.program),now).lastInsertRowid);
  db.prepare('INSERT INTO load_cloud(run) VALUES(?)').run(id);
  return {id};
 }
 if(action==='start'){
  if(db.prepare("SELECT 1 FROM load_run WHERE device=? AND state IN ('baseline','recording','review')").get(dev.id))fail('Es gibt bereits eine offene Aufnahme.');
  return {id:Number(db.prepare("INSERT INTO load_run(device,program,start,state,source,hours_label) VALUES(?,?,?,'recording','Manuell','Manuell bestätigt')").run(dev.id,text(b.program),now).lastInsertRowid)};
 }
 if(!r || (r.device!==dev.id && action!=='assign'))fail('Aufnahme unbekannt.');
 if(action==='removeRun' || action==='restoreRun'){
  const removed=db.prepare('SELECT previous_state FROM load_removed WHERE run=?').get(r.id);
  if(action==='removeRun'){
   if(removed)return {};
   if(!r.end || r.auto_light || ['baseline','recording','discarded','removed'].includes(r.state) ||
    db.prepare("SELECT 1 FROM load_cloud WHERE run=? AND status IN ('waiting','running')").get(r.id))
    fail('Bitte den Abschluss der Messung und Auswertung abwarten.');
   db.prepare('INSERT INTO load_removed(run,previous_state) VALUES(?,?)').run(r.id,r.state);
   db.prepare("UPDATE load_run SET state='removed' WHERE id=?").run(r.id);
  }else if(removed){
   if(removed.previous_state==='review' && db.prepare("SELECT 1 FROM load_run WHERE device=? AND state IN ('baseline','review','recording')").get(dev.id))
    fail('Bitte zuerst die offene Aufnahme abschließen.');
   if(db.prepare(`SELECT 1 FROM load_run WHERE device=? AND state IN ${counted} AND start<? AND end>?`).get(dev.id,r.end,r.start))
    fail('Der Zeitraum wurde inzwischen anderweitig verbucht.');
   db.prepare('UPDATE load_run SET state=? WHERE id=?').run(removed.previous_state,r.id);
   db.prepare('DELETE FROM load_removed WHERE run=?').run(r.id);
  }
  return {};
 }
 if(action==='matchFeedback'){
  if(r.state!=='observed' || !db.prepare('SELECT 1 FROM load_match WHERE run=? AND watts IS NOT NULL').get(r.id))fail('Kein bewertbarer Lichtvorschlag vorhanden.');
  insights.setFeedback(db,r.id,b.correct);return {};
 }
 if(action==='switchedOn' && r.state==='baseline'){
  if(now-r.start<cloudAnalysis.margin || !baselineReady(db,now))fail('Für den Vorlauf fehlen noch Smartmeterwerte. Bitte ausgeschaltet lassen.');
  db.prepare("UPDATE load_run SET state='recording',start=? WHERE id=?").run(now,r.id);
  return {};
 }
 const job=db.prepare('SELECT status FROM load_cloud WHERE run=?').get(r.id);
 if(action==='cloud'){
  if(job && job.status!=='failed')fail('Für diesen Lauf liegt bereits eine Cloud-Anfrage vor.');
  if(!['observed','review','saved','learned','confirmed'].includes(r.state) || !r.end || r.end>now-cloudAnalysis.margin)
   fail('Bitte das Ende der Aufnahme und den Nachlauf abwarten.');
  db.prepare("INSERT INTO load_cloud(run) VALUES(?) ON CONFLICT(run) DO UPDATE SET status='waiting',detail='',finished=NULL").run(r.id);
  return {};
 }
 if(job && r.state==='review' && ['waiting','running'].includes(job.status))fail('Nachlauf oder Cloud-Auswertung läuft bereits.');
 if(action==='mark'&&r.state==='recording'){db.prepare('UPDATE load_run SET interference=? WHERE id=?').run(now,r.id);return {};}
 if(action==='stop'&&r.state==='recording'){db.prepare("UPDATE load_run SET end=?,state='review' WHERE id=?").run(now,r.id);return {};}
 if(action==='discard'&&['baseline','review','recording','candidate'].includes(r.state)){
  db.prepare('DELETE FROM load_cloud WHERE run=?').run(r.id);
  db.prepare("UPDATE load_run SET state='discarded',end=coalesce(end,?) WHERE id=?").run(now,r.id);return {};
 }
 if(action==='assign'&&r.state==='candidate'){
  if(dev.kind!=='cycle')fail('Bitte ein Programmgerät wählen.');
  if(db.prepare(`SELECT 1 FROM load_run WHERE device=? AND start<? AND end>? AND state IN ${counted}`).get(dev.id,r.end,r.start))fail('Dieser Zeitraum ist schon verbucht.');
  if(db.prepare('SELECT 1 FROM load_match WHERE run=?').get(r.id))insights.setFeedback(db,r.id,r.device===dev.id);
  db.prepare("UPDATE load_run SET device=?,program=?,state='confirmed',source='Muster bestätigt' WHERE id=?").run(dev.id,r.device===dev.id?r.program:text(b.program),r.id);
  if(r.device!==dev.id || r.source.includes('offen'))db.prepare("UPDATE load_run SET source='Muster manuell zugeordnet' WHERE id=?").run(r.id);
  return {};
 }
 if(!['learn','save','preview'].includes(action)||r.state!=='review')fail('Aufnahme wurde inzwischen geändert.');
 r.start=stamp(b.start??r.start);r.end=stamp(b.end??r.end);
 if(r.start<dev.since || r.end<=r.start || r.end-r.start>48*hour)fail('Zeitraum außerhalb des gültigen Aufnahmefensters.');
 if(db.prepare(`SELECT 1 FROM load_run WHERE device=? AND id<>? AND start<? AND end>? AND state IN ${counted}`).get(dev.id,r.id,r.end,r.start))fail('Zeitraum bereits verbucht.');
 let m=action==='save'&&job?{}:measure(db,r,dev);
 if(action==='preview'){const {segments,bins,...view}=m;return view;}
 if(action==='learn'&&job)fail('Bitte das Ergebnis der Cloud-Auswertung verwenden.');
 if(action==='learn'&&m.issue)fail(m.issue);
 if(action==='save'&&!job&&m.issue&&!r.interference&&dev.kind!=='cycle'){
  const rating=db.prepare('SELECT watts FROM load_active_rating WHERE device=? AND at<=? ORDER BY at DESC,id DESC LIMIT 1').get(dev.id,r.start);
  if(rating)m={wh:rating.watts*(r.end-r.start)/hour,segments:[{start:r.start,end:r.end,watts:rating.watts}]};
 }
 archive(db,r.id,m);
 db.prepare('UPDATE load_run SET start=?,end=?,state=? WHERE id=?').run(r.start,r.end,action==='learn'?'learned':'saved',r.id);
 if(action==='learn'&&dev.kind!=='cycle'){
  const rating=db.prepare("INSERT INTO load_rating(device,at,watts,source) VALUES(?,?,?,'Differenzmessung')").run(dev.id,now,m.watts);
  db.prepare('INSERT INTO load_rating_origin(rating,run) VALUES(?,?)').run(rating.lastInsertRowid,r.id);
 }
 return {};
}
function transaction(db,fn){
 db.exec('SAVEPOINT load_change');
 try{const result=fn();db.exec('RELEASE load_change');return result;}
 catch(e){db.exec('ROLLBACK TO load_change; RELEASE load_change');throw e;}
}
function recognize(db,now){
 const templates=db.prepare(`SELECT r.* FROM load_run r JOIN load_device d ON d.id=r.device
  WHERE d.kind='cycle' AND r.state='learned' AND r.signature IS NOT NULL AND r.phase IS NOT NULL AND r.end-r.start BETWEEN 300000 AND 43200000 ORDER BY r.end DESC`).all();
 const groups=new Map();
 for(const t of templates){const key=JSON.stringify([t.device,t.program,t.phase]);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(t);}
 const matches=[];
 const end=now-100000;
 for(const group of groups.values()){
  if(group.length<3)continue;
  const t=group[0],length=median(group.map(r=>r.end-r.start));
  const rows=meter(db,end-length*1.12-110000,now);
  for(const ratio of [.9,1,1.1]){
   const start=Math.round(end-length*ratio);
   const m=shape(rows,start,end,'cycle',t.phase);
   if(m.issue)continue;
   const score=median(group.slice(0,8).map(r=>distance(m.bins,JSON.parse(r.signature))));
   if(score<.28)matches.push({start,end,m,score,t});
  }
 }
 matches.sort((a,b)=>a.score-b.score);
 const best=matches[0];if(!best)return;
 const {start,t,m}=best;
 if(db.prepare("SELECT 1 FROM load_run WHERE (device=? OR source LIKE 'Muster%') AND start<? AND coalesce(end,?)>?").get(t.device,end,now,start))return;
 const ambiguous=matches.some(o=>o.t.device!==t.device&&o.score<best.score+.12);
 const validated=db.prepare("SELECT 1 FROM load_run WHERE device=? AND program=? AND phase=? AND state='confirmed' AND source='Muster bestätigt'").get(t.device,t.program,t.phase);
 transaction(db,()=>{
  const id=Number(db.prepare('INSERT INTO load_run(device,program,start,end,state,source,hours_label) VALUES(?,?,?,?,?,?,?)').run(t.device,t.program,start,end,validated&&!ambiguous?'automatic':'candidate',ambiguous?'Muster · Zuordnung offen':'Muster',label).lastInsertRowid);
  archive(db,id,m);
  db.prepare('INSERT INTO load_match(run,device,measured_end,similarity,detail) VALUES(?,?,?,?,?)')
   .run(id,t.device,end,Math.max(0,1-best.score),ambiguous?'Mehrere passende Geräteprofile.':'Phasenverlauf passt zu den Lernbeispielen.');
 });
}
function lightState(c,cards){
 if(c.side!=='ante')return io.status(cards).find(l=>l.id===c.key.split('/')[1])?.state;
 const [key,index]=c.key.split('/'),card=cards['311893'];
 return card?.until>Date.now()?((card.outputs & (1<<(pi.rooms[key].offset+Number(index))))?'on':'off'):'unknown';
}
async function setLight(c,on){
 const [key,id]=c.key.split('/');
 if(key==='living')return io.switchLight(id,on);
 const room=pi.rooms[key];
 if(!await pi.supportsControls(room.prefix))fail('Lichtsteuerung antwortet nicht.');
 return pi.sendLight(room.prefix,Number(id)+(room.commandOffset||0),on);
}
function lightMonitor(db,log,{clock=Date.now,sample=io.sample,switchLight=setLight,notify=()=>{},timers=true}={}){
 const previous=new Map(),offSince=new Map();let closed=false,busy=false,nightNotice='';
 const enabled=db.prepare('SELECT enabled FROM load_night WHERE id=1');
 const inFlight=new Set();
 async function startLight(d,c,guided,date){
  const now=clock();
  if(!date && !baselineReady(db,now))fail('Für den Ausgangswert fehlen aktuelle Smartmeterwerte.');
  const r=transaction(db,()=>{
   if(night.occupied(db,now))fail('Bitte den laufenden Messdurchgang einschließlich Nachlauf abwarten.');
   const r=act(db,{action:'start',device:d.id,program:date?'Nachtlernlauf':''},now);
   db.prepare('UPDATE load_run SET auto_light=1 WHERE id=?').run(r.id);
   if(guided)db.prepare('INSERT INTO load_cloud(run) VALUES(?)').run(r.id);
   if(date){
    db.prepare('INSERT INTO load_night_run(night,device,run) VALUES(?,?,?)').run(date,d.id,r.id);
    db.prepare("UPDATE load_run SET source='Automatischer Nachtlernlauf',hours_label='Automatische Lichtmessung' WHERE id=?").run(r.id);
   }
   return r;
  });
  if(date)notify('Nachtlernlauf startet: '+c.room+' · '+c.name+' (150 Sekunden).');
  inFlight.add(d.id);
  try{await switchLight(c,true);}catch(e){
   if(!closed)db.prepare('UPDATE load_run SET auto_light=2,interference=? WHERE id=?').run(clock(),r.id);
   throw e;
  }finally{inFlight.delete(d.id);}
  return r;
 }
 async function schedule(cards){
  if(!enabled.get().enabled){nightNotice='';return;}
  const now=clock(),date=night.nightKey(now);
  if(!date){nightNotice='Nächstes Messfenster ab 01:00 Uhr (Wien).';return;}
  if(night.occupied(db,now)){nightNotice='Ein Messdurchgang oder sein Nachlauf ist aktiv.';return;}
  for(const d of night.eligibleDevices(db,date)){
   const c=inputs.find(c=>c.key===d.channel);
   if(!c?.single || lightState(c,cards)!=='off' || now-(offSince.get(d.id)??now)<cloudAnalysis.margin)continue;
   if(!baselineReady(db,now)){nightNotice='Wartet auf aktuelle Messwerte aller drei Phasen.';return;}
   nightNotice='';await startLight(d,c,true,date);return;
  }
  nightNotice='Wartet auf einen freigegebenen, durchgehend ausgeschalteten Einzellichtkreis ohne offenen Lernlauf.';
 }
 async function tick(){
  if(closed||busy)return;
  busy=true;
  try{
   const devices=db.prepare('SELECT * FROM load_device WHERE channel IS NOT NULL').all();
   const sides=new Set(devices.map(d=>inputs.find(c=>c.key===d.channel)?.side).filter(Boolean));
   const cards=Object.assign({},...await Promise.all([...sides].map(s=>sample(s).catch(()=>({})))));
   if(closed)return;
   for(const d of devices){
    const c=inputs.find(c=>c.key===d.channel);if(!c)continue;
    const now=clock(),state=lightState(c,cards),last=previous.get(d.id);
    if(state!=='off')offSince.delete(d.id);
    else if(!offSince.has(d.id) || !last || now-last.now>45000)offSince.set(d.id,now);
    if(inFlight.has(d.id))continue;
    const pending=db.prepare("SELECT * FROM load_run WHERE device=? AND state IN ('baseline','recording','review')").get(d.id);
    previous.set(d.id,{now,state});
    if(pending){
     previous.delete(d.id);
     if(pending.auto_light===1 && state==='on'){
      db.prepare('UPDATE load_cloud SET on_confirmed=1 WHERE run=? AND on_confirmed=0').run(pending.id);
     }
     if(pending.auto_light===1 && state==='off' && now-pending.start>45000 && now-pending.start<150000){
      db.prepare("UPDATE load_run SET state='review',end=?,auto_light=0,interference=? WHERE id=?").run(now,now,pending.id);
      if(db.prepare('SELECT 1 FROM load_night_run WHERE run=?').get(pending.id))
       notify(c.room+' · '+c.name+': vorzeitig aus. Messung wird geprüft.');
      continue;
     }
     if(pending.auto_light && (pending.auto_light===2 || now-pending.start>=150000)){
      if(state==='off'){
       if(db.prepare('SELECT 1 FROM load_cloud WHERE run=? AND on_confirmed=0').get(pending.id))
        db.prepare('UPDATE load_run SET interference=? WHERE id=?').run(now,pending.id);
       const canceled=db.prepare('SELECT canceled FROM load_night_run WHERE run=?').get(pending.id)?.canceled;
       if(canceled!==undefined)notify(c.room+' · '+c.name+': Licht aus bestätigt. '+(canceled?'Nachtlernlauf abgebrochen.':'Nachlauf beginnt.'));
       if(canceled)db.prepare('DELETE FROM load_cloud WHERE run=?').run(pending.id);
       db.prepare('UPDATE load_run SET state=?,end=?,auto_light=0 WHERE id=?').run(canceled?'aborted':'review',now,pending.id);
      }else{
       db.prepare('UPDATE load_run SET auto_light=2,end=coalesce(end,?) WHERE id=?').run(now,pending.id);
       await switchLight(c,false);
      }
     }
     continue;
    }
    if(state!=='on'||last?.state!=='on'||now-last.now>45000)continue;
    const rating=db.prepare('SELECT watts FROM load_active_rating WHERE device=? AND at<=? ORDER BY at DESC,id DESC LIMIT 1').get(d.id,last.now);
    transaction(db,()=>{
     const old=db.prepare("SELECT id FROM load_run WHERE device=? AND state='observed' AND end=?").get(d.id,last.now);
     const id=old?.id??Number(db.prepare("INSERT INTO load_run(device,start,end,state,source,hours_label) VALUES(?,?,?,'observed','Lichtrückmeldung',?)").run(d.id,last.now,now,label).lastInsertRowid);
     db.prepare('UPDATE load_run SET end=?,wh=CASE WHEN ? IS NULL THEN wh ELSE coalesce(wh,0)+? END WHERE id=?').run(now,rating?.watts??null,rating?rating.watts*(now-last.now)/hour:null,id);
     if(rating)db.prepare('INSERT INTO load_segment(run,start,end,watts) VALUES(?,?,?,?)').run(id,last.now,now,rating.watts);
    });
   }
  if(!closed)await schedule(cards);
  }catch(e){if(!closed){nightNotice=e.message;log(e.message);}}finally{busy=false;}
 }
 const timer=timers?setInterval(tick,15000):null;timer?.unref();
 return {tick,nightStatus(){return {...night.status(db),notice:nightNotice};},close(){closed=true;clearInterval(timer);},async begin(id,guided=false){
  const d=db.prepare('SELECT * FROM load_device WHERE id=?').get(id);
  const c=inputs.find(c=>c.key===d?.channel);if(!c)fail('Kein angebundener Lichtkreis.');
  const state=lightState(c,await sample(c.side));
  if(closed||state!=='off')fail('Für den automatischen Test muss die Gruppe bestätigt aus sein.');
  return startLight(d,c,guided,null);
 }};
}
function trend(db,device,from,to){
 const step=Math.max(30000,Math.ceil((to-from)/450));
 const meterPoints=db.prepare(`SELECT CAST((unixepoch(observed_at)*1000-?)/? AS INT) b,avg(-power_l1) l1,avg(-power_l2) l2,avg(-power_l3) l3
 FROM smartmeter_samples WHERE observed_at>=? AND observed_at<? GROUP BY b`).all(from,step,new Date(from).toISOString(),new Date(to).toISOString());
 const points=new Map(meterPoints.map(r=>[r.b,{...r,t:from+r.b*step}]));
 const segments=db.prepare(`SELECT s.* FROM load_segment s JOIN load_run r ON r.id=s.run WHERE r.device=? AND r.state IN ${counted} AND s.end>? AND s.start<? ORDER BY s.start`).iterate(device,from,to);
 for(const s of segments){
  for(let b=Math.floor((Math.max(from,s.start)-from)/step);from+b*step<Math.min(s.end,to);b++){
   const t=from+b*step,ms=Math.min(s.end,to,t+step)-Math.max(t,s.start);
   const p=points.get(b)||{b,t};p.wh=(p.wh||0)+s.watts*ms/hour;p.ms=(p.ms||0)+ms;p.w=p.wh*hour/p.ms;points.set(b,p);
  }
 }
 return {points:[...points.values()].sort((a,b)=>a.b-b.b),step};
}
function baselineReady(db,now){
 const rows=meter(db,now-cloudAnalysis.margin,now);
 return require('./load-profile.cjs').quality(rows,now-cloudAnalysis.margin,now) && rows.every(p=>p.v.every(Number.isFinite));
}
function learningGuide(db,dev,run,now,ready){
 if(!dev)return '';
 const phaseWindow=(from,to)=>require('./load-profile.cjs').quality(meter(db,from,to),from,to);
 if(!run)return (dev.kind==='group'?'Alle ausgewählten Geräte':'Den Verbraucher')+' ausschalten und den Vorlauf starten.';
 if(run.state==='baseline'){
  const seconds=Math.ceil((run.start+cloudAnalysis.margin-now)/1000);
  if(seconds>0)return 'Ausgeschaltet lassen. Noch '+seconds+' Sekunden Grundlast messen.';
  return ready?'Jetzt einschalten und sofort bestätigen.':'Ausgeschaltet lassen. Es fehlen aktuelle Phasenwerte für den Vorlauf.';
 }
 if(run.cloud_status && run.state==='review'){
  const wait=Math.ceil((run.end+cloudAnalysis.margin-now)/1000);
  if(wait>0)return 'Ausgeschaltet lassen. Noch '+wait+' Sekunden Nachlauf.';
  return ({waiting:'Die Messung wartet auf die Cloud-Auswertung.',running:'Die Cloud prüft das Schaltmuster.',failed:run.cloud_detail,unclear:run.cloud_detail})[run.cloud_status];
 }
 if(run.state==='review'){
  const wait=Math.ceil((run.end+100000-now)/1000);
  if(wait>0)return 'Gerät ausgeschaltet lassen. Noch '+wait+' Sekunden Nachlauf abwarten, damit die Grundlast nach dem Lauf verglichen werden kann.';
  if(run.interference)return 'Eine Überlagerung ist markiert. Mit „Nur im Verlauf speichern“ kannst du die Laufzeit archivieren. Für ein Lernbeispiel einen ungestörten Lauf wiederholen.';
  if(!phaseWindow(run.end,run.end+100000))return 'Im Nachlauf fehlen Messpunkte. Endmarke im Trend prüfen. Bei einer echten Messlücke nur den Verlauf speichern und später erneut lernen.';
  return 'Start und Ende mit dem Trend vergleichen, dann „Messung prüfen“. Bei eindeutiger Phase und plausibler Energie als Lernbeispiel übernehmen.';
 }
 if(run.auto_light)return run.auto_light===2?'Das Licht wird zurückgeschaltet. Auf die Rückmeldung warten.':'Automatischer Lichttest: Licht unverändert lassen. Rückschaltung in rund '+Math.max(0,Math.ceil((run.start+150000-now)/1000))+' Sekunden.';
 if(dev.kind!=='cycle')return 'Licht oder Verbraucher auf derselben Stufe lassen. '+(now<run.start+150000?'Noch rund '+Math.ceil((run.start+150000-now)/1000)+' Sekunden messen.':'Jetzt ausschalten und „Ausgeschaltet bestätigen“ wählen.');
 return dev.name+' läuft seit '+Math.floor((now-run.start)/60000)+' Minuten. Bis zur Fertigmeldung des Geräts warten, auch wenn die Heizung zwischendurch pausiert. Dann „Ausgeschaltet bestätigen“ wählen. Weitere größere Lasten währenddessen markieren.';
}
function register(http,getRuntime){
 const url='/home-automation/device-power';
 http.get(url,(req,res)=>{
  const runtime=getRuntime();if(!runtime)return res.sendStatus(503);
  try{
   const {db}=runtime,now=Date.now();
   const from=Number(req.query.from??now-24*hour),to=Number(req.query.to??now);
   if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||to<=from||from<0||to>now+86400000)fail('Ungültiger Zeitraum.');
   if(req.query.question==='period')return res.set('Cache-Control','no-store').json({from,to,rows:insights.period(db,from,to,now),hints:insights.hints(db,from,to)});
   const devices=range(db,from,to),id=Number(req.query.device)||devices[0]?.id||0;
   const rawRecords=db.prepare(`SELECT r.id,r.device,r.start,r.end,r.state,r.source,r.program,r.hours_label,r.energy_label,r.wh,r.phase,r.interference,r.auto_light,
    m.similarity,m.watts measured_watts,m.detail match_detail,m.correct,m.device proposed,
    c.status cloud_status,c.detail cloud_detail,c.phases cloud_phases,c.watts cloud_watts,c.wh cloud_wh FROM load_run r LEFT JOIN load_cloud c ON c.run=r.id LEFT JOIN load_match m ON m.run=r.id
    WHERE r.device=? AND r.state<>'discarded' AND ((r.start<? AND coalesce(r.end,?)>?) OR r.state IN ('baseline','recording','review','candidate')) ORDER BY r.start DESC`).all(id,to,now+1,from);
   const votes=insights.evidence(db),records=rawRecords.map(r=>insights.describe(r,votes.get(r.proposed)));
   const active=records.find(r=>['baseline','recording','review'].includes(r.state));
   const ready=active?.state==='baseline' && now>=active.start+cloudAnalysis.margin && baselineReady(db,now);
   res.set('Cache-Control','no-store').json({devices,channels:inputs,records,from,to,id,ready,night:runtime.monitor.nightStatus(),analyzedAt:runtime.analyzedAt,guide:learningGuide(db,devices.find(d=>d.id===id),active,now,ready),...trend(db,id,from,to)});
  }catch(e){res.status(400).json({error:e.message});}
 });
 http.post(url,require('express').json({limit:'8kb'}),async(req,res)=>{
  const runtime=getRuntime();if(!runtime)return res.sendStatus(503);
  const origin=req.headers.origin;
  if(!req.is('application/json')||origin&&!['https://'+req.get('host'),'http://'+req.get('host')].includes(origin))return res.sendStatus(403);
  try{
   const {db,monitor}=runtime,b=req.body;
   if(b.action==='auto')return res.json(await monitor.begin(b.device,b.guided===true));
   const auto=!['nightEnabled','nightDevice','periodHint'].includes(b.action)&&b.run&&db.prepare('SELECT auto_light FROM load_run WHERE id=? AND device=?').get(b.run,b.device)?.auto_light;
   if(auto){
    if(b.action!=='stop')fail('Zuerst den Lichttest beenden.');
    db.prepare('UPDATE load_run SET auto_light=2 WHERE id=?').run(b.run);return res.json({});
   }
   res.json(transaction(db,()=>act(db,b)));
  }catch(e){res.status(400).json({error:e.message.includes('UNIQUE constraint')?'Gerät oder Aufnahme bereits vorhanden.':e.message});}
 });
}
function cloudWorker(db,log){return cloudAnalysis.worker(db,{archive,transaction,log});}
module.exports={archive,cloudWorker,inputs,lightState,setLight,initialize,register,recognize,lightMonitor,act,range,trend,transaction};
