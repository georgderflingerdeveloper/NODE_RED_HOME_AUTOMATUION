import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {readFileSync} from "node:fs";
import {setTimeout as wait} from "node:timers/promises";
import {createDriver,release} from "../nodes/xn300-driver.cjs";
import {configurationId,fromStation} from "../nodes/xn300-sample.cjs";
import {decodeStation} from "../nodes/xn300-station.cjs";

const fixture=JSON.parse(readFileSync(new URL("./fixtures/xn300.json",import.meta.url)));
const blocks={...fixture,project:fixture.actual};
const device={location:"1-3",number:"7",drivers:["cdc_acm"],ports:[{path:"/dev/ttyACM3",accessible:true}]};
const scan={usbId:"188a:3100",devices:[device]};
const run=async (action,identity)=>{
    if (action==="scan") return scan;
    assert.equal(action,"station");
    assert.equal(identity,"1-3:7:/dev/ttyACM3");
    return {...scan,state:"read",blocks};
};
const confirmation="supervised-unloaded-isolated-reviewed";

async function simulate(t,scenario="application",extra={}) {
    const inspector=createDriver({run});
    const {profile,canStart}=await inspector.detect();
    assert.equal(canStart,false);
    await inspector.close();
    const samples=[], faults=[];
    const driver=createDriver({run,profile,intervalMs:150,onSample:r=>samples.push(r),onFault:r=>faults.push(r),
        start:()=>spawn("/usr/bin/python3",["-B","test/xn300_manual_test.py",scenario],{
            env:{...process.env,PYTHONPATH:"nodes"},stdio:["pipe","pipe","inherit"]
        }),...extra});
    t.after(()=>driver.close());
    const start=async()=>{
        const rack=await driver.detect();
        assert.equal(rack.canStart,true,rack.text);
        return driver.start({revision:rack.revision,benchConfirmation:confirmation});
    };
    return {driver,profile,samples,faults,start};
}

test("XN300 USB – dynamische Erkennung, Datenqualität und Versionsbindung",async t=>{
    const {driver,profile,faults}=await simulate(t);
    const rack=await driver.detect();
    assert.deepEqual(rack.profile,profile);
    assert.deepEqual(rack.modules.map(m=>m.count),[16,16,4,7,16,16]);
    assert.equal(rack.mismatch.length,0);
    assert.equal(rack.io.inputs.flatMap(m=>m.values).length,64);
    assert.deepEqual(rack.io.analog[0].channels[1],{raw:-30000,value:null,quality:"wireBreak"});
    const changed=structuredClone(rack.config);
    changed.raw.actual="anderer Lesezähler";
    assert.equal(configurationId(changed),profile.configurationId);
    changed.modules[2].serial="andere";
    assert.notEqual(configurationId(changed),profile.configurationId);
    assert.equal((await driver.execute({action:"start",buildId:"alt"})).state,"notice");
    assert.equal((await driver.start({revision:rack.revision})).ok,false);
    const other=createDriver({run,profile:{...profile,serial:"andere"}});
    assert.equal((await other.detect()).canStart,false);
    await other.close();
    assert.equal(faults.length,0);
    const station=decodeStation(blocks,true);
    station.io[3].channels[1]={value:-7,fault:""};
    station.io.push({kind:"?",raw:"12",slot:7,id:9900});
    const data=fromStation(station);
    assert.deepEqual(data.analog[0].channels[1],{raw:-7,value:-7,quality:"valid"});
    assert.deepEqual(data.unknown,[{slot:7,id:9900,raw:"12"}]);
});

test("XN300 USB – Anwendung liest ohne Klicks weiter und kann mehrfach starten und beenden", {timeout:20000},async t=>{
    const {driver,start,samples,faults}=await simulate(t);
    const first=await start();
    assert.equal(first.state,"active",first.text);
    assert.equal(first.driverVersion,release.driverVersion);
    const on=await driver.setOutput(3,2,true,first.revision);
    assert.deepEqual(on.io.outputs[0].values,[false,true,false,false]);
    assert.equal((await driver.setOutput(3,1,true,first.revision)).state,"notice");
    assert.equal((await driver.setOutput(4,1,true)).state,"notice");
    await wait(5500);
    assert.ok(samples.length>=12);
    assert.ok(samples.every((r,i)=>r.revision===on.revision && r.sequence===on.sequence+i+1 &&
        r.io.outputs[0].values[1] && r.io.analog[0].channels.length===7 && r.io.inputs.length===4));
    const off=await driver.setOutput(3,2,false,on.revision);
    assert.equal(off.io.outputs[0].values.some(Boolean),false);
    assert.equal((await driver.stop()).state,"stopped");
    const count=samples.length;
    await wait(260);
    assert.equal(samples.length,count);
    assert.equal((await driver.setOutput(3,2,true)).state,"notice");
    assert.equal((await start()).state,"active");
    assert.equal((await driver.close()).state,"stopped");
    assert.equal(faults.length,0);
});

test("XN300 USB – Aus vor Stopp von ausstehender Modusrückmeldung unterscheiden",async t=>{
    const {driver,start,faults}=await simulate(t,"stuck");
    assert.equal((await start()).state,"active");
    const stop=await driver.stop();
    assert.equal(stop.state,"checkMode");
    assert.equal(stop.offBeforeStop,true);
    assert.equal(stop.ok,false);
    assert.equal(faults.length,0);
});

test("XN300 USB – Änderung der Gerätenummer verwirft die Erkennung",async()=>{
    const driver=createDriver({run:async(...args)=>{
        const r=await run(...args);
        return args[0]==="scan" ? r : {...r,devices:[{...device,number:"12"}]};
    }});
    assert.equal((await driver.detect()).state,"fault");
    await driver.close();
});
