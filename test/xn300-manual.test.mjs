import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {readFileSync} from "node:fs";
import {createManual} from "../nodes/xn300-manual.cjs";
import {relayFrame} from "../nodes/xn300-relay.cjs";
import {decodeStation} from "../nodes/xn300-station.cjs";

const blocks = JSON.parse(readFileSync(new URL("./fixtures/xn300.json",import.meta.url)));
const {actual,project} = decodeStation(blocks,true).config.raw;
const bench = {groupId:"usb-a",host:"virtual",peers:["100.64.0.2","100.64.0.3"]};
function simulate(t,scenario) {
    const busy = new Set();
    const faults = [];
    const ticket = {identity:"1-3:7:/dev/ttyACM3",actual,project};
    const grant = {claim:body=>body.token==="once" && ticket,clear(){}};
    let exited;
    const manual = createManual(bench,grant,busy,host=>{
        assert.equal(host,"virtual");
        const child = spawn("/usr/bin/python3",["-B","test/xn300_manual_test.py",scenario],{
            env:{...process.env,PYTHONPATH:"nodes"},stdio:["pipe","pipe","inherit"]
        });
        exited = once(child,"close");
        return child;
    },text=>faults.push(text));
    t.after(async()=>{
        manual.close();
        if (exited) assert.equal((await exited)[0],0);
        assert.equal(busy.size,0);
    });
    let cursor = {token:"once"};
    async function send(action,fields={},remoteAddress=bench.peers[0],origin="http://100.64.0.1:1880") {
        const response = await manual.handle({
            socket:{remoteAddress,localAddress:"100.64.0.1",localPort:1880},
            headers:{host:"100.64.0.1:1880",origin,"x-xn300-test":"manual"},
            is:t=>t==="application/json",body:{...cursor,action,...fields}
        });
        if (response.ok) cursor={token:response.token,seq:response.seq};
        return response;
    }
    return {send,busy,faults,closed:()=>exited};
}

test("USB-Handbetrieb – nur nach Freigabe, einzelner Besitzer, Rücklesung aller Bits und Abschluss",async t=>{
    assert.throws(()=>relayFrame(16));
    assert.throws(()=>relayFrame(-1));
    const {send,busy}=simulate(t,"complete");
    assert.equal((await send("start",{},"100.64.0.2","https://example.org")).ok,false);
    assert.equal((await send("start",{token:"old"})).ok,false);
    assert.equal((await send("start",{},"100.65.0.2")).ok,false);
    assert.equal(busy.size,0);
    const first = await send("start");
    assert.equal(first.mask,0);
    assert.deepEqual(first.digital,[0,0,0,0]);
    assert.deepEqual(first.analog,Array(7).fill(-30000));
    assert.equal(first.wire,127);
    assert.equal(busy.has(bench.groupId),true);
    assert.equal((await send("start")).ok,false);
    assert.equal((await send("set",{channel:1,value:true},bench.peers[1])).ok,false);
    assert.equal((await send("set",{channel:4,value:true})).mask,8);
    assert.equal((await send("set",{channel:4,value:true})).mask,8);
    assert.equal((await send("set",{channel:2,value:true})).mask,10);
    assert.equal((await send("read")).mask,10);
    assert.equal((await send("set",{channel:4,value:false})).mask,2);
    assert.equal((await send("stop")).state,"stopped");
});

test("USB-Handbetrieb – belegte Station, gesetztes Relais und fehlende Startbestätigung",async t=>{
    for (const scenario of ["existing","occupied","start"]) {
        const {send}=simulate(t,scenario);
        assert.equal((await send("start")).ok,false);
    }
});

test("USB-Handbetrieb – verlorene Antwort, Fehlschlag beim Aus und wiederholte Sequenz",async t=>{
    for (const scenario of ["timeout","off","lost"]) {
        const {send}=simulate(t,scenario);
        assert.equal((await send("start")).mask,0);
        const first=await send("set",{channel:1,value:true});
        if (scenario==="timeout") {
            assert.equal(first.ok,false);
            assert.match(first.text,/Rücknahme/);
        } else {
            assert.equal(first.mask,1);
            const end=scenario==="off" ? await send("stop") : await send("set",{seq:1,channel:3,value:true});
            assert.equal(end.ok,false);
            assert.match(end.text,scenario==="off" ? /vor Ort/ : /Ungültige Folge/);
        }
    }
});

test("USB-Handbetrieb – lokaler Abbruch nach fünf Sekunden ohne Folgebefehl",{timeout:18000},async t=>{
    const {send,closed,busy}=simulate(t,"idle");
    assert.equal((await send("start")).mask,0);
    assert.equal((await send("set",{channel:3,value:true})).mask,4);
    await closed();
    assert.equal(busy.size,0);
    const result = await send("read");
    assert.equal(result.ok,false);
    assert.match(result.text,/Fünf Sekunden.*Aus und Rücknahme über USB bestätigt/);
});

test("USB-Handbetrieb – Abbruch zwischen zwei Anfragen meldet die erste Fehlerstelle nur dem Besitzer",async t=>{
    const {send,closed,busy,faults}=simulate(t,"interrupted");
    assert.equal((await send("start")).mask,0);
    assert.equal((await send("set",{channel:2,value:true})).mask,2);
    await closed();
    assert.equal(busy.size,0);
    assert.equal(faults.length,1);
    assert.match(faults[0],/Platz 3.*Antwortzeit überschritten.*Stopp-Befehl nicht bestätigt.*Antworten.*USB-Pause/);
    assert.doesNotMatch((await send("read",{},bench.peers[1])).text,/Platz 3/);
    assert.doesNotMatch((await send("read",{token:"old"})).text,/Platz 3/);
    const reply = await send("set",{channel:1,value:true});
    assert.equal(reply.ok,false);
    assert.match(reply.text,/Platz 3.*Stopp-Befehl nicht bestätigt/);
    assert.equal(busy.size,0);
});

test("USB-Handbetrieb – verlorene Leseantwort ohne zweiten Auftrag oder neue Sequenz abholen",async t=>{
    const {send,faults}=simulate(t,"readback");
    const start=await send("start");
    const [first,parallel]=await Promise.all([send("read"),send("read")]);
    assert.equal(first.seq,start.seq+1);
    assert.deepEqual(parallel,first);
    assert.deepEqual(await send("read",{seq:start.seq}),first);
    assert.equal((await send("set",{channel:2,value:true})).mask,2);
    assert.equal((await send("read")).mask,2);
    assert.equal((await send("stop")).state,"stopped");
    assert.deepEqual(faults,[]);
});

test("USB-Handbetrieb – verzögerte USB-Werte ohne zweiten Schaltauftrag",async t=>{
    const {send,closed}=simulate(t,"delayed");
    const start=await send("start");
    assert.equal(start.io.outputs.values[0],false);
    assert.equal((await send("set",{channel:1,value:true})).mask,1);
    assert.equal((await send("set",{channel:2,value:true})).mask,3);
    assert.equal((await send("set",{channel:1,value:false})).mask,2);
    assert.equal((await send("stop")).state,"stopped");
    await closed();
});

import {hostname} from "node:os";
import {checkAccess} from "../nodes/xn300-relay.cjs";

test("Handbetrieb – Dashboard per mDNS, Rechnername, Tailscale, IP und localhost ohne USB prüfen",async()=>{
    const names={...bench,dashboardHosts:["home.test.ts.net"]};
    const request=(host,origin="http://"+host,extra={})=>({
        socket:{remoteAddress:"::ffff:100.64.0.2",localAddress:"::ffff:100.64.0.1",localPort:1880},
        headers:{host,origin,"x-xn300-test":"manual",...extra},body:{action:"access"},is:t=>t==="application/json"
    });
    const tester=createManual(names,null,new Set(),()=>assert.fail("Kein Gerät öffnen"));
    for (const host of [hostname(),hostname()+".local","home.test.ts.net","100.64.0.1"]) {
        const res=await tester.handle(request(host+":1880","http://"+host.toLowerCase()+":1880"));
        assert.equal(res.state,"authorized");
    }
    const local=request("localhost:1880");
    local.socket.localAddress="::1";
    assert.equal(checkAccess(local,names,"manual").ok,true);
    const valid=hostname().toLowerCase()+".local:1880";
    for (const rejected of [request("foreign.example:1880"),request(valid,"https://"+valid),
        request(valid,"http://other:1880"),request("100.64.0.1:1881"),
        request(valid,undefined,{"x-forwarded-for":"100.64.0.2"}),request(valid,undefined,{forwarded:"by=proxy"})]) {
        assert.equal((await tester.handle(rejected)).state,"denied");
    }
    const foreign=request(valid);
    foreign.socket.remoteAddress="100.64.0.4";
    assert.equal((await tester.handle(foreign)).state,"denied");
});

test("Handbetrieb – Gatewayfehler wird erkannt und alle Ausgänge werden zurückgenommen",async t=>{
    const {send}=simulate(t,"fault");
    assert.equal((await send("start")).mask,0);
    const result=await send("set",{channel:2,value:true});
    assert.equal(result.ok,false);
    assert.match(result.text,/Rücknahme/);
});

test("USB-Handbetrieb – verspätete Rücklesung unterbricht das schnelle Schalten nicht",async t=>{
    const {send,faults}=simulate(t,"lateRead");
    const start=await send("start");
    const first=await send("read");
    await new Promise(resolve=>setTimeout(resolve,2100));
    const refreshed=await send("read",{seq:start.seq});
    assert.equal(refreshed.seq,first.seq+1);
    const set=await send("set",{channel:2,value:true});
    assert.equal(set.mask,2);
    assert.equal((await send("read",{seq:first.seq})).state,"notice");
    assert.equal((await send("set",{channel:3,value:true})).mask,6);
    assert.equal((await send("stop")).state,"stopped");
    assert.deepEqual(faults,[]);
});
