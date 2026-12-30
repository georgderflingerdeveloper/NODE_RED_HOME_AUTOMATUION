"use strict";

const {randomUUID} = require("node:crypto");

function lights(mask) {
    return Array.from({length:7},(_,i)=>Boolean(mask & (1<<i)));
}

function maskOf(bits) {
    if (!Array.isArray(bits) || bits.length!==7 || bits.some(v=>typeof v!=="boolean")) return null;
    return bits.reduce((mask,on,i)=>mask | (Number(on)<<i),0);
}

// Der Rust-Prozess ist allein für Taster, Szenen und Nachlauf zuständig.
// Die Freigabe für einen neuen Schaltvorgang braucht ein frisches Rack und das Istbild.
function createKitchen({send, transact, publish, now=()=>performance.now(), saveIdle=()=>{}, initialIdle=0}) {
    let state, mask=null, sampled=-Infinity, readAt=-Infinity, retryAt=0;
    let operation, pending, lastReport, closed=false, token, tokenAt, transitionAt=-Infinity;
    let idleUntil=initialIdle, lastRequest=0, syncAt=null, expected=null, fault="";
    const fresh=()=>now()-sampled<1200;
    const paused=()=>idleUntil>now();
    const available=()=>!closed && fresh() && state?.modus==="ACTIVE" && !paused() &&
        mask!==null && now()-readAt<4500 && !operation && !pending && expected===mask;

    function snapshot(ok=true) {
        const online=fresh() && !!state;
        const mode=paused() ? (online && state.modus==="IDLE" && !operation ? "IDLE":"STOPPING")
            : online ? state.modus : "OFFLINE";
        const confirmed=mask!==null && now()-readAt<4500 && mode==="ACTIVE";
        const ready=available();
        if (ready && (!token || now()-tokenAt>3500)) {
            token=randomUUID();
            tokenAt=now();
        }
        const data=online ? state : {};
        return {ok,center:"PICENTER",modus:mode,rack:data.rack,fehler:data.fehler || fault,
            di1:data.di1??null,di2:data.di2??null,druecke:data.druecke,bewegungen:data.bewegungen,
            soll:data.soll??null,ist:confirmed ? lights(mask):null,namen:data.namen,
            ereignis:data.ereignis,zeile:data.zeile,rest_ms:data.rest_ms,token:ready?token:null};
    }

    function report() {
        const key=[state?.modus,state?.di1,state?.di2,state?.druecke,state?.bewegungen,
            state?.fehler,fault,mask,state?.ereignis,state?.rest_ms!=null,paused()].join("|");
        if (key===lastReport) return;
        lastReport=key;
        const data=snapshot();
        delete data.token;
        publish(data);
    }

    function finish(ok) {
        if (!pending) return;
        const job=pending;
        clearTimeout(job.timer);
        pending=null;
        job.resolve(snapshot(ok));
    }

    function reset() {
        token=null;
        mask=expected=null;
        syncAt=null;
        operation?.abort();
        finish(false);
    }

    function restart(reason="") {
        fault=reason;
        reset();
        state=null;
        retryAt=now()+1800;
        if (!closed && !paused()) send(0,"RUN");
        report();
    }

    function request(text) {
        return new Promise(resolve=>{
            const id=++lastRequest;
            pending={id,resolve,timer:setTimeout(()=>restart("Rust antwortet nicht auf den Lichtbefehl."),2800)};
            if (!send(id,text)) finish(false);
        });
    }

    async function update(target) {
        const job=operation=new AbortController();
        const change=target===null ? null : {kitchenMask:target};
        try {
            const actual=await transact(change,job.signal);
            if (job.signal.aborted || closed || paused() || !fresh()) return;
            if (!Number.isInteger(actual) || actual<0 || actual>65535 ||
                (target!==null && (actual&127)!==target)) throw Error("Rücklesung abweichend");
            const next=actual & 127;
            if (state.modus==="SYNC") {
                if (!send(0,"SYNC "+state.generation+" "+next)) return restart("Rust nicht erreichbar.");
                syncAt=now();
            } else if (target===null && next!==mask) {
                // Fremde Änderung lesen und als Ausgangslage übernehmen, nie zurückschreiben.
                return restart();
            }
            mask=next;
            readAt=now();
        } catch (error) {
            if (!job.signal.aborted) restart("Waveshare · "+error.message);
        } finally {
            operation=null;
            pump();
            report();
        }
    }

    function pump() {
        if (closed || !fresh() || !state || operation || paused() || now()<retryAt) return;
        if (state.modus==="SYNC") {
            if (syncAt===null) return void update(null);
            // Bei verzögerter USB-Abfrage kann Rust SYNC als veraltet ablehnen.
            // Nur den Abgleich neu beginnen, niemals einen Schaltauftrag wiederholen.
            if ((state.reply===0 && state.ok===false) || now()-syncAt>=1500)
                restart("Rust hat den Relaisstand nicht bestätigt.");
            return;
        }
        if (state.modus!=="ACTIVE") return;
        if (mask===null) return restart("Relaisstand fehlt. Neuer Abgleich läuft.");
        fault="";
        if (expected!==mask) return void update(expected);
        if (pending?.accepted) finish(true);
        if (now()-readAt>=2000) void update(null);
    }

    function receive(data) {
        if (closed) return;
        const target=maskOf(data?.soll);
        if (!data || !Number.isSafeInteger(data.at) || Math.abs(Date.now()-data.at)>1000 ||
            data.rack!=="05317113" || target===null || !Number.isSafeInteger(data.generation)) {
            if (state) restart();
            return;
        }
        if (state && data.generation!==state.generation) reset();
        sampled=now();
        state=data;
        if (data.modus==="ACTIVE" && !paused()) {
            if (expected!==target) token=null;
            expected=target;
            if (pending && pending.id===data.reply) {
                if (data.ok) pending.accepted=true;
                else finish(false);
            }
        }
        transition();
        pump();
        report();
    }

    function transition() {
        if (!state || now()-transitionAt<650) return;
        const shouldPause=paused();
        if (shouldPause===(state.modus==="IDLE")) return;
        reset();
        transitionAt=now();
        send(0,shouldPause?"IDLE":"RUN");
    }

    async function idle() {
        // Erst nach Rust-Bestätigung und Ende einer laufenden TCP-Transaktion übernehmen.
        idleUntil=now()+10000;
        fault="";
        saveIdle(idleUntil);
        if (state?.modus!=="IDLE" || !fresh()) {
            reset();
            transitionAt=now();
            if (!send(0,"IDLE")) return snapshot(false);
        }
        const until=performance.now()+1200;
        while (!closed && performance.now()<until) {
            if (fresh() && state?.modus==="IDLE" && !operation) return snapshot();
            await new Promise(resolve=>setTimeout(resolve,15));
        }
        return snapshot(false);
    }

    async function handle(text) {
        if (closed) return snapshot(false);
        if (text==="IO-Test") return idle();
        if (text==="Rackstatus") return {rack:"ZENTRAL",zustand:
            fresh() && ["ACTIVE","SYNC"].includes(state?.modus) && !paused() ? "ONLINE":"OFFLINE"};
        if (text==="Status" || text==="Relaisstatus") return snapshot();
        const match=/^Licht ([0-9a-f-]{36}) ([^\r\n\0]{1,65})$/.exec(text);
        if (!match || !available() || match[1]!==token || now()-tokenAt>4500 ||
            /^(IDLE|RUN|SYNC|Status)/i.test(match[2])) return snapshot(false);
        token=null;
        return request(match[2]);
    }

    function check() {
        if (closed) return;
        if (!fresh() && state) restart("Keine aktuellen Daten von Rust.");
        transition();
    }
    function close() { closed=true; reset(); }
    return {receive,handle,check,close};
}

module.exports={createKitchen,maskOf};
