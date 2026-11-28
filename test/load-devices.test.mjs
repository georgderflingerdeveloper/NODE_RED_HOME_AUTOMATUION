import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import load from '../nodes/load-devices.cjs';
import profile from '../nodes/load-profile.cjs';
const min=60000,base=Date.now()-24*3600000;
function setup(){
 const db=new DatabaseSync(':memory:');db.exec(readFileSync('nodes/home-automation-history.schema.sql','utf8'));load.initialize(db,base);
 return db;
}
function points(db,start,duration,kind){
 const insert=db.prepare('INSERT INTO smartmeter_samples(observed_at,power_l1,power_l2,power_l3) VALUES(?,?,?,?)');
 for(let t=-90000;t<=duration+90000;t+=30000){
  const w=t>=0&&t<duration?(kind==='light'?40:(t<duration/3||t>duration*.75?1800:90)):0;
  insert.run(new Date(start+t).toISOString(),-200-w,-100,20);
 }
}
test('Lernmessung und Wh werden zeitanteilig und nur einmal gebucht',()=>{
 const db=setup();try{
 const {id}=load.act(db,{action:'add',name:'Testlicht',since:base,opening:2},base);
 const t=base+5*min;points(db,t,4*min,'light');
 const {id:run}=load.act(db,{action:'start',device:id},t);
 load.act(db,{action:'stop',run,device:id},t+4*min);
 load.act(db,{action:'learn',run,device:id});
 assert.throws(()=>load.act(db,{action:'learn',run,device:id}));
 const d=load.range(db,t,t+min).find(d=>d.id===id);
 assert.equal(d.rating.watts,40);assert.equal(d.rating.label,'GESCHÄTZT');
 assert.ok(Math.abs(d.wh-40/60)<1e-8);assert.equal(d.period.ms,min);
 assert.ok(Math.abs(d.allHours-(2+4/60))<1e-8);
 assert.equal(load.trend(db,id,t,t+min).points[0].w,40);
 }finally{db.close();}
});
test('Eindeutige Erkennung bucht ab drei Lernbeispielen bereits den ersten neuen Lauf automatisch',()=>{
 const db=setup();try{
 const id=db.prepare("SELECT id FROM load_device WHERE name='Geschirrspüler'").get().id;
 for(let k=0;k<5;k++){
  const t=base+(k*50+5)*min,len=24*min;points(db,t,len,'cycle');
  if(k<3){const {id:run}=load.act(db,{action:'start',device:id,program:'Eco'},t);
   load.act(db,{action:'stop',device:id,run},t+len);
   load.act(db,{action:'learn',device:id,run});}
  else{load.recognize(db,t+len+100000);load.recognize(db,t+len+100000);
   const r=db.prepare('SELECT * FROM load_run WHERE start=?').get(t);
   assert.equal(r.state,'automatic');
  }
 }
 assert.equal(db.prepare('SELECT count(*) n FROM load_run').get().n,5);
 }finally{db.close();}
});
test('Messlücken und verrauschte Grundlast verhindern eine Lernfreigabe',()=>{
 const rows=Array.from({length:20},(_,i)=>({t:base+i*30000,v:[i%2?400:0,0,0]}));
 assert.ok(profile.shape(rows,base+100000,base+400000,'constant').issue);
 assert.ok(profile.shape(rows.slice(8),base+100000,base+400000,'cycle').issue);
});

import cloud from '../nodes/load-cloud.cjs';
const {worker}=cloud;
test('Geführte Gruppenmessung wartet auf Vor- und Nachlauf und verbucht zwei Phasen einmal',async()=>{
 const db=setup();let calls=0;
 const service=worker(db,{...load,analyze:async input=>{
  calls++;assert.equal(input.kind,'group');assert.equal(input.durationSeconds,240);
  assert.ok(input.before.length && input.on.length && input.after.length);
  return {clear:true,phases:[1,2],summary:'Zwei gleichzeitige Laststufen.'};
 }});
 try{
  const members=db.prepare('SELECT id FROM load_device').all().map(d=>d.id);
  assert.throws(()=>load.act(db,{action:'add',name:'Zu klein',kind:'group',members:[members[0]]}));
  const {id:device}=load.act(db,{action:'add',name:'Testgruppe',kind:'group',members,since:base});
  const start=base+5*min,end=start+4*min;
  points(db,start,end-start,'light');
  db.prepare('UPDATE smartmeter_samples SET power_l2=power_l2-60 WHERE observed_at>=? AND observed_at<?')
    .run(new Date(start).toISOString(),new Date(end).toISOString());
  const {id:run}=load.act(db,{action:'prepare',device},start-100000);
  assert.throws(()=>load.act(db,{action:'switchedOn',device,run},start-500));
  load.act(db,{action:'switchedOn',device,run},start);
  load.act(db,{action:'stop',device,run},end);
  assert.throws(()=>load.act(db,{action:'learn',run,device}));
  await service.tick(end+99000);assert.equal(calls,0);
  await Promise.all([service.tick(end+100000),service.tick(end+100000)]);
  await service.tick(end+120000);assert.equal(calls,1);
  const result=db.prepare('SELECT * FROM load_cloud WHERE run=?').get(run);
  assert.equal(result.status,'done');assert.ok(Math.abs(result.watts-100)<1e-8);assert.equal(result.phases,'[1,2]');
  const devices=load.range(db,start,end);
  assert.ok(Math.abs(devices.find(d=>d.id===device).rating.watts-100)<1e-8);
  assert.equal(devices.find(d=>d.id===device).members.length,2);
  assert.ok(devices.filter(d=>members.includes(d.id)).every(d=>d.wh===null));
 }finally{service.close();db.close();}
});
test('Cloud-Fehler hält Messung für Wiederholung bereit, unklare Antwort speichert keinen Schätzwert',async()=>{
 const db=setup();let fail=true;
 const service=worker(db,{...load,analyze:async()=>{
  if(fail)throw Error('Cloud pausiert.');
  return {clear:false,phases:[],summary:'Mehrere Lastwechsel.'};
 }});
 try{
  const device=1,start=base+5*min,end=start+4*min;
  points(db,start,end-start,'light');
  const {id:run}=load.act(db,{action:'start',device},start);
  load.act(db,{action:'stop',device,run},end);
  load.act(db,{action:'cloud',device,run},end+100000);
  await service.tick(end+100000);
  assert.equal(db.prepare('SELECT status FROM load_cloud').get().status,'failed');
  fail=false;load.act(db,{action:'cloud',device,run},end+101000);
  await service.tick(end+101000);
  load.act(db,{action:'save',device,run},end+102000);
  const result=db.prepare('SELECT status,watts FROM load_cloud').get();
  assert.equal(result.status,'unclear');assert.equal(result.watts,null);
  assert.equal(db.prepare('SELECT wh FROM load_run').get().wh,null);
 }finally{service.close();db.close();}
});

import night from '../nodes/load-night.cjs';
import insights from '../nodes/load-insights.cjs';

test('Papierkorb entfernt und restauriert Lernen, Leistungswert, Laufzeit und Segmente atomar',()=>{
 const db=setup();
 try{
  const {id:device}=load.act(db,{action:'add',name:'Archivtest',since:base,watts:12},base);
  const start=base+5*min,end=start+4*min;points(db,start,end-start,'light');
  const {id:run}=load.act(db,{action:'start',device},start);
  const command=action=>load.transaction(db,()=>load.act(db,{action,device,run},end+100000));
  assert.throws(()=>command('removeRun'));
  load.act(db,{action:'stop',device,run},end);command('learn');
  const view=()=>load.range(db,start,end).find(d=>d.id===device);
  assert.equal(view().rating.watts,40);
  command('removeRun');command('removeRun');assert.equal(view().learned,0);assert.equal(view().rating.watts,12);assert.equal(view().wh,null);
  assert.deepEqual(insights.period(db,start,end,Date.now()),[]);
  command('restoreRun');command('restoreRun');assert.equal(view().learned,1);assert.equal(view().rating.watts,40);
  assert.equal(insights.period(db,start+1000,end-2000,Date.now())[0].end,end-2000);
 }finally{db.close();}
});
test('Nachtmessungen schalten nur freigegebene Einzellichter nacheinander, Abbruch übersteht Neustart',async()=>{
 const db=setup();
 let now=Date.parse('2026-11-27T01:00:00+01:00'), bits=0,monitor;
 const writes=[];
 const config={timers:false,clock:()=>now,sample:async()=>({'348403':{outputs:bits,until:Date.now()+30000}}),
  switchLight:async(c,on)=>{const bit=c.key==='living/wall'?14:6;bits=on?bits|(1<<bit):bits&~(1<<bit);writes.push([c.key,on]);}};
 const create=()=>load.lightMonitor(db,message=>assert.fail(message),config);
 const add=channel=>load.act(db,{action:'add',channel,since:now-86400000},now).id;
 const set=(action,enabled,device)=>load.transaction(db,()=>load.act(db,{action,enabled,device},now));
 const tick=async()=>{now+=15000;db.prepare('INSERT INTO smartmeter_samples(observed_at,power_l1,power_l2,power_l3) VALUES(?,?,?,?)').run(new Date(now).toISOString(),-200,-100,0);await monitor.tick();};
 try{
  const wall=add('living/wall'),triangle=add('living/triangle-west'),group=add('living/ledge');
  assert.throws(()=>set('nightDevice',true,group));
  monitor=create();for(let i=0;i<9;i++)await tick();assert.equal(writes.length,0);
  set('nightDevice',false,triangle);set('nightEnabled',true);await tick();
  assert.deepEqual(writes,[['living/wall',true]]);
  await tick();assert.throws(()=>load.act(db,{action:'start',device:triangle},now));
  await assert.rejects(monitor.begin(triangle,true));
  set('nightEnabled',false);monitor.close();monitor=create();await tick();await tick();
  assert.equal(bits,0);assert.equal(night.status(db).last.state,'aborted');
  assert.deepEqual(writes.at(-1),['living/wall',false]);assert.equal(night.status(db).enabled,false);
  set('nightDevice',true,triangle);set('nightEnabled',true);
  for(let i=0;i<30;i++)await tick();
  assert.deepEqual(writes,[['living/wall',true],['living/wall',false],['living/triangle-west',true],['living/triangle-west',false]]);
  assert.equal(bits,0);assert.equal(db.prepare('SELECT count(*) n FROM load_night_run').get().n,2);
  assert.equal(night.nightKey(Date.parse('2026-07-01T13:00:00Z')),null);
  assert.equal(night.nightKey(Date.parse('2026-06-30T23:00:00Z')),'2026-07-01');
 }finally{monitor?.close();db.close();}
});
test('Lichtanalyse trennt Ähnlichkeit, geprüfte Treffer und eigene Zeitraum-Vermutungen',()=>{
 const db=setup();
 try{
  const device=load.act(db,{action:'add',channel:'living/wall',since:base,watts:40},base).id;
  for(let i=0;i<3;i++){
   const start=base+(5+15*i)*min,end=start+4*min;points(db,start,end-start,'light');
   const run=Number(db.prepare("INSERT INTO load_run(device,start,end,state,source,hours_label) VALUES(?,?,?,'observed','Lichtrückmeldung','GESCHÄTZT')").run(device,start,end).lastInsertRowid);
   insights.analyzeLight(db,end+100000);const before=insights.period(db,start,end,end)[0];
   assert.equal(before.similarity,1);assert.equal(before.probability,null);
   load.act(db,{action:'matchFeedback',device,run,correct:i!==2});
   if(i===2)assert.equal(insights.period(db,start,end,end)[0].probability,60);
  }
  const from=base+min,to=base+3*min,note='Vielleicht lief der Geschirrspüler.';
  for(let i=0;i<2;i++)load.act(db,{action:'periodHint',from,to,note});
  assert.equal(insights.hints(db,from,to).length,1);assert.deepEqual(insights.hints(db,to,to+min),[]);
 }finally{db.close();}
});

import pricing from '../nodes/load-prices.cjs';
import patterns from '../nodes/load-patterns.cjs';
test('Übereinstimmende Lernläufe erkennen laufenden Verbrauch, widersprüchliche und gelöschte Muster zählen nicht',()=>{
 const db=setup();
 try{
  const id=1,len=24*min,train=[];
  for(let n=0;n<3;n++){
   const start=base+(5+50*n)*min;
   points(db,start,len,'cycle');
   const {id:run}=load.act(db,{action:'start',device:id},start);
   load.act(db,{action:'stop',device:id,run},start+len);
   load.act(db,{action:'learn',device:id,run});
   train.push(run);
  }
  const t=base+155*min;points(db,t,len,'cycle');
  const now=t+12*min;
  const live=load.recognize(db,now);
  assert.equal(live.device,id);assert.equal(live.examples,3);assert.equal(live.watts,90);
  assert.ok(Math.abs(live.wh-246)<.001);assert.equal(live.cost.priced,false);
  assert.equal(db.prepare('SELECT count(*) n FROM load_run').get().n,3);
  load.act(db,{action:'removeRun',device:id,run:train[0]});
  assert.equal(load.recognize(db,now),null);
  load.act(db,{action:'restoreRun',device:id,run:train[0]});
  db.exec('INSERT INTO load_run(device,start,end,signature,phase,state,source,hours_label) SELECT 2,start,end,signature,phase,state,source,hours_label FROM load_run WHERE device=1');
  assert.equal(load.recognize(db,now),null);
  db.prepare('UPDATE load_run SET signature=? WHERE id=?').run(JSON.stringify(Array(16).fill(100)),train[0]);
  assert.equal(patterns.profiles(db).some(p=>p.device===1),false);
 }finally{db.close();}
});

test('Tarifwechsel, Lücken und offene Vorschläge werden pro Lauf zeitanteilig bewertet',()=>{
 const db=setup(),t=base,H=3600000;
 try{
  const tariff=(a,b,ct)=>db.prepare('INSERT INTO tariff_slots VALUES(?,?,?,?,?,?,?)').run(new Date(a).toISOString(),new Date(b).toISOString(),'test',null,ct,new Date(t).toISOString(),'{}');
  tariff(t,t+H,20);tariff(t+H,t+2*H,-10);
  const run=(start,end,state)=>{
   const {lastInsertRowid:id}=db.prepare('INSERT INTO load_run(device,start,end,state,source,hours_label) VALUES(1,?,?,?,\'Test\',\'Test\')').run(start,end,state);
   db.prepare('INSERT INTO load_segment(run,start,end,watts) VALUES(?,?,?,1000)').run(id,start,end);
   return Number(id);
  };
  const learned=run(t,t+2*H,'learned'),candidate=run(t+2*H,t+3*H,'candidate');
  let cost=pricing.archivePrices(db,t+H/2,t+3*H);
  assert.equal(cost.byRun.get(learned).eur,0);assert.equal(cost.byRun.get(candidate).priced,false);
  assert.equal(cost.byDevice.get(1).missing,false);
  tariff(t+2*H,t+2.5*H,12);
  cost=pricing.archivePrices(db,t,t+3*H);
  assert.ok(Math.abs(cost.byDevice.get(1).eur-.1)<1e-9);
  assert.ok(Math.abs(cost.byRun.get(candidate).eur-.06)<1e-9);
  assert.equal(cost.byRun.get(candidate).missing,true);
 }finally{db.close();}
});

test('Entfernen bereinigt ein Gerät samt Papierkorb und lässt eigene Symbole und andere Geräte intakt',()=>{
 const db=setup();
 try{
  const id=1,exec=b=>load.transaction(db,()=>load.act(db,{device:id,...b}));
  exec({action:'icon',icon:'local_laundry_service'});
  assert.throws(()=>exec({action:'icon',icon:'unbekannt'}));
  const start=base+5*min;points(db,start,4*min,'cycle');
  const {id:run}=load.act(db,{device:id,action:'start'},start);
  assert.throws(()=>exec({action:'removeDevice'}),/laufenden/);
  load.act(db,{device:id,run,action:'stop'},start+4*min);
  exec({run,action:'learn'});exec({run,action:'removeRun'});
  const group=exec({action:'add',name:'Paar',kind:'group',members:[1,2]}).id;
  assert.throws(()=>exec({action:'removeDevice'}),/Paar/);
  exec({action:'removeDevice',device:group});exec({action:'removeDevice'});
  load.initialize(db,base);
  assert.deepEqual(db.prepare('SELECT id FROM load_device').all().map(d=>d.id),[2]);
  assert.equal(db.prepare('SELECT count(*) n FROM load_removed').get().n,0);
  const next=exec({action:'add',name:'Holzspalter'}).id;
  assert.ok(next>group);assert.equal(load.range(db,base,Date.now()).find(d=>d.id===next).symbol,'nature');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('Endgültiges Löschen entfernt auch die gelernte Leistung und vergibt die Lauf-ID nicht erneut',()=>{
 const db=setup();try{
  const device=load.act(db,{action:'add',name:'Prüflast',watts:10,since:base}).id;
  const t=base+5*min,len=4*min;points(db,t,len,'light');
  const {id:run}=load.act(db,{action:'start',device},t);
  load.act(db,{action:'stop',device,run},t+len);load.act(db,{action:'learn',device,run});
  const act=action=>load.transaction(db,()=>load.act(db,{action,device,run}));
  assert.throws(()=>act('purgeRun'));act('removeRun');act('purgeRun');assert.throws(()=>act('restoreRun'));
  assert.equal(db.prepare('SELECT watts FROM load_active_rating WHERE device=?').get(device).watts,10);
  const next=load.act(db,{action:'start',device},t+10*min);assert.ok(next.id>run);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('Aktives Licht verwendet die rückgemeldete Schaltstellung und den Median mehrerer Lernläufe',async()=>{
 const db=setup();let now=base+4*3600000,bits=1<<14;
 const cfg={timers:false,clock:()=>now,sample:async()=>({'348403':{outputs:bits,until:Date.now()+30000}})};
 const monitor=load.lightMonitor(db,msg=>assert.fail(msg),cfg);
 try{
  const device=load.act(db,{action:'add',channel:'living/wall',since:base},base).id;
  for(const [i,watts] of [39,40,44].entries()){
   const start=base+(5+20*i)*min,end=start+4*min;
   const run=db.prepare("INSERT INTO load_run(device,start,end,wh,state,source,hours_label) VALUES(?,?,?,?,'learned','Differenzmessung','Test')").run(device,start,end,watts*(end-start)/3600000).lastInsertRowid;
   const rating=db.prepare("INSERT INTO load_rating(device,at,watts,source) VALUES(?,?,?,'Differenzmessung')").run(device,end,watts).lastInsertRowid;
   db.prepare('INSERT INTO load_rating_origin(rating,run) VALUES(?,?)').run(rating,run);
  }
  await monitor.tick();now+=15000;await monitor.tick();
  const [light]=monitor.activeLights(now);assert.equal(light.watts,40);assert.equal(light.examples,3);
  assert.equal(light.wh,40*15000/3600000);assert.equal(light.cost.priced,false);
  assert.deepEqual(monitor.activeLights(now+46000),[]);
  bits=0;now+=15000;await monitor.tick();assert.deepEqual(monitor.activeLights(now),[]);
 }finally{monitor.close();db.close();}
});

import ledger from '../nodes/load-ledger.cjs';

test('Archivsuche erkennt auch frühere Läufe, setzt ihren Fortschritt fort und speichert den Tarifwert in SQL',()=>{
 const db=setup(),len=24*min,id=1,first=base+5*min;
 try{
  for(let i=0;i<4;i++){
   const start=first+i*50*min;points(db,start,len,'cycle');
   if(!i)continue;
   const {id:run}=load.act(db,{action:'start',device:id},start);
   load.act(db,{action:'stop',device:id,run},start+len);load.act(db,{action:'learn',device:id,run});
  }
  const iso=t=>new Date(t).toISOString();
  db.prepare("INSERT INTO tariff_slots VALUES(?,?,'Test',NULL,20,?,'{}')").run(iso(base),iso(base+86400000),iso(base));
  const stamp=base+5*3600000;
  assert.ok(load.replayBatch(db,stamp,7)>0);
  const checkpoint=()=>db.prepare('SELECT through_ms FROM load_scan_state').get().through_ms;
  const position=checkpoint();ledger.initialize(db);assert.equal(checkpoint(),position);
  let i=0;while(load.replayBatch(db,stamp,20)){assert.ok(++i<50);}
  assert.equal(load.replayBatch(db,stamp,20),0);
  load.transaction(db,()=>ledger.priceBatch(db));
  const matches=db.prepare("SELECT * FROM load_device_history WHERE state='automatic'").all();
  assert.equal(matches.length,1);const r=matches[0];assert.equal(r.device,id);assert.match(r.source,/Archiv/);
  assert.ok(Math.abs(r.end-first-len)<=30000);assert.equal(r.price_state,'complete');assert.ok(Math.abs(r.cost_eur-r.wh*.0002)<1e-8);
  assert.ok(db.prepare("SELECT 1 FROM load_analysis_job WHERE run=? AND task='Historischen Lauf zuordnen'").get(r.id));
  db.prepare('UPDATE tariff_slots SET price_ct_kwh=-10').run();ledger.reprice(db,base,base+86400000);ledger.priceBatch(db);
  assert.ok(db.prepare('SELECT cost_eur FROM load_run_bill WHERE run=?').get(r.id).cost_eur<0);
  assert.equal(ledger.page(db,'history',base,stamp).rows.length,4);
 }finally{db.close();}
});

test('Creditgrenze bleibt nach mehreren Aktualisierungen kumuliert, lokale Jobs funktionieren am Limit',()=>{
 const db=setup();
 try{
  ledger.job(db,'Test','Reservierung',{credits:2,bp:600});
  ledger.initialize(db);for(let i=0;i<3;i++)ledger.page(db,'jobs',0,Date.now()+10000);
  ledger.job(db,'Test','Reservierung',{credits:1,bp:400});
  assert.throws(()=>ledger.job(db,'Test','Über Limit',{credits:.1,bp:1}),/10 %/);
  assert.doesNotThrow(()=>ledger.job(db,'Lokaler Vergleich','Lokal gerechnet'));
  assert.throws(()=>db.exec('UPDATE load_analysis_job SET budget_bp=0 WHERE budget_bp>0'));
  assert.equal(ledger.budget(db).usedPercent,10);
  assert.equal(ledger.budget(db).credits,3);
 }finally{db.close();}
});

test('Standard-Lernworker wertet lokal aus und protokolliert Dienst, Ergebnis und null externe Credits',async()=>{
 const db=setup();const svc=load.cloudWorker(db,()=>{});try{
  const start=base+5*min,end=start+4*min,id=1;points(db,start,end-start,'cycle');
  const {id:run}=load.act(db,{action:'prepare',device:id},start-100000);
  load.act(db,{action:'switchedOn',device:id,run},start);
  load.act(db,{action:'stop',device:id,run},end);await svc.tick(end+100000);
  const log=db.prepare("SELECT * FROM load_analysis_job WHERE run=? AND task='Lernlauf auswerten'").get(run);
  assert.equal(log.status,'fertig');assert.ok(log.finished>=log.started);assert.equal(log.credits,0);assert.match(log.service,/lokale Musteranalyse/);
  assert.equal(db.prepare('SELECT state FROM load_run WHERE id=?').get(run).state,'learned');
 }finally{svc.close();db.close();}
});

test('Gerätestatistik schneidet Laufsegmente an Zeitraumgrenzen ab; Hauswerte zeigen Lücken',()=>{
 const db=setup(),hour=3600000,t=base;
 try{
  const run=db.prepare("INSERT INTO load_run(device,start,end,wh,state,source,hours_label) VALUES(1,?,?,300,'automatic','Muster','Test')").run(t,t+2*hour).lastInsertRowid;
  const put=db.prepare('INSERT INTO load_segment(run,start,end,watts) VALUES(?,?,?,?)');
  put.run(run,t,t+hour,100);put.run(run,t+hour,t+2*hour,200);
  const d=load.range(db,t+.5*hour,t+1.5*hour).find(d=>d.id===1);
  assert.equal(d.wh,150);assert.equal(d.measuredMs,hour);assert.equal(d.peakWatts,200);
  const house=ledger.houseUsage([{interval_start:new Date(t).toISOString(),interval_end:new Date(t+hour).toISOString(),source_by_metric:{house:'local'},house_consumption_kwh:2}],t+.5*hour,t+1.5*hour);
  assert.equal(house.kwh,1);assert.equal(house.coveredPercent,50);
  assert.equal(ledger.houseUsage([],t,t+hour).kwh,null);
 }finally{db.close();}
});

test('Zeitbalken unterscheiden gemessene Null, offenen Verbrauch und unbestätigten Kandidaten',()=>{
 const db=setup(),h=60*min,t=base;
 try{
  const insert=db.prepare("INSERT INTO load_run(device,start,end,state,source,hours_label) VALUES(1,?,?,?,'Smartmeter','Test')");
  const a=insert.run(t+h,t+5*h,'automatic').lastInsertRowid;
  const put=db.prepare('INSERT INTO load_segment(run,start,end,watts) VALUES(?,?,?,?)');
  put.run(a,t+h,t+3*h,0);put.run(a,t+3*h,t+4*h,80);
  const candidate=insert.run(t+6*h,t+7*h,'candidate').lastInsertRowid;
  put.run(candidate,t+6*h,t+7*h,2000);
  const [d]=load.range(db,t,t+24*h).filter(d=>d.id===1);
  assert.equal(d.bins.length,12);assert.deepEqual(d.bins.slice(0,4).map(b=>b.wh),[0,80,null,null]);
  assert.deepEqual(d.bins.slice(0,4).map(b=>b.runMs),[h,2*h,h,0]);
  assert.equal(d.wh,80);assert.equal(d.peakWatts,80);assert.equal(d.measuredMs,3*h);
 }finally{db.close();}
});

import wallBilling from '../nodes/wallbox-billing.cjs';

test('Wallbox-Zähler und Tarif folgen Zeitraumgrenzen und der Fahrzeugzuordnung genau einmal',()=>{
 const db=setup(),iso=t=>new Date(t).toISOString(),h=60*min,t=base;
 try{
  db.prepare('INSERT INTO wallbox_sessions VALUES(1,?,?,?,?,?,0)').run(iso(t),iso(t+2*h),iso(t+2*h),7200,8);
  db.prepare("INSERT INTO wallbox_session_details VALUES(1,'MG',NULL,0,?)").run(iso(t));
  db.prepare("INSERT INTO tariff_slots VALUES(?,?,'Test',NULL,25,?,'{}')").run(iso(t),iso(t+h),iso(t));
  wallBilling.createBilling(db).recordChange(1);
  const bins=[{from:t+h/2,to:t+h},{from:t+h,to:t+1.5*h}];
  const [v]=wallBilling.deviceChartRows(db,bins);
  assert.equal(v.name,'E-Auto · MG');assert.ok(v.defaultVehicle);assert.ok(Math.abs(v.wh-4000)<1e-8);
  assert.ok(Math.abs(v.cost.eur-.5)<1e-8);assert.ok(v.cost.missing);
  assert.ok(v.bins.every(b=>Math.abs(b.wh-2000)<1e-8));
  db.exec("UPDATE wallbox_session_details SET vehicle='Hyundai',revision=1 WHERE session_id=1");
  assert.deepEqual(wallBilling.deviceChartRows(db,bins).map(d=>[d.name,d.defaultVehicle]),[['E-Auto · Hyundai',false]]);
  const [empty]=wallBilling.deviceChartRows(db,[{from:t+2*h,to:t+3*h}]);
  assert.equal(empty.name,'E-Auto · Hyundai');assert.equal(empty.wh,null);
 }finally{db.close();}
});

test('Messsteckdose verarbeitet verspätete und doppelte Meldungen, überspringt Reset und Funklücke',()=>{
 const db=setup(),t=base,device=1;
 try{
  const write=(m,kwh)=>load.recordMeter(db,{device,at:t+m*min,kwh});
  write(10,10.1);write(0,10);write(10,10.1);assert.throws(()=>write(10,20));
  write(20,0);write(30,0);write(60,2);
  const bins=[0,1,2,3,4].map(i=>({from:t+(5+10*i)*min,to:t+(15+10*i)*min}));
  const result=load.meterTotals(db,device,bins);
  assert.ok(Math.abs(result.wh-50)<1e-7);assert.equal(result.coveredPercent,30);
  assert.ok(Math.abs(result.bins[0].wh-50)<1e-7);
  assert.deepEqual(result.bins.slice(1).map(b=>b.wh),[0,0,null,null]);
  assert.equal(result.cost.priced,false);assert.equal(result.cost.missing,true);
  assert.throws(()=>load.recordMeter(db,{device:500,at:t,kwh:10}));
  load.act(db,{action:'removeDevice',device});assert.equal(db.prepare('SELECT count(*) n FROM load_meter_sample').get().n,0);
 }finally{db.close();}
});
