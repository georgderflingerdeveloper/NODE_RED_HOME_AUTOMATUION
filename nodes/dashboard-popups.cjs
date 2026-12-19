"use strict";

const fs = require("node:fs");
const path = require("node:path");
const stores = new Map();

// Raum- und Stallansicht teilen eine persistente Dashboard-Einstellung.
// Separate Messungen, Alarmkontakte und die Störungshistorie bleiben aktiv.
function popupSettings(userDir) {
    if (stores.has(userDir)) return stores.get(userDir);
    const file = userDir && path.join(userDir,"dashboard-popups.json");
    let enabled = true;
    if (file && fs.existsSync(file)) {
        enabled = JSON.parse(fs.readFileSync(file,"utf8")).enabled !== false;
    }
    function set(value) {
        if (typeof value!=="boolean") throw Error("Ungültige Einstellung.");
        if (file && value!==enabled) {
            const temp = file+".tmp";
            fs.writeFileSync(temp,JSON.stringify({enabled:value})+"\n",{mode:0o600});
            fs.renameSync(temp,file);
        }
        enabled = value;
    }
    const settings = {enabled:()=>enabled,set};
    stores.set(userDir,settings);
    return settings;
}

function registerPopups(RED) {
    const settings = popupSettings(RED.settings?.userDir);
    const endpoint = "/home-automation/troubleshoot/popups";
    const respond = res=>res.set("Cache-Control","no-store").json({enabled:settings.enabled()});
    RED.httpNode.get(endpoint,(_req,res)=>respond(res));
    RED.httpNode.post?.(endpoint,require("express").json({limit:"1kb"}),(req,res)=>{
        if (req.get("origin")!==req.protocol+"://"+req.get("host") || !req.is("application/json")) {
            return res.sendStatus(403);
        }
        if (typeof req.body?.enabled!=="boolean") return res.sendStatus(400);
        try {
            settings.set(req.body.enabled);
            return respond(res);
        } catch { return res.sendStatus(500); }
    });
    return settings;
}
module.exports = {popupSettings,registerPopups};
