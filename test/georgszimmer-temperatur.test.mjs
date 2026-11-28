import test from 'node:test';
import assert from 'node:assert/strict';
import {runFunctionNode} from './helpers/function-node-harness.mjs';

test('Georgszimmer trennt Mitternacht und 06 Uhr Wiener Zeit, hält Extrema und warnt nur bei neuen Grenzverletzungen',async()=>{
 let temperatures;
 async function read(time,value,overrides={}){
  const at=Date.parse(time);
  const row={serial:'800330',server:'hub5000',port:0,index:0,className:'TemperatureSensor',quality:'live',value,lastRead:at,...overrides};
  const run=await runFunctionNode('gz_temperature',{contextValues:{temperatures},msg:{topic:'phidgets/io',payload:{emittedAt:at,rows:[row]}}});
  temperatures=run.context.get('temperatures');
  return run.result;
 }
 assert.equal((await read('2026-10-24T21:59Z',25))[1],null);
 let [ui,alert]=await read('2026-10-24T22:00Z',25);
 assert.match(alert.payload,/zu warm.*Nacht/);assert.equal(ui.payload.day.date,'2026-10-24');
 assert.equal(ui.payload.night.date,'2026-10-25');
 assert.equal((await read('2026-10-25T00:30Z',26))[1],null);
 assert.equal((await read('2026-10-25T01:30Z',16))[1],null);
 assert.match((await read('2026-10-25T04:59Z',15))[1].payload,/zu kalt/);
 [ui,alert]=await read('2026-10-25T05:00Z',18);
 assert.equal(alert,null);assert.equal(ui.payload.day.min,18);assert.equal(ui.payload.night.min,15);assert.equal(ui.payload.night.max,26);
 for(const invalid of [{quality:'stale'},{lastRead:0},{port:2},{serial:'597039'}]){
  [ui,alert]=await read('2026-10-25T05:01Z',40,invalid);
  assert.equal(alert,null);assert.equal(ui.payload.fresh,false);assert.equal(ui.payload.day.max,18);
 }
 assert.match((await read('2026-10-25T05:02Z',27))[1].payload,/zu warm.*Tag/);
});
