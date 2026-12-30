import {test} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {createWaveshare, matchesDevice, transact} from "../nodes/waveshare-relay.cjs";

const read = "0101000000103dc6";
const off = "0101020000b9fc";
const first = "0101020100b86c";
const last = "0101020080b85c";
const both = "0101020180b9cc";

function simulatedPort(answers,known=true) {
    const sent = [];
    const socket = new EventEmitter();
    socket.destroy = () => {
        socket.destroyed = true;
        socket.emit("close");
    };
    socket.write = command => {
        sent.push(command.toString("hex"));
        const answer = answers.shift();
        if (!answer) return socket.destroy();
        const bytes = Buffer.from(answer,"hex");
        queueMicrotask(()=>{
            socket.emit("data",bytes.subarray(0,2));
            socket.emit("data",bytes.subarray(2));
        });
    };
    const connect = options => {
        assert.equal(options.host,"192.168.0.110");
        assert.equal(options.port,4196);
        return socket;
    };
    const run = change=>transact(change,new AbortController().signal,connect,async()=>known);
    return {sent,run,socket};
}

test("Waveshare liest beide Bytes, schaltet CH1 und CH16 einzeln und liest erneut",async()=>{
    for (const [channel,value,before,write,after,mask] of [
        [1,true,last,"01050000ff008c3a",both,0x8001],
        [16,true,first,"0105000fff00bc39",both,0x8001],
        [16,false,both,"0105000f0000fdc9",first,1],
        [1,false,both,"010500000000cdca",last,0x8000]
    ]) {
        const {run,sent,socket}=simulatedPort([before,write,after]);
        assert.equal(await run({channel,value}),mask);
        assert.deepEqual(sent,[read,write,read]);
        assert(socket.destroyed);
    }
});

test("Waveshare prüft Gerätemeldung und MAC vor dem Schalten",async()=>{
    const line="192.168.0.110  0x1  0x2  04:ee:e8:16:1e:ee  *  enp1s0";
    assert(matchesDevice(line));
    for (const invalid of [line.replace("enp1s0","wlp2s0"),line.replace("0x2","0x0")]) {
        assert(!matchesDevice(invalid));
    }
    assert(!matchesDevice(line.replace("16:1e","16:1f")));
    for (const [reply,known] of [[off,false],["0101020000b9ff",true],["018102c191",true],[off+"00",true]]) {
        const {run,sent}=simulatedPort([reply],known);
        await assert.rejects(run({channel:1,value:true}));
        assert.deepEqual(sent,[read]);
    }
    const {sent,run}=simulatedPort([first]);
    assert.equal(await run({channel:1,value:true}),1);
    assert.deepEqual(sent,[read]);
});

test("Waveshare wiederholt nach falschem Echo oder fehlender Rücklesung keinen Auftrag",async()=>{
    for (const answer of ["0105000fff00bc39","01050000ff008c3a"]) {
        const {run,sent}=simulatedPort([off,answer]);
        await assert.rejects(run({channel:1,value:true}));
        assert.equal(sent.filter(command=>command.startsWith("0105")).length,1);
    }
});

test("Waveshare prüft Herkunft, Aktualität und Werte und erlaubt nur eine Schaltung je Stand",async()=>{
    let time=0, mask=0;
    const commands=[];
    const board=createWaveshare(async change=>{
        if (change) {
            commands.push(change);
            const bit=1<<(change.channel-1);
            mask=change.value ? mask|bit : mask&~bit;
        }
        return mask;
    },()=>time);
    const open=()=>board.handle({action:"read"},"a");
    const action={action:"set",ticket:(await open()).ticket,channel:16,value:true};
    for (const bad of [{channel:0},{channel:17},{channel:"1"},{channel:2.5},{value:1},{value:false},{ticket:""},{action:"toggle"}]) {
        assert.equal((await board.handle({...action,...bad},"a")).ok,false);
    }
    assert.equal((await board.handle(action,"b")).ok,false);
    time=5000;
    assert.equal((await board.handle(action,"a")).ok,false);
    assert.deepEqual(commands,[]);
    let status=await open();
    for(let i=1;i<=16;i++) {
        const set={...action,channel:i,ticket:status.ticket};
        status=await board.handle(set,"a");
        assert.equal(status.mask,2**i-1);
        assert.equal((await board.handle(set,"a")).ok,false);
    }
    assert.equal(commands.length,16);
    board.close();
    assert.equal((await open()).ok,false);
});

test("Waveshare teilt parallele Lesungen und verwirft widersprüchliche Rückmeldungen",async()=>{
    let count=0;
    const board=createWaveshare(async()=>{count++;return 0;});
    const [a,b]=await Promise.all(["a","b"].map(peer=>board.handle({action:"read"},peer)));
    assert.equal(count,1);
    const set={action:"set",channel:3,value:true};
    const results=await Promise.all([board.handle({...set,ticket:a.ticket},"a"),board.handle({...set,ticket:b.ticket},"b")]);
    assert.match(results[0].text,/abweichenden/);
    assert.match(results[1].text,/belegt/);
    assert.equal(count,2);
});
