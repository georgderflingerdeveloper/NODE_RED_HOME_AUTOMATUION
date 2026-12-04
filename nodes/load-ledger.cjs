'use strict';
const pricing=require('./load-prices.cjs');
const service='GEORGSHOME · lokale Musteranalyse';

function job(db,task,detail,{run=null,from=null,to=null,at=Date.now(),status='fertig',provider=service,credits=0,bp=0}={}){
 return Number(db.prepare(`INSERT INTO load_analysis_job(started,finished,task,service,status,detail,run,range_start,range_end,credits,budget_bp)
 VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(at,status==='läuft'?null:at,task,provider,status,detail,run,from,to,credits,bp).lastInsertRowid);
}
function finish(db,id,status,detail){
 db.prepare('UPDATE load_analysis_job SET finished=?,status=?,detail=? WHERE id=?').run(Date.now(),status,detail,id);
}
function initialize(db){
 db.prepare("UPDATE load_analysis_job SET finished=?,status='unterbrochen',detail=detail||' · Dienst neu gestartet' WHERE finished IS NULL").run(Date.now());
 db.exec(`INSERT OR IGNORE INTO load_bill_queue SELECT r.id FROM load_run r LEFT JOIN load_run_bill b ON b.run=r.id
  WHERE r.end IS NOT NULL AND b.run IS NULL AND r.state IN ('automatic','confirmed','observed','learned','saved','candidate')`);
 // Old cloud records contain no trustworthy usage information.
 db.exec(`INSERT INTO load_analysis_job(started,finished,task,service,status,detail,run,credits,budget_bp)
  SELECT coalesce(c.finished,r.end,r.start),coalesce(c.finished,r.end,r.start),'Frühere Auswertung','Geräteauswertung vor Protokollbeginn',
  c.status,c.detail,c.run,NULL,NULL FROM load_cloud c JOIN load_run r ON r.id=c.run
  WHERE c.status IN ('done','failed','unclear') AND NOT EXISTS(SELECT 1 FROM load_analysis_job j WHERE j.run=c.run AND j.task IN ('Lernlauf auswerten','Frühere Auswertung'))`);
}
function priceBatch(db,limit=24){
 const runs=db.prepare(`SELECT r.id,r.start,r.end,r.wh FROM load_bill_queue q JOIN load_run r ON r.id=q.run ORDER BY q.run LIMIT ?`).all(limit);
 const samples=db.prepare('SELECT start,end,watts FROM load_segment WHERE run=? ORDER BY start');
 const save=db.prepare('INSERT OR REPLACE INTO load_run_bill VALUES(?,?,?,?,?,?)'),done=db.prepare('DELETE FROM load_bill_queue WHERE run=?');
 for(const r of runs){
  const value=pricing.runningPrice(db,samples.iterate(r.id),r.start,r.end);
  const complete=value.priced && value.measuredMs===r.end-r.start && !value.missing && r.wh!=null && Math.abs(r.wh-value.pricedWh)<0.00001*Math.max(1,r.wh);
  save.run(r.id,r.wh,value.priced?value.pricedWh:null,value.priced?value.eur:null,
   r.wh==null&&!value.priced?'energy_missing':complete?'complete':value.priced?'partial':'tariff_missing',Date.now());
  done.run(r.id);
 }
 if(runs.length)job(db,'Verbrauch und Tarif archivieren',runs.length+' Laufabrechnungen aktualisiert.',{provider:'GEORGSHOME · SQLite-Tarifbewertung',from:Math.min(...runs.map(r=>r.start)),to:Math.max(...runs.map(r=>r.end))});
 return runs.length;
}
function reprice(db,from,to){
 db.prepare(`INSERT OR IGNORE INTO load_bill_queue SELECT id FROM load_run
  WHERE start<? AND end>? AND wh IS NOT NULL AND state IN ('automatic','confirmed','observed','learned','saved','candidate')`).run(to,from);
}
function page(db,kind,from,to,query={}){
 const limit=50,archive=kind==='history',column=archive?'start':'started';
 const cursorTime=Number(query.beforeTime??Number.MAX_SAFE_INTEGER),cursorId=Number(query.beforeId??Number.MAX_SAFE_INTEGER);
 if(!Number.isSafeInteger(cursorTime)||!Number.isSafeInteger(cursorId))throw Error('Ungültige Seitenmarke.');
 const rows=db.prepare(`SELECT * FROM ${archive?'load_device_history':'load_analysis_job'}
  WHERE ${column}<? AND ${archive?'end>?':'started>=?'} AND (${column},id)<(?,?)
  ORDER BY ${column} DESC,id DESC LIMIT ?`).all(to,from,cursorTime,cursorId,limit+1);
 const more=rows.length>limit;if(more)rows.pop();
 return {rows,next:more?{beforeTime:rows.at(-1)[column],beforeId:rows.at(-1).id}:null};
}
// SolarEdge supplies hourly energy; a clipped hour contributes its respective time fraction.
function houseUsage(rows,from,to){
 const count=Math.max(1,Math.min(8,Math.ceil((to-from)/3600000)));
 const width=(to-from)/count;
 const buckets=Array.from({length:count},(_,i)=>({from:from+i*width,to:from+(i+1)*width,kwh:null,coveredMs:0}));
 for(const r of rows){
  if(!['local','cloud','balance'].includes(r.source_by_metric?.house) || !Number.isFinite(r.house_consumption_kwh))continue;
  const a=Date.parse(r.interval_start),end=Date.parse(r.interval_end);
  const capture=Date.parse(r.captured_at);
  const b=r.source_by_metric.house==='local' && capture>a?Math.min(end,capture):end;
  if(!(b>a))continue;
  for(const bucket of buckets){
   const ms=Math.min(b,bucket.to)-Math.max(a,bucket.from);
   if(ms<=0)continue;
   bucket.kwh=(bucket.kwh||0)+r.house_consumption_kwh*ms/(b-a);
   bucket.coveredMs+=ms;
  }
 }
 const valid=buckets.filter(b=>b.coveredMs>0);
 return {kwh:valid.length?valid.reduce((sum,b)=>sum+b.kwh,0):null,
  coveredPercent:100*valid.reduce((sum,b)=>sum+b.coveredMs,0)/(to-from),buckets};
}
function budget(db){
 const row=db.prepare('SELECT coalesce(sum(credits),0) credits,coalesce(sum(budget_bp),0) bp FROM load_analysis_job WHERE budget_bp IS NOT NULL AND (credits>0 OR budget_bp>0)').get();
 return {service,credits:row.credits,usedPercent:row.bp/100,limitPercent:10};
}
module.exports={job,finish,initialize,houseUsage,priceBatch,reprice,page,budget,service};
