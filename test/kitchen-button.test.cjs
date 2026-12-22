"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const register=require("../nodes/kitchen-button.js");
const {EventEmitter}=require("node:events");
const net=require("node:net");
const fs=require("node:fs");
const state={ok:true,modus:"Relais lesen",
    soll:Array(7).fill(false),namen:Array(7).fill("Licht"),
    relais:[[3,1],[3,2],[3,3],[3,4],[5,1],[5,2],[5,3]]};
test("Nur vollständige und zum Betrieb passende Antworten",()=>{
    assert(register.valid(state,false));
    assert(register.valid({...state,modus:"Handbetrieb",token:"f".repeat(36)+"-0"}));
    assert(!register.valid({...state,modus:"Simulation · Relais gesperrt"},false));
    assert(!register.valid({...state,soll:[false]},false));
    assert(!register.valid({...state,relais:[]},false));

    assert(!register.valid({...state,modus:"Prüfstand"},false));
});
test("Kein Nachschalten, keine Wiederholung oder Umschaltung mit veraltetem Stand",async t=>{
    let ctor,last,real=false,offline=false;
    const sent=[];
    const mock={nodes:{createNode(){},registerType(_,c){ctor=c;}}};
    register(mock);
    const node=Object.assign(new EventEmitter(),{send(m){last=m.payload;},status(){}});
    ctor.call(node,{});
    t.after(()=>node.emit("close"));
    t.mock.method(fs,"existsSync",()=>real);
    t.mock.method(net,"createConnection",()=>{
        const s=new EventEmitter();
        s.destroy=()=>{};
        s.setEncoding=()=>{};
        s.write=text=>{
            sent.push(text.trim());
            if (offline) return s.emit("error",Error("offline"));
            const data=real?{...state,modus:"Prüfstand",token:"f".repeat(36)+"-0"}:state;
            s.emit("data",Buffer.from(JSON.stringify(data)+"\n"));
        };
        process.nextTick(()=>s.emit("connect"));
        return s;
    });
    const input=(action,id,at=Date.now())=>new Promise(done=>node.emit("input",{payload:{action,id,at}},null,done));
    await input("press");
    await input("status");
    const id=last.id;
    await input("press",id,Date.now()-4000);
    await input("press",id);
    await input("press",id);
    assert.deepEqual(sent,["Relaisstatus","Relaistaster"]);
    real=true;
    await input("press",last.id);
    assert.equal(sent.length,2);
    await input("status");
    await input("press",last.id);
    assert.equal(sent.at(-1),"Relaistaster "+"f".repeat(36)+"-0");
    offline=true;
    const current=last.id;
    await input("press",current);
    assert.equal(last.online,false);
    offline=false;
    await input("status");
    await input("press",current);
    assert.equal(sent.at(-1),"Relaisstatus");
});
test("Jedes Rack braucht seine eigene aktuelle USB-Bestätigung",()=>{
    for(const name of ["ZENTRAL","POWER"]) {
        for(const zustand of ["ONLINE","OFFLINE","FEHLER"]) {
            const line=JSON.stringify({rack:name,zustand});
            assert.equal(register.rackState(name,line),zustand);
            assert.equal(register.rackState(name==="POWER"?"ZENTRAL":"POWER",line),"FEHLER");
        }
        assert.equal(register.rackState(name,undefined),"OFFLINE");
        for(const line of ["{}","null","offline",JSON.stringify(state)])
            assert.equal(register.rackState(name,line),"FEHLER");
    }
});
