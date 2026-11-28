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
test('Erkennung benötigt drei Lernbeispiele und eine unabhängig bestätigte Erkennung',()=>{
 const db=setup();try{
 const id=db.prepare("SELECT id FROM load_device WHERE name='Geschirrspüler'").get().id;
 for(let k=0;k<5;k++){
  const t=base+(k*50+5)*min,len=24*min;points(db,t,len,'cycle');
  if(k<3){const {id:run}=load.act(db,{action:'start',device:id,program:'Eco'},t);
   load.act(db,{action:'stop',device:id,run},t+len);
   load.act(db,{action:'learn',device:id,run});}
  else{load.recognize(db,t+len+100000);load.recognize(db,t+len+100000);
   const r=db.prepare('SELECT * FROM load_run WHERE start=?').get(t);
   assert.equal(r.state,k===3?'candidate':'automatic');
   if(k===3)load.act(db,{action:'assign',device:id,run:r.id});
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
