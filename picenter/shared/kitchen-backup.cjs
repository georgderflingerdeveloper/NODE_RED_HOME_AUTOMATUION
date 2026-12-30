"use strict";

const {randomUUID}=require("node:crypto");
const {transact}=require("./waveshare-relay.cjs");

const names=["Küche oben","Küche Ecke","Dunstabzug Licht","Rechts neben Küchentüre","Licht 5","Licht 6","Licht 7"];

// Nur neue, bewusste Aufträge vom Küchentaster am Dashboard oder von Alexa.
// Ein Fehler des ersten Schaltwegs löst nie eine Wiederholung über den zweiten aus.
function createBackup({reserve,report,run=transact,now=()=>performance.now()}) {
    let blockedUntil=now()+5000, lease=0, busy, reading, grant, closed=false;
    const available=()=>!closed && now()>=blockedUntil;
    function block(ms) {
        lease=0;
        blockedUntil=Math.max(blockedUntil,now()+ms);
        grant=null;
        busy?.abort();
    }
    function observe(mode) {
        if (mode==="ACTIVE") block(5000);
        if ((mode==="IDLE" || mode==="STOPPING") && now()>=lease) block(10000);
    }
    function snapshot(mask) {
        const bits=mask&127;
        if (!grant || grant.mask!==bits || grant.until<=now()) {
            grant={mask:bits,token:randomUUID(),until:now()+3500};
            report(bits);
        }
        return {ok:true,center:"PICENTER",modus:"ERSATZ",namen:names,token:grant.token,
            ist:names.map((_,i)=>Boolean(bits & (1<<i)))};
    }
    async function read() {
        if (!available() || busy) return;
        if (grant && grant.until-now()>2700) return snapshot(grant.mask);
        if (!reading) {
            reading=run(null,new AbortController().signal).finally(()=>{reading=null;});
        }
        try {
            const mask=await reading;
            if (available() && !busy) return snapshot(mask);
        } catch {grant=null;}
    }
    async function switchLight(channel,on,permit,token) {
        if (!available() || busy || reading || !permit()) return;
        if (!Number.isInteger(channel) || channel<0 || channel>7) return;
        if (token) {
            if (channel!==0 || !grant || token!==grant.token || grant.until<=now()) return;
            on=grant.mask===0;
        }
        if (typeof on!=="boolean") return;
        grant=null;
        const job=busy=new AbortController();
        // Ist der Pi erreichbar, vor dem Schreiben seine lokale Ausgabe anhalten.
        // Bei einer unterbrochenen Verbindung gibt es keine wartenden Aufträge.
        const claim=now();
        lease=claim+11500;
        try {
            const held=await reserve();
            if (!held || job.signal.aborted || !available() || !permit() || now()-claim>2000) {
                lease=0;
                return;
            }
            if (held==="offline") lease=0;
            const change=channel===0 ? {kitchenMask:on?127:0} : {channel,value:on};
            const mask=await run(change,job.signal);
            const ok=channel===0 ? (mask&127)===change.kitchenMask : Boolean(mask&(1<<(channel-1)))===on;
            if (ok && !job.signal.aborted && available()) return snapshot(mask);
        } catch {grant=null;}
        finally {busy=null;}
    }
    return {read,switchLight,observe,block,available,close(){closed=true;block(0);}};
}
module.exports={createBackup,names};
