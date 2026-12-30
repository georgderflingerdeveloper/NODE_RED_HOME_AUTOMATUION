import {spawn} from "node:child_process";
import {createServer,createConnection} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {cpSync,symlinkSync,writeFileSync,mkdtempSync,renameSync,rmSync} from "node:fs";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";

const root=fileURLToPath(new URL(".",import.meta.url));
const dir=mkdtempSync(join(tmpdir(),"picenter-lab-"));
const input=join(dir,"input");
const fault=join(dir,"voltage");
const socket=join(dir,"licht.sock");
let mask=0x9c80;
const changes=[];
const errors=[];
function button(bits) {
    writeFileSync(input+".tmp",String(bits));
    renameSync(input+".tmp",input);
}

function frame(bytes) {
    let crc=65535;
    for (const byte of bytes) {
        crc^=byte;
        for (let i=0;i<8;i++) crc=(crc>>>1)^((crc&1)?0xa001:0);
    }
    return Buffer.from([...bytes,crc&255,crc>>>8]);
}
const board=createServer(client=>{
    client.on("error",()=>{});
    let data=Buffer.alloc(0);
    client.on("data",chunk=>{
        data=Buffer.concat([data,chunk]);
        while (data.length>=8) {
            const req=data.subarray(0,8);
            data=data.subarray(8);
            assert.deepEqual(frame(req.subarray(0,6)),req);
            if (req[1]===1) client.write(frame([1,1,2,mask&255,mask>>>8]));
            else {
                const coil=req.readUInt16BE(2);
                assert.equal(req[1],5);
                assert(coil<7);
                mask=req[4]?mask|(1<<coil):mask&~(1<<coil);
                changes.push([coil+1,Boolean(req[4])]);
                client.write(req);
            }
        }
    });
});
function request(command) {
    return new Promise((resolve,reject)=>{
        const client=createConnection(socket,()=>client.write(command+"\n"));
        let text="";
        client.setTimeout(4000,()=>client.destroy(Error("Zeitlimit")));
        client.on("error",reject);
        client.on("data",data=>{text+=data;});
        client.on("end",()=>{try{resolve(JSON.parse(text));}catch(e){reject(e);}});
    });
}
async function waitFor(test,seconds=4) {
    const end=Date.now()+1000*seconds;
    let last;
    do {
        await delay(50);
        try { last=await request("Status"); } catch {continue;}
        if (test(last)) return last;
    } while (Date.now()<end);
    throw Error("Status nicht erreicht "+JSON.stringify(last)+" "+errors.slice(-6).join(""));
}
const ready=s=>s.modus==="ACTIVE" && s.token;
let red;
try {
    for (const name of ["nodes","settings.js","kitchen.cjs","rooms.cjs","flows.json"]) cpSync(join(root,name),join(dir,name),{recursive:true});
    cpSync(join(root,"shared/waveshare-relay.cjs"),join(dir,"driver.cjs"));
    cpSync(join(root,"shared/kitchen-backup.cjs"),join(dir,"kitchen-backup.cjs"));
    cpSync(join(root,"shared/kitchen-button.js"),join(dir,"nodes/kitchen-button.js"));
    cpSync(join(root,"shared/kitchen-button.html"),join(dir,"nodes/kitchen-button.html"));
    symlinkSync(join(root,"node_modules"),join(dir,"node_modules"),"dir");
    board.listen(0,"127.0.0.1");
    await once(board,"listening");
    // Der Testtreiber lässt ausschließlich Loopback zu, auch bei fehlender Konfiguration.
    writeFileSync(join(dir,"waveshare-relay.cjs"),[
        'const {transact}=require("./driver.cjs");',
        'const connect=({signal})=>require("node:net").createConnection({host:"127.0.0.1",port:'+board.address().port+',signal});',
        'exports.transact=(change,signal)=>transact(change,signal,connect,async()=>true);'
    ].join("\n"));
    writeFileSync(join(dir,"package.json"),JSON.stringify({name:"picenter-lab",version:"0.0.0",private:true}));
    cpSync(process.env.LAB_READER || join(root,"eaton/target/debug/examples/lab"),join(dir,"picenter-eaton"));
    button(1);
    const editor=createServer();
    editor.listen(0,"127.0.0.1");
    await once(editor,"listening");
    const port=editor.address().port;
    editor.close();
    red=spawn(process.env.NODE_RED_BIN || "node-red",["--userDir",dir,"--port",String(port)],{
        cwd:dir,env:{...process.env,RUNTIME_DIRECTORY:dir,LAB_INPUT:input,LAB_FAULT:fault},stdio:["ignore","pipe","pipe"]
    });
    for (const stream of [red.stdout,red.stderr]) stream.on("data",line=>{errors.push(String(line));console.error(String(line).trimEnd());});
    let state=await waitFor(ready,75);
    assert.equal(state.di1,true);
    assert.equal(changes.length,0);
    console.log("Node-RED gestartet · gehaltener DI1 ohne Schaltung");
    button(0);
    await waitFor(s=>s.di1===false);
    button(2);
    await waitFor(s=>s.di2);
    assert.equal(changes.length,0);
    button(3);
    state=await waitFor(s=>ready(s)&&s.ist.every(Boolean));
    assert.deepEqual(changes,Array.from({length:7},(_,i)=>[i+1,true]));
    button(0);
    await waitFor(s=>s.di1===false);
    button(1);
    await waitFor(s=>s.rest_ms>118000);
    assert.equal(changes.length,7);
    console.log("Rust XN300 → licht.rs → Modbus CH1–7 · Doppeldruck · DI2 ohne Schaltung");
    const stale=state.token;
    state=await request("IO-Test");
    assert.equal(state.modus,"IDLE");
    assert(state.ok);
    button(0);
    await delay(100);
    button(1);
    assert.equal((await request("Licht "+stale+" Alles aus")).ok,false);
    mask=0x9c82;
    await delay(150);
    assert.equal((await request("Status")).modus,"IDLE");
    state=await waitFor(ready,14);
    assert.equal(state.di1,true);
    assert.equal(state.rest_ms,null);
    assert.deepEqual(state.ist,[false,true,false,false,false,false,false]);
    assert.equal(changes.length,7);
    console.log("IDLE bestätigt · Fernbefehl und DI1 gesperrt · Rückkehr nach Zeitablauf ohne Nachschalten");
    button(0);
    await waitFor(s=>s.di1===false);
    button(1);
    state=await waitFor(s=>ready(s)&&!s.ist.some(Boolean));
    assert.equal(mask,0x9c80);
    const command="Licht "+state.token+" Kochen";
    state=await request(command);
    assert(state.ok);
    assert.equal(mask,0x9c87);
    assert.equal((await request(command)).ok,false);
    assert((await request("Licht "+state.token+" Alles aus")).ok);
    assert.equal(mask,0x9c80);
    button("abgezogen");
    await waitFor(s=>s.modus==="OFFLINE");
    const count=changes.length;
    button(1);
    await waitFor(ready,5);
    assert.equal(changes.length,count);
    console.log("SSH-Socket · Szenen · USB-Abbruch und Wiederanlauf · CH8–16 unverändert");
    button(0);
    await waitFor(s=>ready(s)&&s.di1===false);
    writeFileSync(fault,"4");
    button(1);
    const diagnostic=s=>s.modus==="OFFLINE" && s.fehler?.includes("Spannungsfehler");
    state=await waitFor(s=>diagnostic(s)&&s.fehler.includes("DI1 gedrückt"),7);
    assert.equal(state.token,null);
    assert.equal(state.di1,null);
    button(0);
    await waitFor(s=>diagnostic(s)&&s.fehler.includes("DI1 frei"));
    button(1);
    await waitFor(s=>diagnostic(s)&&s.fehler.includes("Impulse 1"));
    assert.equal(changes.length,count);
    rmSync(fault);
    await waitFor(s=>ready(s)&&s.di1===true,6);
    assert.equal(changes.length,count);
    button(0);
    await waitFor(s=>ready(s)&&s.di1===false);
    button(1);
    await waitFor(s=>ready(s)&&s.ist.every(Boolean));
    assert.equal(mask,0x9cff);
    console.log("Spannungsfehler · DI1 sichtbar und gesperrt · erst neuer Druck nach Freigabe schaltet");
} finally {
    if (red && red.exitCode===null) {
        const end=once(red,"exit");
        red.kill();
        const timeout=setTimeout(()=>red.kill("SIGKILL"),5000);
        await end;
        clearTimeout(timeout);
    }
    board.close();
    rmSync(dir,{recursive:true,force:true});
}
