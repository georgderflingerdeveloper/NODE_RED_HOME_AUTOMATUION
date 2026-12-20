"use strict";

const {createTransport}=require("./xn300-transport.cjs");
const {createDriver}=require("./xn300-driver.cjs");
const {inspectScan}=require("./xn300-core.cjs");

// Es gibt nur lokale, lesende Abfragen. Kein Dateiname, Shell-Befehl oder
// Rechner darf aus einer Anfrage an den Node-RED-Editor übernommen werden.
async function discoverLocal(run=createTransport()) {
    const scan=await run("scan");
    if (scan.usbId!=="188a:3100" || !Array.isArray(scan.devices)) throw Error("USB-Suche fehlgeschlagen.");
    return scan.devices.map(device=>{
        const item=inspectScan({...scan,devices:[device]});
        return {location:device.location,ready:item.state==="ready",text:item.text};
    });
}

async function readLocal(location,run=createTransport()) {
    if (typeof location!=="string" || !/^\d+-\d+(?:\.\d+)*$/.test(location)) throw Error("USB-Buchse auswählen.");
    const driver=createDriver({location,run});
    try {
        const detected=await driver.detect();
        if (!detected.ok) throw Error(detected.text);
        return {profile:detected.profile,modules:detected.modules,mismatch:detected.mismatch};
    } finally { await driver.close(); }
}

function registerEnrollment(RED) {
    if (!RED.httpAdmin || !RED.auth?.needsPermission) return;
    const permit=RED.auth.needsPermission("xn300-rack.write");
    const route="/xn300-usb/local";
    const handler=task=>async(req,res)=>{
        try { res.json(await task(req)); }
        catch (error) { res.status(400).json({message:error.message}); }
    };
    RED.httpAdmin.get(route,permit,handler(()=>discoverLocal()));
    RED.httpAdmin.post(route,permit,handler(req=>readLocal(req.body?.location)));
}

module.exports={discoverLocal,readLocal,registerEnrollment};
