"use strict";

const {randomUUID} = require("node:crypto");
const {readFileSync,existsSync} = require("node:fs");
const {join} = require("node:path");
const {hostname} = require("node:os");
const {requestFrame} = require("./xn300-protocol.cjs");

// Für genau diesen Prüfaufbau hat XN300-Assist 2.20 die folgenden
// Telegramme am virtuellen COM-Port erzeugt. Ein Byte setzt alle vier
// Relais zusammen. Deshalb ausschließlich aus bestätigter Nullstellung.
const layout = [8020,8020,8018,8008,8020,8020];
function relayFrame(value) {
    if (!Number.isInteger(value) || value<0 || value>15) throw Error("Ungültiges Relaisbyte.");
    return requestFrame([32,0,0x34,0,0,10,0,0x20,0,3,0,1,0,255,value]).toString("hex");
}
function manualCommands() {
    const mode = enabled=>requestFrame([32,0,0x34,0,0,5,0,0x21,0,enabled ? 255 : 0]).toString("hex");
    return {start:mode(true),stop:mode(false),masks:Array.from({length:16},(_,i)=>relayFrame(i))};
}

function loadBench(dir) {
    const file = join(dir,"io-tester-bench.json");
    if (!existsSync(file)) return null;
    const bench = JSON.parse(readFileSync(file,"utf8"));
    if (!Array.isArray(bench.peers) || !Array.isArray(bench.modules) || bench.modules.length!==6 ||
        !bench.serial || !bench.host || !bench.location || !bench.groupId) {
        throw Error("Prüfstand nicht vollständig eingerichtet.");
    }
    if (bench.dashboardHosts!==undefined && (!Array.isArray(bench.dashboardHosts) ||
        !bench.dashboardHosts.every(name=>typeof name==="string" && /^[a-z0-9][a-z0-9.-]*$/i.test(name)))) {
        throw Error("Ungültiger Dashboard-Name im Prüfstand.");
    }
    return bench;
}

const serverName = hostname().toLowerCase();
const ip = text=>text?.replace(/^::ffff:/,"");

function accessError(req,bench,action) {
    if (!bench) return "Kein USB-Prüfstand eingerichtet.";
    const {remoteAddress,localAddress,localPort} = req.socket;
    const remote = ip(remoteAddress);
    const local = ip(localAddress);
    const headers = req.headers;
    if (headers.forwarded!==undefined || headers["x-forwarded-for"]!==undefined) {
        return "Bitte das Dashboard direkt öffnen, ohne Weiterleitung.";
    }
    if (!bench.peers.includes(remote)) return "Bediengerät nicht freigegeben. Am iPhone den Tailscale-Link verwenden.";
    if (headers["x-xn300-test"]!==action || !req.is("application/json")) {
        return "Unvollständige Anfrage. Bitte den IO Tester neu laden.";
    }

    // Der Browser sendet im Heimnetz häufig den mDNS-Namen statt der IP.
    // Nur den eigenen Namen und explizit hinterlegte Aliase akzeptieren.
    const host = headers.host?.toLowerCase();
    const port = ":"+localPort;
    const address = local.includes(":") ? "["+local+"]" : local;
    const loopback = local==="127.0.0.1" || local==="::1";
    const known = host===address+port || host===serverName+port || host===serverName+".local"+port ||
        (loopback && host==="localhost"+port) ||
        bench.dashboardHosts?.some(name=>host===name.toLowerCase()+port);
    if (!known) return "Dashboard-Name unbekannt. Bitte die direkte Adresse des Home-PCs verwenden.";
    const scheme = req.socket.encrypted ? "https://" : "http://";
    if (headers.origin?.toLowerCase()!==scheme+host) return "Herkunft der Anfrage stimmt nicht mit dem Dashboard überein.";
    return null;
}

// Die Verbindungsprobe endet vor der Ticketprüfung und jedem USB-Zugriff.
function checkAccess(req,bench,action) {
    const text=accessError(req,bench,action);
    if (text) return {ok:false,state:"denied",text};
    if (req.body?.action==="access") return {ok:true,state:"authorized",text:"Bediengerät freigegeben. Keine USB-Abfrage."};
    return null;
}

function missingFeedback(stage) {
    const phases = {
        off:"Aus-Befehl", offRead:"Rücklesung Aus", stop:"Stopp-Befehl",
        modeRead:"Ende des Testmodus", finalRead:"Aus nach dem Stopp", device:"USB-Zuordnung"
    };
    const cause = Object.hasOwn(phases,stage) ? phases[stage]+" nicht bestätigt." : "USB-Zustand unklar.";
    return cause+" Keine Wiederholung. Ausgänge und Testmodus vor Ort prüfen.";
}

function createBench(bench,now,groups) {
    const tickets = new Map();
    function offer(group,report,rack,record,socket) {
        const {id,host,location} = group;
        if (!bench || bench.groupId!==id || bench.host!==host || bench.location!==location ||
            bench.serial!==rack.gateway.serial || rack.error!==0 || rack.io.length!==layout.length ||
            !record || record.host!==host || record.location!==location ||
            record.config.gateway.serial!==bench.serial || record.config.modules.length!==layout.length ||
            record.config.gateway.firmware!=="1.5.305" || rack.io[2].raw!=="00" ||
            rack.status.length!==46 || (Buffer.from(rack.status,"hex")[18]&4)) return;
        for (const [i,m] of rack.io.entries()) {
            const saved = record.config.modules[i];
            if (m.id!==layout[i] || !m.serial || m.serial!==bench.modules[i] ||
                m.id!==saved.id || m.serial!==saved.serial) return;
        }
        const timestamp = now();
        for (const [key,t] of tickets) {
            if (t.expires<=timestamp || t.socket===socket) tickets.delete(key);
        }
        if (tickets.size>=32) return;
        const token = randomUUID();
        const identity = [location,report.devices[0].number,report.devices[0].ports[0].path].join(":");
        tickets.set(token,{socket,identity,revision:groups.read().revision,expires:timestamp+60000,
            actual:rack.config.raw.actual,project:rack.config.raw.project});
        return token;
    }

    function claim(body) {
        const {token,supervised,unloaded,isolated,reviewed} = body;
        const ticket = tickets.get(token);
        tickets.delete(token);
        // Ältere Ansichten senden die vier Bedingungen einzeln. Die neue
        // Starttaste bestätigt den angezeigten Prüfaufbau in einem Schritt.
        const flags = [supervised,unloaded,isolated,reviewed];
        const accepted = flags.every(flag=>flag===true) ||
            (flags.every(flag=>flag===undefined) && body.benchConfirmation==="supervised-unloaded-isolated-reviewed");
        if (!ticket || ticket.expires<=now() || ticket.revision!==groups.read().revision || !accepted) return;
        return ticket;
    }

    return {offer,claim,clear:()=>tickets.clear()};
}

module.exports = {createBench,loadBench,manualCommands,relayFrame,checkAccess,missingFeedback};
