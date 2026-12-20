import {spawn} from "node:child_process";
import {createDriver,createRack} from "../nodes/xn300-driver.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {once} from "node:events";
import {createFeedback} from "../nodes/xn300-feedback.cjs";
import {createMonitor} from "../nodes/xn300-monitor.cjs";
import {discoverLocal,readLocal} from "../nodes/xn300-enroll.cjs";
import {crc16} from "../nodes/xn300-protocol.cjs";
const blocks=JSON.parse(readFileSync(new URL("./fixtures/xn300.json",import.meta.url)));
blocks.project=blocks.actual;
function serialCopy(blocks) {
    const updated=structuredClone(blocks);
    for(const key of ["actual","project","check"]) {
        const parts=updated[key].map(frame=>Buffer.from(frame,"hex"));
        const data=Buffer.concat(parts.map(p=>p.subarray(4,-2)));
        data.write("TEST0002",20,"ascii");
        data.writeUInt16LE(crc16(data.subarray(4)),2);
        let offset=0;
        updated[key]=parts.map(p=>{
            data.copy(p,4,offset,offset+p.length-6);
            offset+=p.length-6;
            p.writeUInt16LE(crc16(p.subarray(1,-2)),p.length-2);
            return p.toString("hex");
        });
    }
    const s=Buffer.from(updated.serial[0],"hex");
    s.write("TEST0002",s.indexOf("TEST0001"),"ascii");
    s.writeUInt16LE(crc16(s.subarray(1,-2)),s.length-2);
    updated.serial=[s.toString("hex")];
    return updated;
}

test("Zwei Racks gleichzeitig lesen, Stopp getrennt und Tausch erkannt",async t=>{
    const second=serialCopy(blocks);
    const devices=[1,2].map(n=>({location:"1-"+n,number:String(n),drivers:["cdc_acm"],
        ports:[{path:"/dev/ttyACM"+n,accessible:true}]}));
    let swap=false;
    const run=async(action,identity)=>{
        if(action==="scan")return {usbId:"188a:3100",devices};
        assert.equal(action,"station");
        const index=identity.startsWith("1-1")?0:1;
        return {usbId:"188a:3100",devices:[devices[index]],state:"read",blocks:(index&&!swap)?second:blocks};
    };
    const ports=await discoverLocal(run);
    assert.deepEqual(ports.map(p=>p.location),["1-1","1-2"]);
    const racks=await Promise.all(ports.map(async p=>{
        const {profile}=await readLocal(p.location,run);
        const rack=createMonitor({profile,run,host:"home",intervalMs:500});
        t.after(()=>rack.close());
        return {profile,rack};
    }));
    assert.deepEqual(racks.map(r=>r.profile.serial),["TEST0001","TEST0002"]);
    const [a,b]=racks.map(r=>r.rack);
    assert.ok((await Promise.all([a.start(),b.start()])).every(r=>r.ok));
    assert.equal((await a.setOutput(3,1,true)).ok,false);
    await a.stop();
    await once(b.events,"sample",{signal:AbortSignal.timeout(3000)});
    assert.equal(a.current(),undefined);
    assert.equal(b.current().sequence,2);
    swap=true;
    const [fault]=await once(b.events,"state",{signal:AbortSignal.timeout(3000)});
    assert.equal(fault.state,"fault");
    assert.equal(b.current(),undefined);
    await assert.rejects(readLocal("1-2/invalid",run));
});

test("Rückmeldung vergleicht neue DI-Werte, meldet Hänger und Erholung",()=>{
    const check=createFeedback({slot:6,output:2,channel:16,delay:500});
    let seq=0;
    const read=(at,desired,actual)=>check.evaluate({at,sequence:++seq,io:{
        outputs:[{slot:3,values:[false,desired,false,false]}],
        inputs:[{slot:6,values:[...Array(15).fill(false),actual]}]}});
    assert.equal(read(0,false,false).quality,"pending");
    assert.equal(read(20,false,false).payload,true);
    assert.equal(read(30,true,false).payload,null);
    assert.equal(read(529,true,false),undefined);
    assert.equal(read(530,true,false).payload,false);
    assert.equal(read(550,true,true).quality,"match");
    assert.equal(read(570,false,true).quality,"pending");
    assert.equal(read(590,false,false).payload,true);
    check.reset();
    assert.equal(read(1000,false,false).quality,"pending");
});

test("Zwei Handbetriebe – gleiche Kanalnummer bleibt pro Rack getrennt",{timeout:9000},async t=>{
    const devices=[1,2].map(n=>({location:"1-"+n,number:String(n),drivers:["cdc_acm"],
        ports:[{path:"/dev/ttyACM"+n,accessible:true}]}));
    const stations=[blocks,serialCopy(blocks)];
    async function run(action,identity) {
        if (action==="scan") return {usbId:"188a:3100",devices};
        const i=identity.startsWith("1-1")?0:1;
        return {usbId:"188a:3100",devices:[devices[i]],state:"read",blocks:stations[i]};
    }
    const startProcess=i=>()=>{
        const child=spawn("/usr/bin/python3",["-B","-u","-c",[
            "import json,sys,xn300_usb",
            "from xn300_manual import manual_session,report",
            "from xn300_test_port import TestPort",
            "port=TestPort()",
            "port.blocks=json.loads(sys.stdin.buffer.readline())",
            "settings=json.loads(sys.stdin.buffer.readline())",
            "result=manual_session(xn300_usb,port,settings,port.blocks)",
            "assert not port.active and port.value==0",
            "report(result)"
        ].join("\n")],{env:{...process.env,PYTHONPATH:"nodes:test"},stdio:["pipe","pipe","inherit"]});
        child.stdin.write(JSON.stringify(stations[i])+"\n");
        return child;
    };
    const [a,b]=await Promise.all(devices.map(async({location},i)=>{
        const reader=createDriver({location,run});
        const {profile}=await reader.detect();
        await reader.close();
        const rack=createRack({profile,run,start:startProcess(i)});
        t.after(()=>rack.close());
        const reply=await rack.start({benchConfirmation:"supervised-unloaded-isolated-reviewed"});
        assert.equal(reply.state,"active",reply.text);
        return rack;
    }));
    try {
        await a.setOutput(3,1,true);
        assert.equal(a.current().io.outputs[0].values[0],true);
        assert.equal(b.current().io.outputs[0].values[0],false);
        await b.setOutput(3,2,true);
        assert.equal((await a.stop()).state,"stopped");
        await once(b.events,"sample",{signal:AbortSignal.timeout(2000)});
        assert.deepEqual(b.current().io.outputs[0].values,[false,true,false,false]);
        assert.equal((await b.stop()).state,"stopped");
    } finally {await Promise.all([a.close(),b.close()]);}
});
