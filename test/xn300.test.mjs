import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createGroups} from "../nodes/io-tester-groups.cjs";
import {createArchive,differences} from "../nodes/xn300-config.cjs";
import {loadHosts} from "../nodes/xn300-transport.cjs";
import {crc16,identify,readPlan,requestFrame,responseData} from "../nodes/xn300-protocol.cjs";
import {decodeStation} from "../nodes/xn300-station.cjs";
import register from "../nodes/home-automation-io-tester.js";

// XN-312-GW-CAN, Firmware 1.5.305. Seriennummern ersetzt und CRC neu gebildet.
const blocks = JSON.parse(readFileSync(new URL("./fixtures/xn300.json",import.meta.url)));
const device = {location:"1-3",number:"7",drivers:["cdc_acm"],ports:[{path:"/dev/ttyACM3",accessible:true}]};
function reply(data) {
    const frame = requestFrame([0,0,...data]);
    frame[0] = 0x65;
    return [frame.toString("hex")];
}
function temporary(t) {
    const dir = mkdtempSync(join(tmpdir(),"io-test-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    return dir;
}

test("XN300 – Antworten auf Richtung, Länge, Prüfsummen und Reihenfolge prüfen",()=>{
    assert.equal(crc16(Buffer.from("123456789")),0xbb3d);
    assert.equal(readPlan(false).type,"45070000800000005f");
    assert.equal(readPlan(false).io3,"451300003400000c00100003000000000000009106");
    assert.equal(identify("65 06 00 00 80 71 29 e4").type,"XN-312-GW-CAN");
    for (const bad of ["45060000807129e4","65050000807129e4","65060000807129e5","65","xx"]) {
        assert.throws(()=>identify(bad));
    }
    for (const changes of [{actual:blocks.actual.slice(1)},{check:blocks.project},
        {id2:blocks.id1},{io4:blocks.io3},{params2:blocks.params1},{status:blocks.io1},
        {actual:[...blocks.actual].reverse()},{actual:reply(Buffer.alloc(32,5))}]) {
        assert.throws(()=>decodeStation({...blocks,...changes},true));
    }
});

test("XN300 – Reihenfolge, Diagnose und Parameter getrennt von Soll- und Istwerten",()=>{
    const rack = decodeStation(blocks,true);
    assert.deepEqual(rack.io.map(m=>m.id),[8020,8020,8018,8008,8020,8020]);
    assert.deepEqual(rack.io.map(m=>m.channels.length),[16,16,4,7,16,16]);
    assert.equal(rack.planned.length,13);
    assert.deepEqual(rack.mismatch,[1,2,4,5,6,7,8,9,10,11,12,13]);
    assert.equal(rack.config.gateway.firmware,"1.5.305");
    assert.equal(rack.config.modules[3].parameters.length,8);
    assert.equal(rack.config.inputs[6].trigger,7);
    assert.ok(rack.io[3].channels.every(c=>c.fault==="Drahtbruch" && c.value===-30000));
    const io1 = reply([6,0,16,0,1,128]), io3 = reply([5,0,16,0,10]);
    const next = decodeStation({...blocks,io1,io3},true);
    assert.deepEqual(next.io[2].channels.map(c=>c.value),[0,1,0,1]);
    assert.deepEqual(next.io[0].channels.filter(c=>c.value).map(c=>c.label),["DI1","DI16"]);
    assert.deepEqual(differences(rack.config,next.config),[]);
    assert.equal(decodeStation(blocks).config,undefined);
    assert.equal(responseData(blocks.io3[0]).length,5);
});

test("XN300 – zehn gesicherte Versionen über Neustart, keine Messwerte im Archiv",t=>{
    const dir = temporary(t);
    const archive = createArchive(dir);
    const group = {id:"usb-1",name:"Test",host:"laptop",location:"1-3"};
    const {config} = decodeStation(blocks,true);
    for(let i=1;i<=12;i++) archive.save(group,config,i);
    const records = createArchive(dir).read("usb-1");
    assert.equal(records.length,10);
    assert.equal(records[0].savedAt,12);
    assert.equal(records[9].savedAt,3);
    assert.deepEqual(records[0].config,config);
    assert.equal(statSync(join(dir,"usb-1.json")).mode&0o777,0o600);
    assert.doesNotMatch(JSON.stringify(records),/channels|testValue|simulation/);
    assert.throws(()=>archive.read("../other"));
    assert.deepEqual(differences(config,{...config,project:[]}),["Projekt"]);
});

test("XN300 – identische USB-Buchsen auf verschiedenen Rechnern und sichere SSH-Auswahl",t=>{
    const dir = temporary(t);
    const file = join(dir,"io-tester-hosts.json");
    const pi = {id:"pi",name:"Pi",target:"test@pi.local"};
    writeFileSync(file,JSON.stringify([pi]));
    assert.equal(loadHosts(dir).get("pi").target,pi.target);
    writeFileSync(file,JSON.stringify([{...pi,target:"-oProxyCommand=test"}]));
    assert.throws(()=>loadHosts(dir));
    const groups = createGroups();
    for(const [revision,host] of ["laptop","pi"].entries()) {
        groups.change({action:"save",groupId:"usb-"+(revision+1),location:"1-3",host,revision,name:host});
    }
    assert.equal(groups.read().groups[1].host,"pi");
});

test("XN300 – neue Messung für Sicherung, Testwert je Browser, Zeitablauf und Freigabe",async()=>{
    let now=100;
    const groups = createGroups();
    groups.change({action:"save",groupId:"usb-1",host:"laptop",location:"1-3",revision:0,name:"Test"});
    const check = register.createTester(async (action,identity,signal,host,{plan})=>{
        assert.equal(action,"station");
        assert.equal(host,"laptop");
        assert.equal(identity,"1-3");
        assert.ok(plan===readPlan(true) || plan===readPlan(false));
        return {usbId:"188a:3100",devices:[device],state:"read",blocks};
    },()=>now,groups);
    const call=(action,fields={},socket="a")=>check(action,socket,
        {groupId:"usb-1",revision:1,host:"home",...fields});
    const result = await call("detect");
    assert.equal(result.ioConfirmed,true);
    assert.equal((await call("archive")).state,"error");
    const input={identity:result.rack.identity,slot:3,channel:0,value:1,confirmed:true};
    for (const bad of [{identity:"old"},{value:2},{channel:4},{slot:0},{confirmed:false}]) {
        assert.equal((await call("simulate",{...input,...bad})).state,"error");
    }
    const forced=(await call("simulate",input)).rack;
    assert.equal(forced.io[2].channels[0].testValue,1);
    assert.equal(forced.io[2].channels[0].value,0);
    assert.equal((await call("status",{},"b")).rack.simulation,undefined);
    const save=await call("snapshot",{config:{fake:true}});
    assert.deepEqual((await call("archive")).record,save.record);
    assert.equal(save.record.config.gateway.serial,"TEST0001");
    now+=30000;
    assert.equal((await call("status")).rack.simulation,undefined);
    await call("simulate",input);
    assert.equal((await call("release")).rack.simulation,undefined);
    assert.equal((await call("write",input)).state,"error");
});

import {manualCommands,createBench} from "../nodes/xn300-relay.cjs";

test("XN300 – USB-Kommandos im Handbetrieb stimmen mit dem virtuellen COM-Mitschnitt überein",()=>{
    const {start,stop,masks}=manualCommands();
    assert.deepEqual([1,2,4,8].map(mask=>masks[mask]),[
        "451120003400000a00200003000100ff0100f7","451120003400000a00200003000100ff0240f6",
        "451120003400000a00200003000100ff04c0f4","451120003400000a00200003000100ff08c0f1"
    ]);
    assert.equal(start,"450c200034000005002100ffe097");
    assert.equal(masks[0],"451120003400000a00200003000100ff00c137");
    assert.equal(stop,"450c20003400000500210000a0d7");
});

test("XN300 – Freigabe nur für die erkannte Station, frische Lesung und einen Start",async()=>{
    const groups=createGroups();
    groups.change({action:"save",groupId:"usb-1",host:"laptop",location:"1-3",revision:0,name:"Test"});
    const group=groups.read().groups[0];
    const rack=decodeStation(blocks,true);
    const bench={host:"laptop",groupId:"usb-1",location:"1-3",serial:"TEST0001",
        modules:rack.io.map(m=>m.serial),peers:["100.64.0.2"]};
    const report={usbId:"188a:3100",devices:[device],state:"read",blocks};
    let now=1000;
    const check=register.createTester(async()=>report,()=>now,groups,undefined,undefined,bench);
    const ticket=async action=>(await check(action,"socket",{revision:1,groupId:"usb-1"})).manualToken;
    assert.equal(await ticket("detect"),undefined);
    assert.ok(await ticket("snapshot"));
    const permission=createBench(bench,()=>now,groups);
    const record={...group,config:rack.config};
    const offer=()=>permission.offer(group,report,rack,record,"socket");
    const start=token=>permission.claim({token,benchConfirmation:"supervised-unloaded-isolated-reviewed"});
    assert.equal(permission.claim({token:offer()}),undefined);
    const expired=offer();
    now+=60001;
    assert.equal(start(expired),undefined);
    const current=offer();
    assert.equal(start(current).identity,"1-3:7:/dev/ttyACM3");
    assert.equal(start(current),undefined);
    bench.modules[2]="OTHER";
    assert.equal(offer(),undefined);
    assert.equal(await ticket("detect"),undefined);
    assert.equal(check.pulse,undefined);
});

test("XN300 – Namen gehören zur gelesenen Version, keine neue USB-Anfrage, getrennt von Gruppennamen",async t=>{
    const dir=temporary(t);
    const store=createGroups();
    store.change({action:"save",groupId:"usb-1",host:"laptop",location:"1-3",revision:0,name:"Test"});
    const archive=createArchive(dir);
    let calls=0,now=100;
    const run=async()=>{
        calls++;
        return {usbId:"188a:3100",devices:[device],state:"read",blocks};
    };
    const handler=register.createTester(run,()=>++now,store,undefined,archive);
    const cmd=(action,payload={},socket="a")=>handler(action,socket,{groupId:"usb-1",revision:1,...payload});
    const {reading}=await cmd("detect");
    const save={label:"  Prüfung 1  ",reading,config:{fake:true}};
    assert.equal((await cmd("saveNamed",save,"b")).state,"error");
    assert.equal((await cmd("saveNamed",{reading,label:"  "})).state,"error");
    const named=await cmd("saveNamed",save);
    assert.equal(named.record.label,"Prüfung 1");
    assert.equal(named.record.name,"Test");
    assert.equal(named.record.config.gateway.serial,"TEST0001");
    assert.equal((await cmd("saveNamed",save)).state,"error");
    assert.equal(calls,1);
    const group=store.read().groups[0];
    for(let i=0;i<14;i++) archive.save(group,named.record.config,++now);
    assert.equal(archive.read("usb-1").length,11);
    const index=archive.nameQuick("usb-1",now,"Zweiter Stand");
    assert.equal(index,0);
    assert.throws(()=>archive.nameQuick("usb-1",now,"Überschreiben"));
    assert.deepEqual(createArchive(dir).read("usb-1").filter(r=>r.label).map(r=>r.label),["Zweiter Stand","Prüfung 1"]);
});

test("Gateway-Übernahme nur durch erneuten USB-Vergleich bestätigen, Archiv unverändert lassen",async()=>{
    const store=createGroups();
    store.change({action:"save",groupId:"usb-1",host:"laptop",location:"1-3",revision:0,name:"Test"});
    const archive=createArchive();
    const group=store.read().groups[0];
    const {config}=decodeStation(blocks,true);
    archive.save(group,config,100,{label:"Prüfstand"});
    let current=blocks,calls=0;
    const run=async(action,identity,signal,host,options)=>{
        assert.equal(action,"station");
        assert.equal(host,"laptop");
        assert.equal(identity,"1-3");
        assert.equal(options.plan,readPlan(false));
        assert.equal(options.operation,undefined);
        calls++;
        return {usbId:"188a:3100",devices:[device],state:"read",blocks:current};
    };
    const handler=register.createTester(run,Date.now,store,undefined,archive);
    const verify=savedAt=>handler("verifyGateway","a",{groupId:"usb-1",revision:1,savedAt});
    assert.equal((await verify(99)).state,"error");
    assert.equal(calls,0);
    const before=await verify(100);
    assert.equal(before.verification.ok,false);
    assert.equal(before.rack.planned.length,13);
    assert.equal(before.manualToken,undefined);
    current={...blocks,project:blocks.actual};
    const after=await verify(100);
    assert.equal(after.verification.ok,true);
    assert.deepEqual(after.rack.mismatch,[]);
    assert.equal(after.record.config.project.length,13);
    assert.equal(calls,2);
    assert.equal(archive.read("usb-1").length,1);
    const other=structuredClone(config);
    other.modules[0].serial="OTHER";
    archive.save(group,other,101);
    assert.equal((await verify(101)).verification.ok,false);
    archive.save({...group,host:"home"},config,102);
    assert.equal((await verify(102)).state,"error");
    assert.equal(calls,3);
});
