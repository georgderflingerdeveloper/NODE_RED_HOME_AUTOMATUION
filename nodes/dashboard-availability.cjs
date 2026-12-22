'use strict';

const {homedir} = require('node:os');
const {readFile} = require('node:fs/promises');
const {join} = require('node:path');

const watchPath = join(homedir(),'Protokolle','PIEAST','Status.json');
const watchCodes = new Set(['ok','boot','retry','reboot','missing','manual','duplicate','unknown']);
function lightStatus(sample, now=Date.now()) {
    const age = now - Date.parse(sample?.received);
    const lastOk = Number.isFinite(Date.parse(sample?.lastOk)) ? sample.lastOk : null;
    if (!(age>=0 && age<90000)) {
        return {code:'offline',lastOk,message:'Seit 90 Sekunden fehlt die Rückmeldung am Home-PC. Verbindung prüfen und bei Bedarf PIEAST manuell neu starten.'};
    }
    if (!watchCodes.has(sample.code) || typeof sample.message!=='string' || !sample.message.trim()) {
        return {code:'unknown',lastOk,message:'Der Home-PC kann den Zustand der Lichtsteuerung nicht lesen.'};
    }
    return {code:sample.code,lastOk,message:sample.message.slice(0,240)};
}

// Raumdiagnose und alle geöffneten Dashboards teilen die lokale Meldung.
// Die Abfrage auf dem Pi übernimmt der bestehende Protokolldienst.
let watchJob, nextWatchRead = 0;
function readLightWatch() {
    if (!watchJob || Date.now() >= nextWatchRead) {
        nextWatchRead = Date.now()+3000;
        watchJob = readFile(watchPath,'utf8').then(text=>lightStatus(JSON.parse(text))).catch(error=>{
            if (error.code==='ENOENT') return null;
            return {code:'unknown',message:'PIEAST-Status am Home-PC nicht lesbar.'};
        });
    }
    return watchJob;
}

function register(RED) {
    RED.httpNode.get('/home-automation/dashboard-availability',async (_req,res)=>{
        const result = {};
        if (!RED.settings.dashboardLocalOnly) result.pieastWatch = await readLightWatch();
        res.set('Cache-Control','no-store').json(result);
    });
}
module.exports={register,lightStatus,readLightWatch};
