import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createKitchen,maskOf} from "../kitchen.cjs";
import {exportFlowSource,importFlowSource} from "../../tools/flow-source/lib.mjs";
import {fileURLToPath} from "node:url";

const bits=mask=>Array.from({length:7},(_,i)=>Boolean(mask&(1<<i)));
function rack(modus,mask=0,generation=0) {
    return {modus,soll:bits(mask),ok:true,rack:"05317113",at:Date.now(),generation,
        di1:false,di2:false,namen:bits(mask).map((_,i)=>"Licht "+(i+1))};
}
function setup(t,read,initialIdle) {
    const sent=[],writes=[],published=[];
    let now=0;
    const k=createKitchen({send:(id,text)=>{sent.push([id,text]);return true;},now:()=>now,initialIdle,
        publish:data=>published.push(data),transact:async(change,signal)=>{
            writes.push(change);
            return read?read(change,signal):change?.kitchenMask??0;
        }});
    t.after(k.close);
    return {...k,sent,writes,published,advance:ms=>{now+=ms;k.check();}};
}
async function start(k) {
    k.receive(rack("SYNC"));
    await tick();
    assert.deepEqual(k.sent,[[0,"SYNC 0 0"]]);
    k.receive(rack("ACTIVE"));
    return k.handle("Status");
}
test("PICENTER verwendet die drei lokalen Steuerknoten und übersteht den bytegenauen Roundtrip",t=>{
    const temp=mkdtempSync(join(tmpdir(),"picenter-flow-"));
    t.after(()=>rmSync(temp,{recursive:true,force:true}));
    const flowFile=fileURLToPath(new URL("../flows.json",import.meta.url));
    const args={flowFile,sourceRoot:temp,libraryRoot:join(temp,"lib")};
    exportFlowSource({...args,force:true});
    const result=importFlowSource(args);
    assert.equal(result.rendered,readFileSync(flowFile,"utf8"));
    assert.deepEqual(result.nodes.slice(0,4).map(n=>n.type),["tab","picenter-rust","picenter-waveshare","picenter-home"]);
    assert(result.nodes.some(n=>n.id==="kitchen_relay_ui" && n.type==="ui_template"));
    assert(!result.nodes.some(n=>n.type==="light-controller"));
    const version=url=>JSON.parse(readFileSync(new URL(url,import.meta.url))).version;
    assert.equal(version("../../package.json"),version("../package.json"));
});
test("Küchenbild ist auf sieben Wahrheitswerte begrenzt",()=>{
    for(let i=0;i<128;i++) assert.equal(maskOf(bits(i)),i);
    for(const v of [null,{},[],[true],Array(7).fill(1),Array(8).fill(false)]) assert.equal(maskOf(v),null);
});
test("Start und unveränderte Messungen schreiben nichts, externe Änderungen werden übernommen",async t=>{
    let actual=0;
    const k=setup(t,()=>actual);
    await start(k);
    for (let i=0;i<10;i++) k.receive(rack("ACTIVE"));
    assert.deepEqual(k.writes,[null]);
    actual=0x8081;
    for (let i=0;i<4;i++){k.advance(500);k.receive(rack("ACTIVE"));}
    await tick();
    assert.deepEqual(k.writes,[null,null]);
    assert.deepEqual(k.sent.at(-1),[0,"RUN"]);
    assert.equal((await k.handle("Status")).ist,null);
});
for (const rejected of [true,false]) {
    test("SYNC "+(rejected?"abgelehnt":"ohne Antwort")+" · erneut lesen und erst bei frischem DI1 schalten",async t=>{
        let current=0;
        const k=setup(t,change=>change?.kitchenMask??current);
        k.receive(rack("SYNC"));
        await tick();
        assert.deepEqual(k.sent,[[0,"SYNC 0 0"]]);
        if (rejected) k.receive({...rack("SYNC"),reply:0,ok:false});
        else for (let i=0;i<5;i++){k.advance(300);k.receive(rack("SYNC"));}
        assert.deepEqual(k.sent.at(-1),[0,"RUN"]);
        assert.match((await k.handle("Status")).fehler,/nicht bestätigt/);
        current=0x8002;
        for (let i=0;i<6;i++){k.advance(300);k.receive(rack("SYNC",0,1));}
        await tick();
        assert.deepEqual(k.sent.at(-1),[0,"SYNC 1 2"]);
        k.receive(rack("ACTIVE",2,1));
        const status=await k.handle("Status");
        assert.equal(status.fehler,"");
        assert.deepEqual(status.ist,bits(2));
        assert.deepEqual(k.writes,[null,null]);
        k.receive({...rack("ACTIVE",0,1),di1:true,druecke:1});
        await tick();
        assert.deepEqual(k.writes,[null,null,{kitchenMask:0}]);
    });
}
test("Waveshare-Fehler bleibt bis zum frischen Abgleich sichtbar",async t=>{
    const k=setup(t,()=>{throw Error("Gerätekennung abweichend");});
    k.receive(rack("SYNC"));
    await tick();
    k.receive(rack("SYNC",0,1));
    const state=await k.handle("Status");
    assert.match(state.fehler,/Waveshare · Gerätekennung/);
    assert.equal(state.token,null);
    assert.deepEqual(k.writes,[null]);
});
test("IDLE bestätigt erst nach Abbruch des laufenden Schreibens und Freigabe von Rust",async t=>{
    let finish,aborted=false;
    const k=setup(t,(change,signal)=>{
        if (!change) return 0;
        signal.addEventListener("abort",()=>{aborted=true;});
        return new Promise(resolve=>{finish=resolve;});
    });
    const {token}=await start(k);
    k.receive(rack("ACTIVE",127));
    const ack=k.handle("IO-Test");
    assert(aborted);
    k.receive(rack("IDLE",0,1));
    assert.equal((await k.handle("Status")).modus,"STOPPING");
    finish(127);
    const result=await ack;
    assert(result.ok);
    assert.equal(result.modus,"IDLE");
    assert.equal(result.ist,null);
    assert.equal((await k.handle("Licht "+token+" Alles ein")).ok,false);
    for(let i=0;i<9;i++){k.advance(1000);k.receive(rack("IDLE",0,1));}
    await k.handle("IO-Test");
    k.advance(1000);
    assert.equal(k.sent.at(-1)[1],"IDLE");
    for(let i=0;i<9;i++){k.receive(rack("IDLE",0,1));k.advance(1000);}
    assert.equal(k.sent.at(-1)[1],"RUN");
    assert.deepEqual(k.writes,[null,{kitchenMask:127}]);
});
test("Ein Neustart während des Tests, veraltete Zustände und falsche Racks senden keine Ausgänge",async t=>{
    const k=setup(t,null,8000);
    k.receive(rack("SYNC"));
    assert.deepEqual(k.sent,[[0,"IDLE"]]);
    k.receive({...rack("ACTIVE",127),rack:"05348586"});
    k.receive({...rack("ACTIVE",127),at:Date.now()-4000});
    assert.deepEqual(k.writes,[]);
});
test("Keine Wiederholung nach Modbus-Fehler, kein verspäteter Auftrag nach USB-Abbruch",async t=>{
    const k=setup(t,change=>{if (change) throw Error("Keine Antwort");return 0;});
    const {token}=await start(k);
    const line="Licht "+token+" Alles ein";
    const pending=k.handle(line);
    k.receive({...rack("ACTIVE",127),reply:1});
    assert.equal((await pending).ok,false);
    await tick();
    k.receive(rack("OFFLINE",0,1));
    assert.equal((await k.handle(line)).ok,false);
    assert.deepEqual(k.writes,[null,{kitchenMask:127}]);
});
