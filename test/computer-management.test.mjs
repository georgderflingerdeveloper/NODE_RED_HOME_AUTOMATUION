import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../nodes/computer-management-core.cjs';
const {Management,magicPacket,sameOrigin}=core;
test('Status und Bestätigung lösen keinen Schaltvorgang aus; Tickets sind gebunden und einmalig',async()=>{
 const calls=[];let clock=1000;
 const m=new Management({now:()=>clock,run:async(h,check)=>{calls.push([h.id,check]);return {stdout:'bereit\n'};}});
 assert.equal((await m.status()).length,6);
 assert.equal(calls.length,6);assert.ok(calls.every(c=>c[1]));
 const {ticket}=m.prepare('A','picenter2','reboot');
 await assert.rejects(m.execute('B',ticket));
 await m.execute('A',ticket);
 await assert.rejects(m.execute('A',ticket));
 assert.deepEqual(calls.filter(c=>!c[1]),[['picenter2',false]]);
 const again=m.prepare('A','picenter2','reboot');await assert.rejects(m.execute('A',again.ticket));
 const expired=m.prepare('A','laptop','shutdown');clock+=61000;
 await assert.rejects(m.execute('A',expired.ticket));
 assert.throws(()=>m.prepare('A','laptop','reboot'));assert.throws(()=>m.prepare('A','other','shutdown'));
});
test('Fehlende SSH-Rechte sperren einen Auftrag; der Start adressiert nur den Laptop',async()=>{
 let wakes=0;
 const m=new Management({run:async(_,check)=>{assert.ok(check);throw Error('denied');},wake:async()=>{wakes++;}});
 await assert.rejects(m.execute('A',m.prepare('A','pientry','reboot').ticket));
 await m.execute('A',m.prepare('A','laptop','wake').ticket);
 assert.equal(wakes,1);assert.equal(magicPacket('c8:0a:a9:be:16:5f').toString('hex'),'ff'.repeat(6)+'c80aa9be165f'.repeat(16));
});
test('Verwaltungsaufträge verlangen die direkte Herkunft und JSON',()=>{
 const h={origin:'http://192.168.0.149:1880',host:'192.168.0.149:1880','content-type':'application/json'};
 assert.ok(sameOrigin({headers:h}));
 assert.equal(sameOrigin({headers:{...h,origin:'http://example.org'}}),false);
 assert.equal(sameOrigin({headers:{...h,'content-type':'text/plain'}}),false);
});
test('Laptop-Shutdown meldet Erfolg erst nach Bestätigung des Timers',async()=>{
 for(const confirmed of [true,false]){
  const calls=[];
  const m=new Management({run:async(h,check)=>{
    calls.push([h.id,check]);return {stdout:check?'bereit':confirmed?'poweroff-queued\n':''};
  }});
  const {ticket}=m.prepare('browser','laptop','shutdown');
  const result=m.execute('browser',ticket);
  if(confirmed)assert.match((await result).message,/vier Sekunden/);
  else await assert.rejects(result);
  assert.deepEqual(calls,[['laptop',true],['laptop',false]]);
 }
});
test('Alle Geräte erscheinen sofort, Teilergebnisse einzeln, erneute Prüfung erzwingt frische Antworten',async()=>{
 const waiting=new Map();let calls=0;
 const m=new Management({run:h=>{calls++;return new Promise(resolve=>waiting.set(h.id,()=>resolve({stdout:'bereit'})));}});
 const start=m.progress();assert.equal(start.hosts.length,6);assert.equal(start.completed,0);assert.ok(start.scanning);
 m.progress(true);assert.equal(calls,6);
 waiting.get('picenter2')();await new Promise(resolve=>setImmediate(resolve));
 const partial=m.progress();assert.equal(partial.completed,1);assert(partial.hosts.find(h=>h.id==='picenter2').ready);assert(partial.hosts.find(h=>h.id==='piwest').checking);
 for(const finish of waiting.values())finish();await m.status();
 assert.equal(m.progress().completed,6);assert.equal(calls,6);assert.equal(m.progress(true).completed,0);assert.equal(calls,12);
 for(const finish of waiting.values())finish();await m.status();
});

test('Nur ein Stammgerät bestätigt die Mobilkopplung. Freigaben sind browsergebunden und überstehen einen Neustart',async()=>{
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {default:register}=await import('../nodes/home-automation-computers.js');
 const dir=mkdtempSync(join(tmpdir(),'computer-pair-'));
 let node,close,input;
 const RED={settings:{userDir:dir},nodes:{
  registerType(_,Ctor){node=new Ctor({});},
  createNode(instance){instance.on=(name,fn)=>{if(name==='close')close=fn;else input=fn;};}
 }};
 async function request(address,step,body={},cookie='',origin='http://192.168.0.149:1880'){
  const req={socket:{remoteAddress:address},method:step==='status'?'GET':'POST',
   headers:{host:'192.168.0.149:1880',origin,'content-type':'application/json',cookie},
   body,params:{step},query:{access:'1'}};
  let result;await input({req},msg=>{result=msg;},()=>{});return result;
 }
 const mobile='192.168.1.170',pc='127.0.0.1';
 try{
  register(RED);assert.ok(node);
  assert.equal((await request(mobile,'prepare',{id:'laptop',action:'wake'})).statusCode,403);
  const offer=await request(mobile,'pair');const cookie=offer.headers['Set-Cookie'].split(';')[0],code=offer.payload.code;
  assert.match(code,/^[0-9]{8}$/);
  assert.equal((await request(mobile,'pair',{},cookie)).payload.code,code);
  assert.equal((await request(mobile,'approve',{code},cookie)).statusCode,403);
  assert.equal((await request(pc,'approve',{code},'','http://example.org')).statusCode,403);
  assert.equal((await request(pc,'approve',{code})).statusCode,undefined);
  assert.equal((await request(pc,'approve',{code})).statusCode,409);
  close();register(RED);
  assert.equal((await request(mobile,'status')).payload.control,false);
  assert.equal((await request('192.168.1.172','status',{},cookie)).payload.control,true);
  assert.equal((await request('192.168.1.172','status',{},cookie)).payload.canApprove,false);
  assert.equal((await request('203.0.113.44','status',{},cookie)).payload.control,false);
  assert.ok((await request(mobile,'prepare',{id:'picenter2',action:'reboot'},cookie)).payload.ticket);
 }finally{close?.();rmSync(dir,{recursive:true,force:true});}
});
