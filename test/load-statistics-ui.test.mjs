import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const template=readFileSync('flow-src/flows/kosten--kosten_flow/templates/geraete-leistung.html','utf8');
const script=template.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
const hour=3600000,start=Date.UTC(2024,0,7,23);
const intervals=Array.from({length:7},(_,i)=>({from:start+24*i*hour,to:start+24*(i+1)*hour}));

function device(id,name,values,members){
 const bins=intervals.map((b,i)=>({...b,wh:values[i]??null,measuredMs:values[i]==null?0:hour,runMs:hour}));
 return {id,name,bins,period:{runs:1,ms:hour},wh:values.length?values.reduce((sum,v)=>sum+(v||0),0):null,
  memberIds:members,measuredMs:hour};
}
async function dashboard(devices){
 const data={devices,from:intervals[0].from,to:intervals.at(-1).to,intervals,records:[],training:[]};
 const scope={$evalAsync:fn=>fn(),$on:()=>{}};
 vm.runInNewContext(script,{scope,fetch:async()=>({ok:true,json:async()=>data}),URLSearchParams,
  requestAnimationFrame:()=>{},setInterval:()=>{},window:{addEventListener:()=>{}},localStorage:{getItem:()=>null,setItem:()=>{}}});
 await new Promise(resolve=>setImmediate(resolve));
 return scope;
}

test('Geräteübersicht enthält jeden Verbraucher einmal und unterscheidet offen von gemessener Null',async()=>{
 const fridge=device(1,'Kühlschrank',[700,400]);
 fridge.meter={wh:220,bins:intervals.map((b,i)=>({...b,wh:i===0?220:null})),cost:{},coveredPercent:20};
 const s=await dashboard([fridge,device(2,'Licht',[0]),device(3,'Pumpe',[])]);
 assert.deepEqual(Array.from(s.overview,r=>[r.name,r.value,r.place]),[['Kühlschrank',.22,1],['Licht',0,2],['Pumpe',null,undefined]]);
 assert.equal(s.charts[0].bins[0].value,.22);
});

test('Simulierte Zeitbalken variieren und ergeben denselben Verbrauch wie der einzelne Gerätebalken',async()=>{
 const s=await dashboard([device(1,'Waschmaschine',[]),device(2,'LED-Licht',[])]);
 assert.equal(s.source,'simulation');assert.equal(s.overview.length,2);
 assert.ok(new Set(s.charts[0].bins.map(b=>b.value)).size>1);
 for(const row of s.overview)assert.ok(Math.abs(row.value-row.bins.reduce((sum,b)=>sum+b.value,0))<1e-10);
 assert.ok(Math.abs(s.overview[0].value-370*4/1000)<1e-10);
 s.setSource('archive');assert.equal(s.overview.length,2);assert.ok(s.overview.every(r=>r.value===null));
});
