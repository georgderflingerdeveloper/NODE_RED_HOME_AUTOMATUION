import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {readChannels,decodeStation} from "../nodes/xn300-station.cjs";
import {address,point} from "../nodes/xn300-rack.cjs";
import {fromStation} from "../nodes/xn300-sample.cjs";
import {createFeedback} from "../nodes/xn300-feedback.cjs";

test("Zweites 7AI-Modul ohne zusätzliches Parameterwort",()=>{
    const bytes=Buffer.from("0000d08ad08ad08ad08ad08ad08ad08a7f00","hex");
    const ai=readChannels({id:8008},bytes);
    assert.equal(ai.channels.length,7);
    assert.ok(ai.channels.every(c=>c.value===-30000 && c.fault==="Drahtbruch"));
    assert.throws(()=>readChannels({id:8008},bytes.subarray(1)));
    assert.throws(()=>readChannels({id:8008},Buffer.alloc(19)));
});

import {crc16,requestFrame} from "../nodes/xn300-protocol.cjs";
import {createDriver,profileFor} from "../nodes/xn300-driver.cjs";
import {confirmation} from "../nodes/xn300-rack.cjs";
import {spawn} from "node:child_process";

function frame(data,remaining=0) {
    const reply=requestFrame([0,remaining,...data]);
    reply[0]=0x65;
    return reply.toString("hex");
}

// Synthetische Station ohne reale Gerätekennungen.
function fixture() {
    const blocks=JSON.parse(readFileSync(new URL("./fixtures/xn300.json",import.meta.url)));
    const ids=[8020,8008,8018,8005,8018,8018,8018,8018,8018,8020,8020,8020,8008,8013];
    const actual=Buffer.alloc(32+ids.length*24);
    actual.writeUInt16LE(actual.length);
    actual[8]=ids.length;
    actual.write("TEST0001",20);
    const object=(key,index,value,slot=0)=>{
        blocks[key]=[frame([12+value.length,0,50,0,index&255,index>>8,slot,slot,8+value.length,0,slot,value.length,...value])];
    };
    ids.forEach((id,i)=>{
        const slot=i+1,offset=32+i*24;
        actual.writeUInt16LE(id,offset);
        actual.write("MOD"+slot,offset+8);
        const size=({8020:2,8008:slot===2?20:18,8018:1,8005:3,8013:18})[id];
        blocks["io"+slot]=[frame([size+4,0,16,0,...Buffer.alloc(size)])];
        blocks["params"+slot]=[frame([6,0,48,0,slot,0])];
        object("id"+slot,0x1027,[id&255,id>>8],slot);
    });
    object("moduleCount",0x1027,[ids.length]);
    object("mode2",0x5080,[0,0],2);
    for(let i=1;i<=6;i++) object("filter"+i+"_2",0x5080+i,[0,0],2);
    actual.writeUInt16LE(crc16(actual.subarray(4)),2);
    blocks.actual=blocks.check=blocks.project=[frame(actual.subarray(0,200),1),frame(actual.subarray(200))];
    return blocks;
}

test("14 Steckplätze mit 64 DI, 40 DO, 14 AI und acht Analog-Sollwerten",()=>{
    const station=decodeStation(fixture(),true);
    const io=fromStation(station);
    assert.deepEqual(io.outputs.map(m=>m.slot),[3,4,5,6,7,8,9]);
    assert.equal(io.inputs.flatMap(m=>m.values).length,64);
    assert.equal(io.outputs.flatMap(m=>m.values).length,40);
    assert.equal(io.analog.flatMap(m=>m.channels).length,14);
    assert.equal(io.analogOutputs[0].values.length,8);
    assert.deepEqual(address("do",{dynamic:true},{slot:4,channel:16}),{slot:4,channel:16});
    assert.throws(()=>point({io},"do",{slot:5,channel:5},"rack"));
    assert.throws(()=>point({io},"ai",{slot:12,channel:1},"rack"));
    assert.equal(point({io},"ao",{slot:14,channel:8},"rack").payload,0);
    const feedback=createFeedback({slot:12,channel:16,outputSlot:4,output:16});
    io.outputs[1].values[15]=true;
    io.inputs[3].values[15]=true;
    feedback.evaluate({io,at:1,sequence:1});
    assert.equal(feedback.evaluate({io,at:2,sequence:2}).quality,"match");
});

async function simulate(t,fail="",supply=3) {
    const blocks=fixture();
    blocks.io4=[frame([7,0,16,0,0,0,supply])];
    const device={location:"1-3",number:"7",drivers:["cdc_acm"],ports:[{path:"/dev/ttyACM3",accessible:true}]};
    const scan={usbId:"188a:3100",devices:[device]};
    const run=async action=>action==="scan" ? scan : {...scan,state:"read",blocks};
    const profile=profileFor(device.location,decodeStation(blocks,true).config);
    const driver=createDriver({profile,run,start(){
        const child=spawn("/usr/bin/python3",["-B","test/xn300_dynamic_port.py",fail],{
            env:{...process.env,PYTHONPATH:"nodes"},stdio:["pipe","pipe","inherit"]});
        child.stdin.write(JSON.stringify(blocks)+"\n");
        return child;
    }});
    t.after(()=>driver.close());
    const rack=await driver.detect();
    assert.equal(rack.canStart,true);
    const started=await driver.start({revision:rack.revision,benchConfirmation:confirmation});
    assert.equal(started.state,"active",started.text);
    return driver;
}

test("16DO – alle Bits schalten, Nachbarplätze unverändert, gesicherte Rücknahme",async t=>{
    const d=await simulate(t);
    for(const [slot,c] of [[5,5],[2,1],[4,17],[14,1]]) assert.equal((await d.setOutput(slot,c,true)).ok,false);
    await d.setOutput(5,2,true);
    for(let i=1;i<=16;i++) {
        const r=await d.setOutput(4,i,true);
        assert.equal(r.ok,true,r.text);
        assert.deepEqual(r.io.outputs[1].values,Array.from({length:16},(_,j)=>j<i));
        assert.deepEqual(r.io.outputs[2].values,[false,true,false,false]);
    }
    const last=await d.setOutput(4,9,false);
    assert.equal(last.io.outputs[1].values.filter(Boolean).length,15);
    assert.equal(last.io.outputs[1].values[8],false);
    assert.equal((await d.stop()).state,"stopped");
});

test("16DO – fehlende Versorgung sperrt nur die betroffene Achtergruppe",async t=>{
    const d=await simulate(t,"",1);
    assert.match((await d.setOutput(4,9,true)).text,/24-V/);
    assert.equal((await d.setOutput(4,8,true)).ok,true);
    assert.equal((await d.stop()).state,"stopped");
});

test("16DO – Quittung fehlt, beide Module zurücksetzen ohne zweites Ein",async t=>{
    const d=await simulate(t,"timeout");
    assert.equal((await d.setOutput(3,1,true)).ok,true);
    const fault=await d.setOutput(4,16,true);
    assert.equal(fault.ok,false);
    assert.match(fault.text,/Rücknahme/);
    assert.equal((await d.setOutput(4,1,true)).ok,false);
});
