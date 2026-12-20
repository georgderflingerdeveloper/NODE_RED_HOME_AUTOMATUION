"use strict";

const {decodeStation} = require("./xn300-station.cjs");
const {readPlan} = require("./xn300-protocol.cjs");

// Dashboard und Anwendungs-Node teilen die Buchse auch dann, wenn
// unterschiedliche Gruppenbezeichnungen vergeben wurden.
const ports = new Set();

function reservePort(host,location) {
    const key = JSON.stringify([host,location]);
    if (ports.has(key)) throw Error("USB-Anschluss belegt.");
    ports.add(key);
    return ()=>ports.delete(key);
}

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

async function queryStation(run,host,location,full,signal,identity=location) {
    const release = reservePort(host,location);
    try {
        const report = await run("station",identity,signal,host,{plan:readPlan(full)});
        if (report.error) return {error:String(report.error).slice(0,240)};
        const source = inspectScan(report);
        if (report.state!=="read" || source.state!=="ready" || source.location!==location) {
            return {error:"USB-Station nicht eindeutig zugeordnet."};
        }
        try {
            return {report,source,station:decodeStation(report.blocks,full)};
        } catch {
            return {error:"Ungültige USB-Daten oder geänderte Bestückung. Bitte erneut erkennen."};
        }
    } finally { release(); }
}

module.exports = {inspectScan,queryStation,reservePort};
