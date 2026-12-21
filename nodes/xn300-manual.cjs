"use strict";

const {randomUUID} = require("node:crypto");
const {createInterface} = require("node:readline");
const {availableOutputs,manualCommands,checkAccess,missingFeedback} = require("./xn300-relay.cjs");
const {createIoSession} = require("./xn300-io.cjs");
const {readPlan} = require("./xn300-protocol.cjs");
const {reservePort} = require("./xn300-core.cjs");

function failureReason(reason) {
    const messages = {
        watchdog:"Fünf Sekunden ohne Bedienverbindung.",
        client:"Verbindung zum Bediengerät unterbrochen.",
        mode:"Testmodus ohne gültige Antwort.",
        set:"Schaltbefehl ohne gültige Antwort.",
        status:"USB-Status ohne gültige Antwort.",
        inactive:"Testmodus unerwartet beendet.",
        error:"Fehlerregister ohne gültige Antwort.",
        station:"Fehlerregister verändert.",
        supply:"24-V-Versorgung der Ausgangsgruppe fehlt.",
        mismatch:"USB-Sollwerte weichen ab."
    };
    if (/^io[1-9]\d?$/.test(reason)) return "USB-Lesung an Platz "+reason.slice(2)+" fehlgeschlagen.";
    return Object.hasOwn(messages,reason) ? messages[reason] : "";
}

// Der Handbetrieb besitzt den Anschluss fortlaufend. Es wird jeweils genau
// ein Befehl bearbeitet. Ein verlorener Befehl wird nie automatisch wiederholt.
function createManual(bench,permission,busy,start,onFault=()=>{}) {
    let current, lastFault;
    const failure = text=>({ok:false,text});
    const uncertain = "Verbindung unklar. Ausgänge und Testmodus vor Ort prüfen.";
    function close() {
        if (!current) return;
        current.closing = true;
        current.child.stdin.end();
    }
    function open(peer,layout) {
        const release = reservePort(bench.host,bench.location);
        let child;
        try {
            child = start(bench.host);
        } catch (error) {
            release();
            throw error;
        }
        const session = {child,peer,layout,token:randomUUID(),seq:0,pending:null};
        lastFault = undefined;
        session.io = createIoSession(command=>send(session,command,command.action ? 4200 : 12500),layout);
        current = session;
        busy.add(bench.groupId);
        permission.clear();
        const lines = createInterface({input:child.stdout});
        // Ein lokaler USB-Fehler kann zwischen zwei Dashboard-Anfragen auftreten.
        // Nur dieser Besitzer darf die letzte Diagnose nach dem Ende noch lesen.
        function remember(reply) {
            const reason = failureReason(reply.reason);
            const end = reply.state==="cleared" ? "Aus und Rücknahme über USB bestätigt."
                : reply.state==="unknown" ? missingFeedback(reply.stage) : uncertain;
            const beforeStop = reply.state==="unknown" && reply.offBeforeStop===true
                ? "Vor Stopp alle USB-Sollwerte Aus." : "";
            const issue = reply.issue==="timeout" ? "Antwortzeit überschritten."
                : reply.issue==="transport" ? "Datenübertragung unterbrochen." : "";
            const checkMode = !reply.reason && reply.stage==="modeRead" && reply.offBeforeStop===true;
            const result = checkMode
                ? {ok:false,state:"checkMode",text:"USB-Sollwerte Aus. Testmodus offen. Beim nächsten Start wird die Station neu geprüft."}
                : failure([reason,issue,beforeStop,end].filter(Boolean).join(" "));
            lastFault = {peer,token:session.token,result};
            const details = Number.isSafeInteger(reply.frames) && Number.isSafeInteger(reply.maxGapMs)
                ? " · "+reply.frames+" Antworten · längste USB-Pause "+reply.maxGapMs+" ms" : "";
            onFault(result.text+details);
            return result;
        }
        function done() {
            if (current!==session) return;
            current = undefined;
            busy.delete(bench.groupId);
            release();
            if (!session.finished) {
                const result = remember({});
                session.pending?.(result);
            }
        }
        child.once("error",done);
        child.once("close",done);
        lines.on("line",line=>{
            let value;
            if (current!==session) return;
            try { value = JSON.parse(line); } catch { close(); return; }
            if (value?.state!=="active") {
                session.finished = true;
                if (!["stopped","blocked"].includes(value?.state)) value = remember(value || {});
                close();
                // Die Schlussmeldung folgt auf das Schließen des seriellen Ports.
                // Die nächste Erkennung muss nicht auf den SSH-Prozess warten.
                done();
            } else if (session.closing) return;
            if (session.pending) session.pending(value);
        });
        return session;
    }

    function send(session,data,timeout) {
        return new Promise(resolve=>{
            const timer = setTimeout(()=>{
                close();
                session.pending?.(failure(uncertain));
            },timeout);
            session.pending = result=>{
                clearTimeout(timer);
                session.pending = null;
                resolve(result);
            };
            session.child.stdin.write(JSON.stringify(data)+"\n");
        });
    }

    function response(session,reply) {
        if (reply.state==="active") return {ok:true,...reply,seq:++session.seq,token:session.token};
        if (reply.state==="stopped") return {ok:true,state:"stopped",text:"Alle Sollwerte Aus. USB-Testmodus beendet."};
        if (reply.state==="blocked") return {...failure("Aufbau, Testmodus oder Ausgangsstellung prüfen."),state:"notice"};
        return reply.ok===false ? reply : failure(uncertain);
    }

    async function handle(req) {
        const access = checkAccess(req,bench,"manual");
        if (access) return access;
        return execute(req.body || {},req.socket.remoteAddress);
    }

    // Interne Aufrufer besitzen ihre eigene Sitzung und dieselbe
    // Prüfstandfreigabe. Die HTTP-Route bleibt ausschließlich bei handle.
    async function execute(body,peer) {
        const {action,token,channel,value,seq} = body;
        let session = current;
        let reply;
        if (action==="start") {
            if (session || busy.has(bench.groupId)) return failure("USB-Anschluss belegt.");
            const ticket = permission.claim(body);
            if (!ticket) return failure("Freigabe fehlt oder ist abgelaufen. Erneut erkennen.");
            const commands = manualCommands();
            try { session = open(peer,ticket.layout); }
            catch { return failure("USB-Anschluss belegt oder nicht erreichbar."); }
            reply = await session.io.start({identity:ticket.identity,actual:ticket.actual,project:ticket.project,
                commands,layout:ticket.layout,plan:readPlan(false)});
        } else {
            if (lastFault && lastFault.peer===peer && lastFault.token===token) return lastFault.result;
            if (!session || session.closing || session.peer!==peer || session.token!==token) return failure(uncertain);
            // Ein verlorener HTTP-Lesebeleg darf kurz nochmals abgeholt werden.
            // Dieselbe Sequenz löst dabei weder USB-Verkehr noch eine Fristverlängerung aus.
            const read = session.lastRead;
            let refreshRead = false;
            if (action==="read") {
                if (read && seq===read.seq) {
                    if (session.pending || performance.now()-read.at<2000) return read.response;
                    // Eine alte Antwort nicht als frischen Messwert ausgeben.
                    // Nur die unmittelbar letzte, reine Lesung einmal auffrischen.
                    refreshRead = seq+1===session.seq;
                }
                if (!refreshRead && (seq!==session.seq || session.pending)) {
                    return {...failure("Veraltete Rücklesung verworfen."),state:"notice"};
                }
            }
            if (action==="stop" && session.pending) {
                close();
                return failure("Rücknahme angefordert. Zustand am Gerät prüfen.");
            }
            const slot=session.layout ? body.slot : (body.slot ?? 3);
            const count=session.layout ? availableOutputs(session.layout).find(m=>m.slot===slot)?.count : slot===3 ? 4 : 0;
            if (session.pending || (!refreshRead && seq!==session.seq) || !["set","read","stop"].includes(action) ||
                (action==="set" && (!Number.isInteger(channel) || channel<1 || !count || channel>count || typeof value!=="boolean"))) {
                close();
                return failure("Ungültige Folge. Rücknahme angefordert. Zustand am Gerät prüfen.");
            }
            if (action==="read") {
                const pending = session.io.read().then(value=>response(session,value));
                session.lastRead = {seq:session.seq,at:performance.now(),response:pending};
                return pending;
            }
            session.lastRead = null;
            reply = action==="set" ? await session.io.setOutput(channel,value,slot) : await session.io.stop();
        }
        return response(session,reply);
    }
    return {handle,execute,close};
}

module.exports = {createManual};
