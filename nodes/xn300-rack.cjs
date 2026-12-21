"use strict";

const {EventEmitter} = require("node:events");
const {mkdirSync,writeFileSync,rmSync,existsSync} = require("node:fs");
const {join} = require("node:path");

const confirmation = "supervised-unloaded-isolated-reviewed";
const limits = {di:16,ai:7,do:16,ao:8};

function address(kind,config,msg={}) {
    const limit = limits[kind];
    const slot = config.dynamic && msg.slot!==undefined ? msg.slot : Number(config.slot);
    const channel = config.dynamic && msg.channel!==undefined ? msg.channel : Number(config.channel);
    if (!Number.isInteger(slot) || slot<1 || slot>32 || !Number.isInteger(channel) || channel<1 || channel>limit) {
        throw Error("Ungültiger Steckplatz oder Kanal für "+kind.toUpperCase()+".");
    }
    return {slot,channel};
}

function point(sample,kind,{slot,channel},rack) {
    const group = {di:"inputs",ai:"analog",do:"outputs",ao:"analogOutputs"}[kind];
    const module = sample.io[group]?.find(item=>item.slot===slot);
    const index = channel-1;
    if (!module || !(index in (module.channels || module.values))) throw Error("Kanal am Steckplatz fehlt.");
    const value = kind==="ai" ? module.channels[index] : {value:module.values[index],quality:"valid"};
    const msg = {topic:"xn300/"+rack+"/"+slot+"/"+kind+channel,rack,slot,channel,
        payload:value.value,quality:value.quality,at:sample.at,sequence:sample.sequence,
        configurationId:sample.configurationId,revision:sample.revision};
    if (kind==="ai") Object.assign(msg,{raw:value.raw,diagnostic:module.diagnostic,wire:module.wire});
    if (kind==="do" || kind==="ao") {
        msg.setpoint=true;
        if (module.diagnostic!==undefined) msg.diagnostic=module.diagnostic;
        if (module.supply) msg.supplyOK=module.supply[index>>3];
    }
    return msg;
}

// Beim Absturz bleibt die Sperre stehen. Nur ein geprüfter Neustart per
// Bedienauftrag oder das saubere Ende beim Deploy gibt den Autostart frei.
function restartGuard(userDir,profile) {
    if (!profile || !/^[a-zA-Z0-9_-]{1,48}$/.test(profile.serial)) throw Error("Rackprofil prüfen.");
    const dir=join(userDir,"xn300-usb");
    const file=join(dir,profile.serial+".stopped");
    return {
        blocked:()=>existsSync(file),
        block() {
            mkdirSync(dir,{recursive:true});
            writeFileSync(file,"Vor neuem Start Stellung und USB-Testmodus prüfen.\n",{mode:0o600});
        },
        clear:()=>rmSync(file,{force:true})
    };
}

// Ein gemeinsames Prozessabbild für alle Knoten. Nur der Treiber besitzt
// die Leseuhr und die Freigabe. Ein Stop verwirft noch wartende Aufträge.
function createRack(createDriver,options) {
    const {guard,onState=()=>{},...driverOptions}=options;
    const events=new EventEmitter();
    events.setMaxListeners(0);
    let sample, state="idle", epoch=0, closing=false, running, lastWrite, queued=0;
    const driver=createDriver({...driverOptions,onSample:publish,onFault:publish});
    const notice=text=>({state:"notice",ok:false,text});
    function publish(reply) {
        if (closing || state==="stopping" && reply.state==="active") return reply;
        const previous=state;
        state=reply.state;
        sample=state==="active" ? reply : undefined;
        if (state==="fault") epoch++;
        if (state!==previous || !reply.ok) {
            events.emit("state",reply);
            onState(reply);
        }
        if (sample) {
            events.emit("sample",sample);
            options.onSample?.(sample);
        }
        if (state==="fault") options.onFault?.(reply);
        return reply;
    }
    async function launch(settings,token) {
        const detected=await driver.detect();
        if (token!==epoch || closing) return notice("Start abgebrochen.");
        if (!detected.ok) return publish(detected);
        if (!detected.canStart || detected.mismatch.length) {
            return publish(notice("Profil, Sollmodule, Ausgänge und USB-Testmodus prüfen."));
        }
        const reply=await driver.start({revision:detected.revision,benchConfirmation:settings.benchConfirmation});
        return token===epoch ? publish(reply) : notice("Start abgebrochen.");
    }
    function start(settings={}) {
        if (closing || running || sample || state==="stopping") return Promise.resolve(notice("Rack belegt."));
        if (settings.benchConfirmation!==confirmation) return Promise.resolve(notice("Prüfstand bestätigen."));
        if (settings.automatic && guard?.blocked()) return Promise.resolve(publish(notice("Nach Stopp oder Abbruch vor Ort prüfen und neu starten.")));
        guard?.block();
        publish({state:"starting",ok:true});
        running=launch(settings,++epoch).finally(()=>{running=undefined;});
        return running;
    }
    function write(slot,channel,value,revision) {
        if (!sample || closing || typeof value!=="boolean" || queued>=8 ||
            (revision!==undefined && revision!==sample.revision)) return Promise.resolve(notice("Schaltauftrag abgelehnt."));
        const token=epoch,deadline=performance.now()+1000;
        queued++;
        lastWrite=Promise.resolve(lastWrite).then(async()=>{
            if (!sample || closing || epoch!==token || performance.now()>deadline ||
                Date.now()-sample.at>4000) return notice("Schaltauftrag abgelaufen.");
            const reply=await driver.setOutput(slot,channel,value,revision ?? sample.revision);
            if (epoch!==token) return notice("Auftrag während Stopp beendet.");
            return reply.state==="notice" ? reply : publish(reply);
        }).finally(()=>{queued--;});
        return lastWrite;
    }
    async function stop() {
        if (closing || state==="stopping") return notice("Stopp läuft.");
        epoch++;
        publish({state:"stopping",ok:true});
        await running;
        await lastWrite;
        const reply=await driver.stop();
        return publish(reply);
    }
    async function close() {
        closing=true;
        epoch++;
        const wasActive=Boolean(sample);
        sample=undefined;
        events.removeAllListeners();
        await running;
        await lastWrite;
        const reply=await driver.close();
        if (wasActive && reply.ok && reply.state==="stopped") guard?.clear();
        return reply;
    }
    return {events,start,stop,close,setOutput:write,
        current:()=>sample, status:()=>state,detect:()=>driver.detect()};
}

module.exports={address,point,confirmation,restartGuard,createRack};
