import test from "node:test";
import assert from "node:assert/strict";
import {createBackup} from "../shared/kitchen-backup.cjs";

function setup(reserve=()=>true){
    let t=0,mask=0x8080;
    const writes=[];
    const backup=createBackup({reserve,report(){},now:()=>t,run:async change=>{
        if (!change) return mask;
        writes.push(change);
        if ("channel" in change) {
            const bit=1<<(change.channel-1);
            mask=change.value?mask|bit:mask&~bit;
        } else mask=mask&~127|change.kitchenMask;
        return mask;
    }});
    return {...backup,writes,wait:ms=>{t+=ms;},mask:()=>mask};
}
test("Bei getrennter Steuerung nur frischer Gruppentaster, Rückkehr und I/O sperren sofort",async()=>{
    const k=setup(()=>"offline");
    assert.equal(await k.read(),undefined);
    k.wait(5500);
    const first=await k.read();
    assert.equal(first.modus,"ERSATZ");
    assert.ok((await k.switchLight(0,null,k.available,first.token)).ist.every(Boolean));
    assert.equal(k.mask(),0x80ff);
    assert.equal(await k.switchLight(0,null,k.available,first.token),undefined);
    const next=await k.read();
    k.block(10000);
    assert.equal(await k.switchLight(0,null,k.available,next.token),undefined);
    k.wait(10001);
    const stale=await k.read();
    k.observe("ACTIVE");
    assert.equal(await k.switchLight(0,null,k.available,stale.token),undefined);
    assert.equal(k.writes.length,1);
});
test("Kein Licht ohne Übergabe bei erreichbarem Pi, keine Wiederholung",async()=>{
    const k=setup(()=>false);
    k.wait(5001);
    assert.equal(await k.switchLight(1,true,k.available),undefined);
    assert.deepEqual(k.writes,[]);
});
test("Einzellicht im Ersatzbetrieb lässt alle anderen Kanäle unverändert",async()=>{
    const k=setup();
    k.wait(5001);
    await k.switchLight(3,true,k.available);
    assert.equal(k.mask(),0x8084);
    await k.switchLight(2,true,k.available);
    assert.equal(k.mask(),0x8086);
    await k.switchLight(3,false,k.available);
    assert.equal(k.mask(),0x8082);
    assert.equal(await k.switchLight(8,true,k.available),undefined);
    assert.equal(k.writes.length,3);
});
