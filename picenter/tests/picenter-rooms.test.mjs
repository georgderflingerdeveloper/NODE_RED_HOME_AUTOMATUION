import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {switchRoom} from "../rooms.cjs";
const nodes=JSON.parse(readFileSync(new URL("../flows.json",import.meta.url)));
const panels=nodes.filter(n=>n.type==="picenter-room");
const keys=panels.flatMap(n=>n.lights);
test("Alle 50 Einträge laufen ohne HOME-PC und senden nur an ihren festen Empfänger",async()=>{
    assert.equal(keys.length,50);
    const destinations=new Set(["192.168.0.104","192.168.0.105","192.168.0.125","192.168.0.190","127.0.0.1"]);
    for(const light of keys) {
        for(const on of [true,false]){
            const sent=[];
            const result=await switchRoom(light,on,async(channel,state)=>{
                assert.equal(state,on);
                assert(channel>=1 && channel<=7);
                return {ok:true,ist:Array(7).fill(state)};
            },async(host,port,text,expect)=>{
                assert(destinations.has(host));
                assert.equal(port,host==="192.168.0.190"?5020:10000);
                if (expect) assert.equal(expect,text.slice(0,-1)+"-V1");
                else sent.push(text);
            });
            if (light.channel) assert(result.includes("bestätigt") && !sent.length);
            else {
                assert(sent.length);
                assert(sent.every(m=>m.endsWith(on?"-ON":"-OFF")));
                assert(result.includes("ungeprüft"));
            }
        }
    }
});
test("Bei fehlender Empfängerfreigabe oder I/O-Test keine positive Anzeige",async()=>{
    await assert.rejects(switchRoom(keys[0],true,async()=>({ok:false})));
    const sent=[];
    await assert.rejects(switchRoom(keys.at(-1),true,null,async(...args)=>{sent.push(args);throw Error("Offline");}));
    assert.equal(sent.length,1);
    assert.equal(sent[0][2],"WC-CONTROLS?");
});
