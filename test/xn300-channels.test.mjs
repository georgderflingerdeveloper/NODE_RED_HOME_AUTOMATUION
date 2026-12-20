import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {readFileSync,mkdtempSync,rmSync,mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {EventEmitter,once} from "node:events";
import {setTimeout as wait} from "node:timers/promises";
import {createRack,profileFor} from "../nodes/xn300-driver.cjs";
import {registerChannels} from "../nodes/xn300-channels.cjs";
import {address,confirmation,createRack as shared,restartGuard} from "../nodes/xn300-rack.cjs";
import {decodeStation} from "../nodes/xn300-station.cjs";

const fixture=JSON.parse(readFileSync(new URL("./fixtures/xn300.json",import.meta.url)));
const blocks={...fixture,project:fixture.actual};
const profile=profileFor("1-3",decodeStation(blocks,true).config);
const scan={usbId:"188a:3100",devices:[{location:"1-3",number:"7",drivers:["cdc_acm"],
    ports:[{path:"/dev/ttyACM3",accessible:true}]}]};
const run=async action=>action==="scan" ? scan : {...scan,state:"read",blocks};
const start=()=>spawn("/usr/bin/python3",["-B","test/xn300_manual_test.py","headless"],
    {env:{...process.env,PYTHONPATH:"nodes"},stdio:["pipe","pipe","inherit"]});
const settings={benchConfirmation:confirmation};
function directory(t) {
    const dir=mkdtempSync(join(tmpdir(),"xn300-control-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    return dir;
}

test("Headless – bestätigter Aufbau läuft ohne Browser und setzt mehrere Relais nacheinander",{timeout:20000},async t=>{
    const guard=restartGuard(directory(t),profile);
    const rack=createRack({profile,run,start,guard,intervalMs:130});
    t.after(()=>rack.close());
    assert.equal((await rack.start()).ok,false);
    const active=await rack.start(settings);
    assert.equal(active.state,"active",active.text);
    assert.equal(guard.blocked(),true);
    const results=await Promise.all([rack.setOutput(3,1,true),rack.setOutput(3,3,true)]);
    assert.deepEqual(results[1].io.outputs[0].values,[true,false,true,false]);
    assert.equal((await rack.setOutput(3,1,false,active.revision)).ok,false);
    await wait(5400);
    assert.ok(rack.current().sequence>15);
    assert.equal((await rack.stop()).state,"stopped");
    assert.equal((await rack.setOutput(3,2,true)).ok,false);
    assert.equal((await rack.start({...settings,automatic:true})).ok,false);
    assert.equal((await rack.start(settings)).state,"active");
    assert.equal((await rack.close()).state,"stopped");
    assert.equal(guard.blocked(),false);
});

test("Abweichende Sollbestückung verhindert den Start",async()=>{
    const r=createRack({profile:profileFor("1-3",decodeStation(fixture,true).config),
        run:async action=>action==="scan"?scan:{...scan,state:"read",blocks:fixture},
        start:()=>assert.fail("Kein Start")});
    assert.match((await r.start(settings)).text,/Sollmodule/);
    await r.close();
});

test("Abbruch sperrt Autostart und verwirft wartende Schaltaufträge",async t=>{
    const guard=restartGuard(directory(t),profile);
    let fail, calls=0;
    const r=shared(options=>{
        fail=options.onFault;
        return {detect:async()=>({ok:true,canStart:true,mismatch:[]}),
            start:async()=>({ok:true,state:"active",at:Date.now()}),
            setOutput:async()=>{calls++;return {ok:false,state:"fault"};},
            close:async()=>({ok:true,state:"closed"})};
    },{guard});
    await r.start(settings);
    await Promise.all([r.setOutput(3,1,true),r.setOutput(3,2,true)]);
    assert.equal(calls,1);
    assert.equal(r.current(),undefined);
    fail({state:"fault",ok:false});
    await r.close();
    assert.equal(guard.blocked(),true);
});

test("Node-RED – eine Sitzung, dynamische Adressen, Drahtbruch, Rückmeldung und Stopp",{timeout:10000},async t=>{
    const userDir=directory(t);
    const types={}, nodes={};
    const RED={events:new EventEmitter(),settings:{userDir},nodes:{
        createNode(node,cfg) {
            Object.assign(node,{messages:[],send(m){this.messages.push(m);},error:assert.fail,warn:assert.fail,
                on:EventEmitter.prototype.on,emit:EventEmitter.prototype.emit,status(){}});
            nodes[cfg.id]=node;
        },
        getNode:id=>nodes[id],registerType:(name,type)=>{types[name]=type;}
    }};
    mkdirSync(join(userDir,"xn300-usb"));
    writeFileSync(join(userDir,"xn300-usb","rack.json"),JSON.stringify(profile));
    registerChannels(RED,()=>profile,opt=>createRack({...opt,run,start}));
    const owner=new types["xn300-rack"]({id:"a",profile:"rack",reviewed:true});
    const rack=owner.connection;
    t.after(()=>rack.close());
    function node(kind,slot,dynamic=true) {
        return new types["xn300-"+kind]({id:kind,rack:"a",slot,channel:1,dynamic});
    }
    const di=node("di",1),ai=node("ai",4),relay=node("do",3),control=node("control");
    const input=(n,msg)=>new Promise((resolve,reject)=>n.emit("input",msg,m=>n.send(m),err=>err?reject(err):resolve()));
    const sample=once(rack.events,"sample");
    RED.events.emit("flows:started");
    await sample;
    assert.equal(typeof di.messages[0].payload,"boolean");
    await input(di,{slot:6,channel:16});
    assert.equal(di.messages.at(-1).topic,"xn300/a/6/di16");
    await input(ai,{slot:4,channel:2});
    assert.equal(ai.messages.at(-1).quality,"wireBreak");
    assert.equal(ai.messages.at(-1).payload,null);
    assert.equal(ai.messages.at(-1).raw,-30000);
    for(const msg of [{payload:1},{payload:true,retain:true},{payload:true,dup:true},
        {payload:true,slot:1},{payload:true,channel:5}]) await assert.rejects(input(relay,msg));
    await input(relay,{payload:true,channel:4});
    assert.equal(relay.messages.at(-1).payload,true);
    assert.equal(relay.messages.at(-1).setpoint,true);
    await input(control,{payload:"stop"});
    assert.equal(control.messages.at(-1).payload,"stopped");
    assert.equal(rack.current(),undefined);
    di.emit("close");ai.emit("close");
    assert.equal(rack.events.listenerCount("sample"),0);
    assert.deepEqual(address("do",{slot:"3",channel:"1"},{slot:1,channel:4}),{slot:3,channel:1});
});
