import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGroups } from "../nodes/io-tester-groups.cjs";
import vm from "node:vm";
import register from "../nodes/home-automation-io-tester.js";

const { createTester } = register;
const flows = JSON.parse(readFileSync("flows.json"));
const panel = flows.find(n=>n.id === "io_tester_panel");
const device = {location:"2-1.5",number:"7",drivers:["cdc_acm"],
    ports:[{path:"/dev/ttyACM3",accessible:true}]};
const scan = {usbId:"188a:3100", devices:[device]};

function testerWithPort(run,clock) {
    const groups = createGroups();
    groups.change({action:"save",groupId:"usb-1",name:"Gruppe 1",location:device.location,revision:0});
    const check = createTester(run,clock,groups);
    return (action,socket,data)=>check(action,socket,{groupId:"usb-1",revision:1,...data});
}

test("IO Tester – passiver Start und keinerlei Weiterleitung in die Haussteuerung",()=>{
    assert.deepEqual(panel.wires,[["io_tester_runner"]]);
    assert.deepEqual(flows.find(n=>n.id==="io_tester_runner").wires,[[panel.id]]);
    assert.equal(panel.resendOnRefresh,false);
    assert.equal(panel.fwdInMessages,false);
    assert.equal(panel.storeOutMessages,false);
    const calls = [];
    let watch;
    const scope = {send:msg=>calls.push(msg),$watch:(key,handler)=>{watch=handler;},$on(){}};
    const js = panel.format.match(/<script>([\s\S]+?)<\/script>/)[1];
    vm.runInNewContext(js, {scope,setTimeout:()=>1,clearTimeout(){}});
    assert.equal(calls.length,1);
    const init = calls.shift().payload;
    assert.equal(init.action,"list");
    watch({topic:"io-tester/result",payload:{...createGroups().read(),state:"groups",locations:[],request:init.request}});
    assert.equal(scope.current.id,"usb-1");
    assert.equal(scope.groups.length,2);
    scope.runTest("probe");
    assert.equal(calls.length,0);
    scope.runTest("scan");
    scope.runTest("scan");
    assert.equal(calls.length,1);
    const result = request=>({topic:"io-tester/result",payload:{request,state:"ready",token:"abc",validFor:60000}});
    watch(result("andere"));
    assert.equal(scope.busy,true);
    watch(result(calls[0].payload.request));
    scope.runTest("probe");
    assert.equal(calls.length,1);
    scope.state.confirmed = true;
    scope.selectGroup("usb-2");
    assert.equal(scope.history.length,0);
    assert.ok(!scope.state.token);
    scope.selectGroup("usb-1");
    assert.equal(scope.history.length,1);
    assert.equal(scope.state.confirmed,false);
    scope.state.confirmed = true;
    scope.runTest("probe");
    scope.runTest("probe");
    assert.equal(calls.length,2);
    assert.equal(calls[1].payload.token,"abc");
    assert.equal(calls[1].payload.confirmed,true);
});

test("IO Tester – Selbsttest führt das echte Python-Programm nur am virtuellen Port aus",async()=>{
    const reply = await createTester()("selftest","web",{revision:0,groupId:"usb-1"});
    assert.equal(reply.state,"simulated");
    assert.ok(!reply.token);
    execFileSync("/usr/bin/python3",["-B","test/io_tester_usb_test.py"],{
        env:{...process.env,PYTHONPATH:"nodes"},timeout:9000
    });
});

test("IO Tester – ohne eindeutiges Gateway keine Freigabe",async()=>{
    for (const devices of [[],[device,device],[{...device,ports:[]}],
        [{...device,ports:[{...device.ports[0],accessible:false}]}],
        [{...device,ports:[{path:"/dev/tty0",accessible:true}]}]]) {
        const run = testerWithPort(async()=>({...scan,devices}));
        const result = await run("scan","a",{});
        assert.equal(result.state,devices.length?"error":"offline");
        assert.ok(!result.token);
    }
});

test("IO Tester – Bindung an Browser, Anschluss und einmalige Bestätigung",async()=>{
    const sent=[];
    const run = testerWithPort(async (action,identity)=>{
        sent.push([action,identity]);
        return action==="scan"?scan:{...scan,state:"unverified",receivedHex:"aa 05"};
    });
    const {token} = await run("scan","a",{});
    const ok = {token,confirmed:true,identity:"/dev/tty0",cmd:"ignored"};
    assert.equal((await run("probe","b",ok)).state,"error");
    assert.equal((await run("probe","a",{token})).state,"error");
    assert.equal((await run("probe","a",{...ok,token:"other"})).state,"error");
    assert.equal((await run("relay","a",ok)).state,"error");
    const result = await run("probe","a",ok);
    assert.equal(result.state,"unverified");
    assert.equal(result.receivedHex,"aa 05");
    assert.ok(!result.token);
    assert.equal((await run("probe","a",ok)).state,"error");
    assert.deepEqual(sent,[["scan",undefined],["probe","2-1.5:7:/dev/ttyACM3"]]);
});

test("IO Tester – Zeitablauf, parallele Anfragen und Programmfehler",async()=>{
    let clock=0, release;
    const run = testerWithPort(async action=>{
        if(action==="scan")return scan;
        if(action==="probe")throw Error("intern");
        return new Promise(resolve=>{release=resolve;});
    },()=>clock);
    const first = await run("scan","web",{});
    clock=60001;
    assert.equal((await run("probe","web",{token:first.token,confirmed:true})).state,"error");
    const job=run("selftest","web",{});
    assert.equal((await run("scan","b",{})).state,"error");
    release({state:"simulated",bytesSent:9});
    await job;
    const second = await run("scan","web",{});
    const fail=await run("probe","web",{token:second.token,confirmed:true});
    assert.equal(fail.state,"error");
    assert.doesNotMatch(fail.text,/intern/);
    assert.equal((await run("scan","b",{})).state,"ready");
});

test("Zwei Gruppen sind vorbereitet, bleiben nach einem Neustart erhalten und teilen keine Buchse",t=>{
    const dir=mkdtempSync(join(tmpdir(),"io-groups-"));
    t.after(()=>rmSync(dir,{recursive:true}));
    const file=join(dir,"groups.json");
    const store=createGroups(file);
    assert.deepEqual(store.read().groups.map(g=>g.name),["Gruppe 1","Gruppe 2"]);
    const first={action:"save",name:"Erdgeschoss",groupId:"usb-1",location:"1-3",revision:0};
    store.change(first);
    assert.throws(()=>store.change(first),/geändert/);
    const second={...first,groupId:"usb-2",revision:1,name:"Obergeschoss"};
    assert.throws(()=>store.change(second),/anderen Gruppe/);
    assert.throws(()=>store.change({...second,location:"1-4",name:"ERDGESCHOSS"}),/vergeben/);
    assert.throws(()=>store.change({...second,location:"/dev/tty0"}),/Ungültiger/);
    store.change({...second,location:"1-4"});
    assert.deepEqual(createGroups(file).read(),store.read());
    const third=store.change({action:"add",name:"Dritte",location:"",revision:2});
    assert.equal(store.read().groups.length,3);
    store.change({action:"remove",groupId:third,revision:3});
    assert.equal(createGroups(file).read().groups.length,2);
});

test("Zwei simulierte Gateways – Suche, Zuordnung und getrennte Einmalfreigaben",async()=>{
    const second = {location:"3-1",number:"15",drivers:["cdc_acm"],
        ports:[{path:"/dev/ttyACM8",accessible:true}]};
    const sent=[];
    const run=createTester(async(action,identity)=>{
        if(action==="scan")return {...scan,devices:[second,device]};
        sent.push(identity);
        return {...scan,devices:[identity.startsWith("3-1:")?second:device],state:"unverified",receivedHex:"0f"};
    });
    let revision=0;
    async function call(action,groupId,data={}) {
        const res=await run(action,"client",{groupId,revision,...data});
        revision=res.revision;
        return res;
    }
    const choose=await call("scan","usb-1");
    assert.equal(choose.state,"choose");
    assert.ok(!choose.token);
    assert.equal((await call("save","usb-1",{location:"2-9",name:"Bad"})).state,"error");
    assert.equal((await call("save","usb-1",{location:device.location,name:"Bad"})).state,"saved");
    assert.equal((await call("save","usb-2",{location:second.location,name:"Stall"})).state,"saved");
    const firstGrant=await call("scan","usb-1");
    const secondGrant=await call("scan","usb-2");
    assert.ok(firstGrant.token && secondGrant.token && firstGrant.token!==secondGrant.token);
    const probe=(id,token)=>call("probe",id,{token,confirmed:true});
    assert.equal((await probe("usb-1",secondGrant.token)).state,"error");
    assert.equal((await probe("usb-2",secondGrant.token)).port,"/dev/ttyACM8");
    assert.equal((await probe("usb-1",firstGrant.token)).port,"/dev/ttyACM3");
    assert.deepEqual(sent,["3-1:15:/dev/ttyACM8","2-1.5:7:/dev/ttyACM3"]);
    assert.equal((await probe("usb-2",secondGrant.token)).state,"error");
});

function mobilePanel() {
    const calls=[],posts=[],timers=new Map();
    let watch,fixtureTime=100,answer;
    const scope = {
        send:msg=>calls.push(msg.payload),
        $watch:(key,handler)=>{watch=handler;},
        $on(){},$evalAsync:handler=>handler()
    };
    const fetch=async(url,params)=>{
        const body=JSON.parse(params.body);
        posts.push({url,body,header:params.headers["X-XN300-Test"]});
        const data=await answer(body);
        return {ok:data.ok,json:async()=>data};
    };
    const js=panel.format.match(/<script>([\s\S]+?)<\/script>/)[1];
    const document={hidden:false,querySelector:()=>({getClientRects:()=>[{}]})};
    vm.runInNewContext(js,{scope,fetch,AbortController,document,Date:{now:()=>fixtureTime},
        setTimeout:(fn,delay)=>{timers.set(fn,delay);return fn;},
        clearTimeout:key=>timers.delete(key)});
    const respond=payload=>watch({topic:"io-tester/result",payload:{...createGroups().read(),
        request:calls.shift().request,checkedAt:fixtureTime,...payload}});
    respond({state:"groups"});
    function detect() {
        scope.runTest("detect");
        respond({state:"station",manualToken:"one-time",rack:{io:[{slot:3,kind:"DO",channels:[1,2,3,4].map(n=>({label:"DO"+n}))}],mismatch:[],error:0}});
    }
    function expire() {
        fixtureTime+=60001;
        for(const [fn,delay] of [...timers]) if(delay===60000) fn();
    }
    async function readTimer() {
        const [fn]=[...timers].find(([,delay])=>delay===500);
        fn();
        await new Promise(resolve=>setImmediate(resolve));
    }
    return {scope,calls,posts,respond,detect,expire,readTimer,advance:ms=>{fixtureTime+=ms;},replies:fn=>{answer=fn;}};
}

test("IO Tester – Abbrechen und Ablauf löschen die mobile Auswahl ohne USB-Befehl",()=>{
    const {scope,posts,respond,detect,expire,calls}=mobilePanel();
    scope.runTest("scan");
    respond({state:"ready",token:"test",validFor:60000});
    scope.state.confirmed=true;
    scope.cancelProbe();
    scope.runTest("probe");
    assert.equal(calls.length,0);
    detect();
    expire();
    assert.equal(scope.state.stale,true);
    assert.equal(scope.state.manualToken,undefined);
    scope.startManual();
    assert.equal(posts.length,0);
});

function replyFor(mask,seq=1) {
    return {ok:true,state:"active",mask,token:"session",seq,digital:[],analog:[],wire:0,
        io:{outputs:{slot:3,values:[1,2,4,8].map(bit=>Boolean(bit&mask))},inputs:[]}};
}

test("IO Tester – ein Start ohne Impulstaste und ohne Wiederholung bei Verbindungsverlust",async()=>{
    const {scope,posts,detect,replies}=mobilePanel();
    assert.doesNotMatch(panel.format,/Prüfimpuls|Einzelimpuls|io-tester\/pulse|0,5 s schalten/);
    detect();
    replies(()=>{throw Error("Netz verloren");});
    const first=scope.startManual();
    scope.startManual();
    await first;
    assert.equal(posts.length,1);
    assert.equal(posts[0].header,"manual");
    assert.equal(scope.manualNotice.ok,false);
    assert.match(scope.manualNotice.text,/Verbindung verloren/);
    assert.equal(scope.busy,false);
    assert.equal(scope.state.manualToken,undefined);
});

test("IO Tester – nur verlorene Leseantwort einmal neu anfordern, nie eine Schaltung",async()=>{
    const {scope,posts,detect,replies,readTimer}=mobilePanel();
    detect();
    replies(body=>{
        if (body.action==="start") return replyFor(0);
        if (body.action==="read" && posts.length===3) return replyFor(0,2);
        throw new TypeError("Netz verloren");
    });
    await scope.startManual();
    await readTimer();
    assert.deepEqual(posts[1].body,posts[2].body);
    assert.equal(scope.manual.seq,2);
    await scope.toggleRelay(1);
    assert.deepEqual(posts.map(p=>p.body.action),["start","read","read","set"]);
    assert.equal(scope.manual,null);
    assert.match(scope.manualNotice.text,/Verbindung verloren/);
    assert.equal(scope.manualNotice.checked,100);
});

test("IO Tester – eine gemeldete USB-Störung beendet die Rücklesung sofort",async()=>{
    const {scope,posts,detect,replies,readTimer}=mobilePanel();
    detect();
    replies(body=>body.action==="start"?replyFor(0):{ok:false,text:"USB-Lesung an Platz 3 fehlgeschlagen."});
    await scope.startManual();
    await readTimer();
    assert.deepEqual(posts.map(p=>p.body.action),["start","read"]);
    assert.equal(scope.manual,null);
    assert.match(scope.manualNotice.text,/Platz 3/);
});

test("IO Tester – Stopp während der Rücklesung wird einmalig nach der Antwort gesendet",async()=>{
    const {scope,posts,detect,replies}=mobilePanel();
    detect();
    const active=replyFor(0);
    let answer;
    replies(body=>{
        if(body.action==="start")return active;
        if(body.action==="stop")return {ok:true,state:"stopped",text:"Aus bestätigt"};
        return new Promise(resolve=>{answer=resolve;});
    });
    await scope.startManual();
    assert.equal(posts[0].header,"manual");
    assert.equal(posts[0].body.benchConfirmation,"supervised-unloaded-isolated-reviewed");
    const pending=scope.toggleRelay(1);
    scope.endManual();
    scope.endManual();
    scope.toggleRelay(2);
    assert.equal(posts.length,2);
    answer(replyFor(1,2));
    await pending;
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(posts.map(p=>p.body.action),["start","set","stop"]);
    assert.equal(posts[2].body.seq,2);
    assert.equal(scope.manualNotice.ok,true);
    assert.equal(scope.manual,null);
    assert.equal(scope.busy,false);
});

test("IO Tester – ein unbestätigter Stopp wird nicht automatisch wiederholt",async()=>{
    const {scope,posts,detect,replies}=mobilePanel();
    detect();
    const active=replyFor(0);
    replies(()=>posts.length<=2 ? active : {ok:false,text:"Unerwartete Wiederholung"});
    await scope.startManual();
    scope.endManual();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(posts.map(p=>p.body.action),["start","stop"]);
    assert.equal(scope.manualNotice.ok,false);
    assert.match(scope.manualNotice.text,/vor Ort prüfen/);
    assert.equal(scope.manual,null);
});

test("IO Tester – ein Schalter je Ausgang, Doppeltipp und fehlende Rückmeldung",async()=>{
    const {scope,posts,detect,advance,replies}=mobilePanel();
    let mask=0;
    detect();
    replies(body=>{
        if(body.action==="set" && body.channel===4) mask=body.value?8:0;
        return replyFor(mask,posts.length);
    });
    assert.equal(posts.length,0);
    await scope.startManual();
    await scope.toggleRelay(4);
    assert.equal(scope.manual.states[3],true);
    await scope.toggleRelay(4);
    assert.equal(posts.length,2);
    advance(370);
    await scope.toggleRelay(4);
    assert.equal(scope.manual.states[3],false);
    assert.deepEqual(posts.slice(1).map(p=>p.body.value),[true,false]);
    await scope.toggleRelay(3);
    assert.equal(scope.manual,null);
    assert.equal(scope.manualNotice.ok,false);
    assert.match(scope.manualNotice.text,/weicht ab/);
    await scope.toggleRelay(2);
    assert.equal(posts.length,4);
});

test("Gateway-Vorbereitung sichert nur den gelesenen Stand und verlangt eine getrennte Rückprüfung",()=>{
    const {scope,calls,respond,posts}=mobilePanel();
    scope.runTest("detect");
    respond({state:"station",manualToken:"test",reading:"reading",record:{readAt:100},
        rack:{io:[{kind:"DO",channels:[]}],mismatch:[1],gateway:{serial:"TEST1"}}});
    scope.state.label="WZ";
    scope.prepareGateway();
    scope.prepareGateway();
    assert.equal(calls.length,1);
    assert.equal(calls[0].action,"saveNamed");
    assert.equal(calls[0].reading,"reading");
    assert.equal(calls[0].label,"WZ");
    respond({state:"archive",record:{label:"WZ",savedAt:124}});
    assert.equal(scope.state.prepared,true);
    assert.equal(scope.state.manualToken,undefined);
    assert.equal(scope.state.verification,undefined);
    scope.startManual();
    assert.equal(posts.length,0);
    assert.equal(calls.length,0);
});

test("Schnelle Tipps während des Lesens berücksichtigen je Kanal nur die letzte Eingabe",async()=>{
    const {scope,posts,detect,replies,readTimer,advance}=mobilePanel();
    let finish,mask=0;
    detect();
    replies(body=>{
        if (body.action==="read") return new Promise(resolve=>{finish=resolve;});
        if (body.action==="set") {
            const bit=1<<(body.channel-1);
            mask=body.value ? mask|bit : mask&~bit;
        }
        return replyFor(mask,posts.length);
    });
    await scope.startManual();
    await readTimer();
    for (const n of [1,2,3,4,2]) {
        scope.toggleRelay(n);
        advance(90);
    }
    assert.equal(posts.length,2);
    assert.deepEqual([...scope.manual.states],[false,false,false,false]);
    assert.equal(scope.relayLabel(0),"Ein …");
    finish(replyFor(0,2));
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(posts.slice(2).map(p=>p.body.channel),[1,3,4]);
    assert.deepEqual(posts.slice(2).map(p=>p.body.seq),[2,3,4]);
    assert.deepEqual([...scope.manual.states],[true,false,true,true]);
});

test("Stopp verwirft vorgemerkte Schaltungen und trennt Aus von der Modusrückmeldung",async()=>{
    const {scope,posts,detect,replies}=mobilePanel();
    let finish;
    detect();
    replies(body=>{
        if (body.action==="start") return replyFor(0);
        if (body.action==="stop") return {ok:false,state:"checkMode",text:"USB-Sollwerte Aus. Testmodus offen."};
        return new Promise(resolve=>{finish=resolve;});
    });
    await scope.startManual();
    const first=scope.toggleRelay(1);
    scope.toggleRelay(2);
    scope.toggleRelay(3);
    scope.endManual();
    finish(replyFor(1,2));
    await first;
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(posts.map(p=>p.body.action),["start","set","stop"]);
    assert.equal(scope.manualNotice.title,"Bedienung beendet");
    assert.equal(scope.manualNotice.fault,false);
    assert.equal(scope.manualNotice.ok,false);
    assert.equal(scope.reconnecting,true);
    assert.doesNotMatch(panel.format,/USB-Handbetrieb · nicht bestätigt/);
});
