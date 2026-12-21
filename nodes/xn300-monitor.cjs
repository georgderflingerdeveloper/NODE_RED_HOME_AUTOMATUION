"use strict";

const {EventEmitter}=require("node:events");
const {isDeepStrictEqual}=require("node:util");
const {createDriver}=require("./xn300-driver.cjs");
const {queryStation}=require("./xn300-core.cjs");
const {createTransport}=require("./xn300-transport.cjs");
const {fromStation}=require("./xn300-sample.cjs");

// Reiner Lesebetrieb. Nach der Identitätsprüfung werden nur die kurzen
// Status- und Kanalabfragen benutzt. Der USB-Testmodus bleibt unberührt.
function createMonitor(options) {
    const {profile,host,intervalMs,hosts,run=createTransport(hosts)}=options;
    const driver=createDriver({...options,run});
    const events=new EventEmitter();
    events.setMaxListeners(0);
    const abort=new AbortController();
    let mismatch, sample, timer, state="idle", sequence=0, generation=0, closed=false, pending;
    function notify(next,ok,text) {
        const reply={state:next,ok,text};
        if (state!==next) {
            state=next;
            if (next!=="active") sample=undefined;
            events.emit("state",reply);
        }
        return reply;
    }
    async function poll(token,first) {
        try {
            let io;
            if (first) {
                const detected=await driver.detect();
                if (!detected.ok || !isDeepStrictEqual(profile,detected.profile)) throw Error("Rackprofil stimmt nicht überein.");
                io=detected.io; mismatch=detected.mismatch;
            } else {
                const {station,error}=await queryStation(run,host,profile.location,false,abort.signal);
                if (error || station.error || station.gateway.serial!==profile.serial ||
                    station.io.length!==profile.modules.length || station.io.some((m,i)=>
                        m.id!==profile.modules[i].id || m.serial!==profile.modules[i].serial)) {
                    throw Error("Rack oder Verbindung prüfen.");
                }
                io=fromStation(station); mismatch=station.mismatch;
            }
            if (generation!==token) return {state:"stopped",ok:false};
            const reply=notify("active",true,"Nur lesen");
            sample={...reply,at:Date.now(),sequence:++sequence,mismatch,configurationId:profile.configurationId,io};
            events.emit("sample",sample);
            if (generation===token) timer=setTimeout(()=>{pending=poll(token,false);},Math.max(intervalMs,500));
            return reply;
        } catch {
            if (generation===token) return notify("fault",false,"USB-Lesung oder Profil prüfen.");
            return {state:"stopped",ok:false};
        }
    }
    function start() {
        if (closed || ["starting","active","stopping"].includes(state)) return {ok:false,text:"Lesung belegt."};
        notify("starting",true,"Erkennung");
        pending=poll(++generation,true);
        return pending;
    }
    async function stop() {
        generation++;
        clearTimeout(timer);
        notify("stopping",true,"Lesung endet");
        await pending;
        return notify("stopped",true,"Lesung beendet");
    }
    async function close() {
        closed=true;
        abort.abort();
        events.removeAllListeners();
        await driver.close();
        return stop();
    }
    return {start,stop,close,events,current:()=>sample,status:()=>state,
        setOutput:async()=>({ok:false,text:"Nur lesen. Relais gesperrt."})};
}
module.exports={createMonitor};
