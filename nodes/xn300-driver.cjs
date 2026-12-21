"use strict";

const {randomUUID} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {release} = require("./xn300-release.cjs");
const {configurationId,fromStation,fromSession} = require("./xn300-sample.cjs");
const {inspectScan,queryStation} = require("./xn300-core.cjs");
const {createTransport,startManual} = require("./xn300-transport.cjs");
const {createManual} = require("./xn300-manual.cjs");
const {createBench} = require("./xn300-relay.cjs");

function profileFor(location,config) {
    return {location,serial:config.gateway.serial,firmware:config.gateway.firmware,
        modules:config.modules.map(({id,serial})=>({id,serial})),
        configurationId:configurationId(config),apiVersion:release.apiVersion};
}

// Eine Instanz besitzt eine Buchse. Der Aufrufer bekommt keine USB-Telegramme,
// SSH-Ziele oder Sitzungstickets zur freien Verwendung.
function createDriver(options={}) {
    const {host="home",hosts=new Map([["home",{name:"Lokal"}]]),
        run=createTransport(hosts),start=id=>startManual(hosts,id),
        onSample=()=>{},onFault=()=>{},intervalMs=200} = options;
    const profile = options.profile && structuredClone(options.profile);
    const location = options.location || profile?.location;
    if (!hosts.has(host) || (location && !/^\d+-[\d.]+$/.test(location))) throw Error("USB-Quelle prüfen.");
    if (!Number.isInteger(intervalMs) || intervalMs<100 || intervalMs>1500) throw Error("Leseintervall 100 bis 1500 ms wählen.");
    const group = {id:"usb",host,location};
    const owner = randomUUID();
    const bench = profile && {host,location,groupId:group.id,serial:profile.serial,
        modules:profile.modules.map(m=>m.serial)};
    const permits = createBench(bench,Date.now,{read:()=>({revision:0})});
    const controller = new AbortController();
    const manual = createManual(bench,permits,new Set(),start,interrupted);
    let timer, pending, ticket, session, revision, configId, lastFault;
    let sequence=0, closing=false, closed=false;

    function result(state,fields={}) {
        return {...release,mode:"usb-manual",state,sequence,revision,configurationId:configId,...fields};
    }
    const notice = text=>result("notice",{ok:false,text});
    function invalidate() {
        clearTimeout(timer);
        ticket = session = revision = undefined;
        permits.clear();
    }
    function interrupted(text) {
        invalidate();
        lastFault = result("fault",{ok:false,text,at:Date.now()});
        if (!pending && !closed) onFault({...lastFault});
        return lastFault;
    }

    async function detect() {
        if (session) return notice("Handbetrieb aktiv. Zum Erkennen zuerst beenden.");
        invalidate();
        configId = lastFault = undefined;
        const scan = await run("scan",undefined,controller.signal,host);
        if (scan.usbId!=="188a:3100" || !Array.isArray(scan.devices)) return interrupted("USB-Suche fehlgeschlagen.");
        const devices = scan.devices.filter(d=>!location || d.location===location);
        if (!devices.length) return result("offline",{ok:false,text:"Kein XN300 erkannt."});
        if (devices.length>1) return notice("Mehrere Gateways vorhanden. USB-Buchse auswählen.");
        const source = inspectScan({...scan,devices});
        if (source.state!=="ready") return notice(source.text);
        const identity = [source.location,devices[0].number,source.port].join(":");
        // Auch die erste Vollabfrage an die gerade ermittelte Gerätenummer binden.
        const reading = await queryStation(run,host,source.location,true,controller.signal,identity);
        if (reading.error) return interrupted(reading.error);
        const {report,station} = reading;
        if (report.devices[0].number!==devices[0].number || reading.source.port!==source.port) {
            return interrupted("USB-Gerät während der Erkennung gewechselt.");
        }
        const {config,io,mismatch,error} = station;
        const detected = profileFor(source.location,config);
        configId = detected.configurationId;
        if (error!==0) return interrupted("Gateway meldet I/O-Fehler "+error+".");
        revision = randomUUID();
        if (profile && isDeepStrictEqual(profile,detected)) {
            const reference = {host,location,config:{gateway:profile,modules:profile.modules}};
            ticket = permits.offer(group,report,station,reference,owner);
        }
        sequence++;
        return result("detected",{ok:true,at:Date.now(),canStart:Boolean(ticket),
            profile:detected,mismatch,modules:io.map(({slot,id,type,serial,kind,channels,supply})=>
                ({slot,id,type,serial,kind,count:channels.length,...(supply ? {supply} : {})})),
            config,io:fromStation(station)});
    }

    // Die Leseuhr gehört zur aktiven Anwendung. Jeder Takt liest echte Daten.
    // Es gibt weder einen Abschalttimer seit dem letzten Tastendruck noch ein
    // erneutes Einschalten nach einem Neustart oder einer unterbrochenen Sitzung.
    function schedule() {
        clearTimeout(timer);
        if (!session || closing || closed) return;
        timer = setTimeout(async()=>{
            const sample = await dispatch({action:"read"});
            if (sample.ok && session && !closing) onSample(sample);
            else if (sample.state==="fault" && !closed) onFault(sample);
        },intervalMs);
    }

    async function exchange(command) {
        const {action,slot,channel,value} = command;
        if (action==="start") {
            if (session) return notice("Handbetrieb bereits aktiv.");
            if (!ticket || !revision || command.revision!==revision) return notice("Aufbau prüfen und neu erkennen.");
        } else if (!session) {
            return lastFault ? {...lastFault} : notice("Keine aktive Sitzung.");
        }
        if (action==="set") {
            const id = Number.isInteger(slot) && profile?.modules[slot-1]?.id;
            const count = id===8018 ? 4 : id===8005 ? 16 : 0;
            if (!Number.isInteger(channel) || channel<1 || channel>count || typeof value!=="boolean") {
                return notice("Digitalausgang, Steckplatz und Kanal prüfen.");
            }
            if (command.revision!==undefined && command.revision!==revision) return notice("Veralteter Schaltstand.");
        }
        const body = action==="start"
            ? {action,token:ticket,benchConfirmation:command.benchConfirmation}
            : {action,...session,slot,channel,value};
        ticket = undefined;
        const reply = await manual.execute(body,owner);
        if (!reply.ok) {
            if (action==="set" && reply.state==="notice") return notice(reply.text);
            invalidate();
            if (reply.state==="checkMode") {
                lastFault = undefined;
                return result("checkMode",{ok:false,text:reply.text,offBeforeStop:true});
            }
            if (lastFault) return {...lastFault};
            return action==="start" && !reply.text.includes("unklar") ? notice(reply.text) : interrupted(reply.text);
        }
        if (reply.state==="stopped") {
            invalidate();
            return result("stopped",{ok:true,at:Date.now(),text:reply.text});
        }
        session = {token:reply.token,seq:reply.seq};
        // Messungen haben einen eigenen Zähler. Ein unveränderter Poll macht
        // keinen bereits vorbereiteten Schaltauftrag ungültig.
        if (action!=="read") revision = randomUUID();
        sequence++;
        return result("active",{ok:true,at:Date.now(),io:fromSession(reply.io)});
    }

    async function dispatch(command) {
        clearTimeout(timer);
        const work = command.action==="detect" ? detect() : exchange(command);
        pending = work;
        try {
            return await work;
        } catch {
            manual.close();
            return interrupted("USB-Kommunikation unterbrochen oder I/O-Daten ungültig.");
        } finally {
            pending = undefined;
            schedule();
        }
    }

    async function execute(command) {
        const action = command?.action;
        if (action==="info") return result("info",{ok:true,active:Boolean(session),intervalMs});
        if (!["detect","read","start","set","stop"].includes(action)) return notice("Unbekannter Auftrag.");
        if (closed || closing) return notice("Treiber wird beendet.");
        if (command.apiVersion!==undefined && command.apiVersion!==release.apiVersion) return notice("API-Version abweichend.");
        if (command.buildId!==undefined && command.buildId!==release.buildId) return notice("Treiberstand abweichend.");
        const copy = {...command};
        if (action==="stop") {
            closing = true;
            clearTimeout(timer);
            try {
                await pending?.catch(()=>{});
                return await dispatch(copy);
            } finally { closing = false; }
        }
        // Ein Schaltauftrag darf die laufende Rücklesung abwarten, aber
        // niemals nach einem Stopp oder einem Sitzungswechsel nachlaufen.
        if (pending) {
            const token = session?.token;
            if (!token || action!=="set") return notice("Abfrage läuft.");
            await pending.catch(()=>{});
            if (closing || closed || pending || token!==session?.token) return notice("Auftrag nicht übernommen.");
        }
        return dispatch(copy);
    }

    async function close() {
        closed = true;
        clearTimeout(timer);
        controller.abort();
        await pending?.catch(()=>{});
        if (session) return dispatch({action:"stop"});
        manual.close();
        invalidate();
        return lastFault ? {...lastFault} : result("closed",{ok:true});
    }

    return {execute,close,detect:()=>execute({action:"detect"}),read:()=>execute({action:"read"}),
        start:settings=>execute({...settings,action:"start"}),
        setOutput:(slot,channel,value,revision)=>execute({action:"set",slot,channel,value,revision}),
        stop:()=>execute({action:"stop"})};
}

const createRack = (options={})=>require("./xn300-rack.cjs").createRack(createDriver,options);
module.exports = {createDriver,createRack,profileFor,release};
