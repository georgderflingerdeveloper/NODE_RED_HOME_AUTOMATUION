import test from "node:test";
import assert from "node:assert/strict";
import {createIoSession} from "../nodes/xn300-io.cjs";

const sample = {state:"active",mask:0,watchdogSeconds:5,digital:[1,0,0x8000,7],
    analog:[1,2,-30000,4,5,6,7],wire:4};

test("XN300-Schnittstelle – Adressen, Drahtbruch, alle sechzehn Ausgangskombinationen und Stopp",async()=>{
    let mask=0;
    const io=createIoSession(async cmd=>{
        if (cmd.action==="stop") return {state:"stopped"};
        if (cmd.action==="set") {
            const bit=1<<(cmd.channel-1);
            mask=cmd.value?mask|bit:mask&~bit;
        }
        return {...sample,mask};
    });
    assert.throws(()=>io.read());
    const first=await io.start({});
    assert.equal(first.io.version,1);
    assert.deepEqual(first.io.inputs.map(m=>m.slot),[1,2,5,6]);
    assert.equal(first.io.inputs[2].values[15],true);
    assert.deepEqual(first.io.analog.channels[2],{raw:-30000,wireBreak:true});
    assert.equal(first.io.analog.channels[1].wireBreak,false);
    assert.throws(()=>io.setOutput(5,true));
    assert.throws(()=>io.setOutput(1,1));
    for(let value=0;value<=15;value++) {
        const expected=[1,2,4,8].map(bit=>Boolean(value&bit));
        for(const [i,on] of expected.entries()) await io.setOutput(i+1,on);
        assert.deepEqual((await io.read()).io.outputs,{slot:3,values:expected});
    }
    assert.equal((await io.stop()).state,"stopped");
    await assert.rejects(io.read());
});

test("XN300-Schnittstelle – unerwartete Nebenbits, beschädigte Daten und belegte Verbindung",async()=>{
    for(const bad of [{mask:3},{mask:0},{digital:[1,2,3]},{analog:[]},{wire:-1},{watchdogSeconds:0}]) {
        const io=createIoSession(async cmd=>cmd.action?{...sample,mask:1,...bad}:sample);
        await io.start({});
        await assert.rejects(io.setOutput(1,true),/USB-Rückmeldung/);
        await assert.rejects(io.setOutput(2,true),/beendet/);
    }
    const io=createIoSession(async()=>sample);
    await io.start({});
    const pending=io.read();
    await assert.rejects(io.setOutput(1,true),/belegt/);
    await pending;
    await assert.rejects(io.stop(),/Testmodus/);
});
