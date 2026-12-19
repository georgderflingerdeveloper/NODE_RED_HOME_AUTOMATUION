"use strict";

const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { createManual } = require("./xn300-manual.cjs");
const { loadHosts,createTransport,startManual } = require("./xn300-transport.cjs");
const { createBench,loadBench } = require("./xn300-relay.cjs");
const { createSimulation } = require("./xn300-force.cjs");
const { decodeStation } = require("./xn300-station.cjs");
const { identify,readPlan } = require("./xn300-protocol.cjs");
const { createArchive,differences,validateLabel } = require("./xn300-config.cjs");

const { createGroups } = require("./io-tester-groups.cjs");

const validity = 60_000;

function inspectScan(report) {
    if (report.usbId !== "188a:3100" || !Array.isArray(report.devices)) {
        throw new Error("Unbekannte USB-Antwort");
    }
    const devices = report.devices;
    if (!devices.length) return { state: "offline", text: "Kein XN300 erkannt. Versorgung und USB-Datenkabel prüfen." };
    if (devices.length !== 1) return { state: "error", text: "Anschluss nicht eindeutig. Bitte die Zuordnung prüfen." };
    const [device] = devices;
    const port = device.ports[0];
    const info = { location: device.location, driver: device.drivers.join(", ") };
    if (device.ports.length !== 1 || !/^\/dev\/tty(?:ACM|USB)\d+$/.test(port.path)) {
        return { ...info, state: "error", text: "USB erkannt, aber kein eindeutiger serieller Anschluss vorhanden." };
    }
    if (!port.accessible) return { ...info, state: "error", text: "Zugriffsrechte für den Anschluss fehlen." };
    if (!/^\d+-[\d.]+$/.test(device.location) || !/^\d+$/.test(device.number)) {
        throw new Error("USB-Zuordnung unvollständig");
    }
    return { ...info, state: "ready", port: port.path, text: "Gateway erkannt. Der einmalige Verbindungstest ist verfügbar." };
}

const replies = new Map([
    ["timeout", "Das Gateway hat nicht innerhalb der Wartezeit geantwortet."],
    ["echo", "Nur die gesendete Anfrage kam zurück."],
    ["limit", "Aufzeichnung begrenzt. Die Antwort kann unvollständig sein."],
    ["unverified", "Bytes empfangen. Die Bedeutung der Antwort ist noch ungeprüft."]
]);

function createTester(run = createTransport(), now = Date.now, store = createGroups(),
                      hosts = loadHosts(), archive = createArchive(), benchConfig = null, onFault) {
    const hostList = Array.from(hosts, ([id,{name}])=>({id,name}));
    const simulation = createSimulation(now);
    const grants = new Map();
    const readings = new Map();
    const busy = new Set();
    const bench = createBench(benchConfig,now,store);
    const manual = createManual(benchConfig,bench,busy,host=>startManual(hosts,host),onFault);
    const error = text => ({ state:"error",text });

    // Die Suche ist passiv. Die Auswahl im Dashboard darf nur bereits
    // erkannte Buchsen anbieten, niemals frei eingegebene Gerätenamen.
    const detected = new Map();

    function configure(payload) {
        const {action,groupId,location,host="home"} = payload;
        if (busy.size) return error("Bitte laufende Tests abwarten.");
        const existing = store.read().groups.find(g=>g.id === groupId);
        const unchanged = location === existing?.location && host === (existing?.host || "home");
        if (action !== "remove" && !hosts.has(host)) return error("Unbekannter USB-Rechner.");
        if (action !== "remove" && location && !unchanged && !detected.get(host)?.has(location)) {
            return error("Anschluss nicht gefunden. Bitte erneut suchen.");
        }
        try {
            const selected = store.change(payload);
            grants.clear();
            readings.clear();
            simulation.clear();
            bench.clear();
            return {state:"saved",selected};
        } catch (err) {
            return error(err.message);
        }
    }

    function archiveView(id,index=0) {
        const records = archive.read(id);
        if (!Number.isInteger(index) || index<0 || index>=records.length) return error("Keine Sicherung gefunden.");
        return {state:"archive",text:"Gespeicherte Konfiguration · keine aktuellen Messwerte",
            record:records[index],index,dates:records.map(r=>r.savedAt),
            labels:records.map(r=>r.label || "")};
    }

    function saveNamed(group,socket,payload) {
        const {id} = group;
        const label = validateLabel(payload.label);
        if (Number.isSafeInteger(payload.savedAt)) {
            const index = archive.nameQuick(id,payload.savedAt,label);
            return {...archiveView(id,index),text:"„"+label+"“ gespeichert."};
        }
        const reading = readings.get(id);
        if (!reading || reading.token!==payload.reading || reading.socket!==socket) {
            return error("Der gelesene Stand hat sich geändert. Bitte erneut erkennen.");
        }
        archive.save(group,reading.config,now(),{label,readAt:reading.readAt});
        readings.delete(id);
        return {...archiveView(id),text:"„"+label+"“ gespeichert."};
    }

    // Verglichen wird genau der ausgewählte Archivstand mit zwei neu
    // gelesenen Listen. Ein lokaler Name ändert den Gerätespeicher nie.
    function compareGateway(record,rack) {
        const {gateway,modules} = record.config;
        if (rack.gateway.serial!==gateway.serial) return error("Andere Gateway-Nummer. Anschluss prüfen.");
        const same = modules.length>0 && modules.length===rack.io.length &&
            modules.every((m,i)=>m.id===rack.io[i].id && m.serial && m.serial===rack.io[i].serial);
        const label = record.label || record.name;
        const text = !same ? "Istaufbau passt nicht zur Sicherung „"+label+"“. Seriennummern und Plätze prüfen."
            : rack.mismatch.length ? "Sollaufbau im Gateway stimmt noch nicht mit „"+label+"“ überein."
            : "Sicherung „"+label+"“, Istaufbau und Solltypen im Gateway stimmen überein.";
        return {ok:same && !rack.mismatch.length,text};
    }

    async function readStation(group,action,signal,socket,payload) {
        const {id,location,host="home"} = group;
        if (!location) return error("Bitte zuerst eine USB-Buchse zuordnen.");
        const full = action==="detect" || action==="snapshot";
        let reference;
        if (action==="verifyGateway") {
            if (Number.isSafeInteger(payload.savedAt)) {
                reference = archive.read(id).find(r=>r.savedAt===payload.savedAt);
            }
            if (!reference || reference.host!==host || reference.location!==location) {
                return error("Sicherung und USB-Anschluss prüfen. Bitte Archiv neu öffnen.");
            }
        }
        if (full) readings.delete(id);
        const report = await run("station",location,signal,host,{plan:readPlan(full)});
        if (report.error) return error(String(report.error).slice(0,240));
        const source = inspectScan(report);
        if (report.state!=="read" || source.state!=="ready" || source.location!==location) {
            return error("USB-Station nicht eindeutig zugeordnet.");
        }
        let station;
        try {
            station = decodeStation(report.blocks,full);
        } catch {
            return error("Ungültige USB-Daten oder geänderte Bestückung. Bitte erneut erkennen.");
        }
        const {config,...rack} = station;
        try {
            simulation.attach(socket,id,rack,action==="simulate" ? payload : null);
        } catch (err) {
            return error(err.message);
        }
        const result = {...source,rack,state:"station",ioConfirmed:true,
            text:rack.gateway.type+" · Nr. "+rack.gateway.serial+" · "+rack.io.length+" Module"};
        if (reference) {
            const verification = compareGateway(reference,rack);
            if (verification.state==="error") return verification;
            result.verification = verification;
            result.record = reference;
        }
        if (!full) return result;
        try {
            const previous = archive.read(id)[0];
            result.changes = differences(previous?.config,config);
            result.previous = previous?.savedAt;
            if (action==="snapshot") {
                if (signal?.aborted) return error("Abfrage abgebrochen.");
                result.record = archive.save(group,config,now());
            } else {
                result.record = {schema:1,groupId:id,name:group.name,host,location,config};
            }
            result.reading = randomUUID();
            if (!result.record.savedAt) result.record.readAt = now();
            readings.set(id,{socket,token:result.reading,config,readAt:result.record.readAt || result.record.savedAt});
            if (!rack.simulation && config.gateway.firmware==="1.5.305") {
                result.manualToken = bench.offer(group,report,station,
                    action==="snapshot" ? result.record : previous,socket);
            }
        } catch {
            return error("Konfiguration konnte nicht archiviert oder verglichen werden.");
        }
        return result;
    }

    async function check(action, socket, payload, signal) {
        const config = store.read();
        if (action === "list") return {state:"groups"};
        if (payload.revision !== config.revision) return error("Gruppen geändert. Bitte den Anschluss neu prüfen.");
        if (["add","save","remove"].includes(action)) return configure({...payload,action});
        if (!["scan","selftest","probe","status","verifyGateway","detect","snapshot","archive","saveNamed","simulate","release"].includes(action)) return error("Unbekannte Testart.");
        const group = config.groups.find(g=>g.id===payload.groupId);
        if (!group) return error("Gruppe nicht gefunden.");
        const {id, location,host="home"} = group;
        if (action==="release") simulation.release(socket,id);
        if (action==="archive" || action==="saveNamed") {
            try {
                if (action==="archive") return archiveView(id,payload.index);
                if (busy.has(id)) return error("Gruppe belegt.");
                return saveNamed(group,socket,payload);
            } catch (err) {
                return error(err.code ? "Konfiguration konnte nicht gespeichert oder gelesen werden." : err.message);
            }
        }
        const target = action === "scan" ? payload.host ?? host : host;
        if (!hosts.has(target)) return error("Rechner nicht eingerichtet.");
        if (busy.has(id)) return error("In dieser Gruppe läuft bereits ein Test.");
        let identity;
        if (action === "probe") {
            const grant = grants.get(id);
            if (!grant || grant.socket !== socket || grant.expires <= now() ||
                payload.token !== grant.token || payload.confirmed !== true) {
                return error("Bitte das Gateway erneut suchen und den Test bestätigen.");
            }
            identity = grant.identity;
        }
        grants.delete(id);
        busy.add(id);
        try {
            if (["status","verifyGateway","detect","snapshot","simulate","release"].includes(action)) {
                return await readStation(group,action,signal,socket,payload);
            }
            const report = await run(action, identity, signal, target);
            if (report.error) return error(String(report.error).slice(0,240));
            if (action === "selftest") {
                if (report.state !== "simulated" || report.bytesSent !== 9) return error("Selbsttest unvollständig.");
                return {state:"simulated",text:"9 Bytes virtuell gesendet und Testantwort empfangen."};
            }
            if (report.usbId !== "188a:3100" || !Array.isArray(report.devices)) return error("Unerwartete USB-Antwort.");
            if (action === "scan") {
                const locations = new Set(report.devices.map(device=>device.location));
                detected.set(target,locations);
                if (host !== target && !locations.size) return {state:"offline",text:"Kein XN300 am gewählten Rechner erkannt."};
                if ((!location || host !== target) && locations.size) {
                    const free = [...locations].filter(port=>!config.groups.some(g=>(g.host || "home")===target && g.location===port));
                    return free.length
                        ? {state:"choose",text:"Wähle die Buchse für diese Gruppe. Danach erneut USB suchen."}
                        : {state:"offline",text:"Alle erkannten Anschlüsse sind bereits zugeordnet."};
                }
            }
            const devices = report.devices.filter(device=>device.location===location);
            const result = inspectScan({...report,devices});
            if (action === "scan") {
                if (result.state === "ready") {
                    const grant = { socket, token: randomUUID(), expires: now() + validity,
                        identity: [location, devices[0].number, result.port].join(":") };
                    grants.set(id,grant);
                    result.token = grant.token;
                    result.validFor = validity;
                }
                return result;
            }
            if (!replies.has(report.state) || result.state !== "ready") return error("Unerwartetes Testergebnis.");
            if (report.state === "unverified") {
                try {
                    const gateway = identify(report.receivedHex);
                    return {...result,state:"identified",text:gateway.type+" · Gerätetyp "+gateway.typeId+" bestätigt.",
                        receivedHex:report.receivedHex,sentHex:"45 07 00 00 80 00 00 00 5f"};
                } catch { /* Auch abweichende Antworten zur Diagnose anzeigen. */ }
            }
            return { ...result, state:report.state, text:replies.get(report.state),
                receivedHex:report.receivedHex, sentHex:"45 07 00 00 80 00 00 00 5f" };
        } catch {
            return error(hosts.get(target).name + " · USB-Test nicht erreichbar oder Zeitlimit überschritten. Verbindung prüfen.");
        } finally {
            busy.delete(id);
        }
    }

    async function handle(action,socket,payload,signal) {
        const result = await check(action,socket,payload,signal);
        if (result.state==="error") simulation.release(socket,payload.groupId);
        const config = store.read();
        const group = config.groups.find(g=>g.id===(result.selected || payload.groupId)) || config.groups[0];
        const host = action === "scan" && hosts.has(payload.host) ? payload.host : group.host || "home";
        return {...result,...config,host,hosts:hostList,locations:[...(detected.get(host) || [])]};
    }
    handle.manual = manual;
    return handle;
}

module.exports = function register(RED) {
    // Die Route wird einmal registriert. Während eines Deployments gibt es
    // keinen Empfänger und damit auch keine nachträgliche Ausführung.
    let active;
    // Im Journal nur die fachliche Rückmeldung, keine Sitzungsdaten,
    // Browseradressen, Freigaben oder zyklischen Messwerte ablegen.
    function logRelay(mode,body,result) {
        const channel = Number.isInteger(body?.channel) ? " DO"+body.channel : "";
        const status = result.text || (result.state==="active" ? "USB-Sollbyte "+result.mask : "Keine Rückmeldung");
        RED.log?.info("XN300 "+mode+channel+" · "+status);
    }
    RED.httpNode?.post("/home-automation/io-tester/manual",require("express").json({limit:"1kb"}),async (req,res)=>{
        res.set("Cache-Control","no-store");
        const manual = active?.manual;
        if (!manual) return res.status(503).json({ok:false,text:"Handbetrieb nicht verfügbar."});
        try {
            const result = await manual.handle(req);
            const action = req.body?.action;
            if (["start","set","stop"].includes(action) || (action==="read" && !result.ok)) {
                logRelay("Handbetrieb "+action,req.body,result);
            }
            return res.status(result.ok ? 200 : 409).json(result);
        } catch {
            manual.close();
            return res.status(500).json({ok:false,text:"USB-Zustand unbekannt. Vor Ort prüfen."});
        }
    });
    function IoTester(config) {
        RED.nodes.createNode(this, config);
        let check;
        try {
            const groups = createGroups(join(RED.settings.userDir,"io-tester-groups.json"));
            const hosts = loadHosts(RED.settings.userDir);
            const archive = createArchive(join(RED.settings.userDir,"io-tester-config"));
            check = createTester(createTransport(hosts),Date.now,groups,hosts,archive,loadBench(RED.settings.userDir),
                text=>RED.log?.info("XN300 Handbetrieb Abbruch · "+text));
            active = check;
        } catch {
            this.error("IO Tester kann die Gruppen nicht lesen. Zuordnung gesperrt.");
            check = async () => ({state:"error",text:"Gruppendatei nicht lesbar. Tests gesperrt."});
        }
        const controller = new AbortController();
        this.on("close", () => {
            if (active===check) active = undefined;
            check.manual?.close();
            controller.abort();
        });
        this.on("input", async (msg, send, done) => {
            const { socketid, payload } = msg;
            if (msg.topic !== "io-tester/start" || typeof socketid !== "string" || !socketid ||
                typeof payload?.request !== "string" || !/^[a-z0-9-]{1,60}$/.test(payload.request)) return done();
            const result = await check(payload.action, socketid, payload, controller.signal);
            if (payload.action==="simulate" && result.rack?.simulation) {
                const {slot,channel,value} = result.rack.simulation;
                const label = result.rack.io[slot-1].channels[channel].label;
                RED.log?.info("XN300 Simulation Platz "+slot+" · "+label+" = "+value+" · kein USB-Schaltbefehl");
            }
            if (!controller.signal.aborted) {
                send({ socketid, topic: "io-tester/result", payload: {
                    ...result, request: payload.request, checkedAt: Date.now(), ioConfirmed: result.ioConfirmed === true
                } });
            }
            done();
        });
    }
    RED.nodes.registerType("home-automation-io-tester", IoTester);
};
module.exports.createTester = createTester;
