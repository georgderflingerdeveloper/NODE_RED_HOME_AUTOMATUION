'use strict';
const path = require('node:path');

const rooms = {
    east: ['Wohnzimmer Ost · PIEAST', 'pieast'],
    west: ['Wohnzimmer West · PIWEST', 'wohnzimmer-melder'],
    ante: ['Vorhaus, Galerie, Bad und WC · PIANTE', 'piante-licht'],
    entry: ['Vorraum · PIENTRY', 'pientry'],
    kid: ['Georgszimmer · PICENTER2', 'georgszimmer'],
    kitchen: ['Küche', 'raumstatus'],
    sissi: ['Sissis Zimmer', 'sissi']
};

function roomSignal(checks, now) {
    const rows = ['host', 'application', 'io'].map(key => checks[key]);
    const failed = rows.find(row => row?.until > now && ['down','error'].includes(row.state));
    if (failed) return failed.detail;
    // Unbekannte oder abgelaufene Proben dürfen einen früheren Ausfall nicht quittieren.
    return rows.every(row => row?.until > now && row.state === 'up') ? false : null;
}

function register(RED, readRoom) {
    const popups = require('./dashboard-popups.cjs').registerPopups(RED);
    let roomJob, nextRead = 0;
    function readRooms() {
        if (!roomJob || Date.now() >= nextRead) {
            nextRead = Infinity;
            roomJob = Promise.all(Object.entries(rooms).map(async ([room, [name, article]]) => {
                let issue = null;
                try { issue = roomSignal(await readRoom(room), Date.now()); } catch { /* Quelle unbekannt. */ }
                return {key: room, name, article, issue};
            })).finally(() => { nextRead = Date.now() + 45000; });
        }
        return roomJob;
    }
    RED.httpNode.get('/home-automation/troubleshoot.mjs', (_req, res) =>
        res.set('Cache-Control','no-cache').sendFile(path.join(__dirname,'troubleshoot.mjs')));
    RED.httpNode.get('/home-automation/dashboard-sounds.mjs', (_req,res) =>
        res.set('Cache-Control','no-cache').sendFile(path.join(__dirname,'dashboard-sounds.mjs')));
    for (const tone of ['bright','rising','falling','triad','bell','wood','evening']) {
        RED.httpNode.get('/home-automation/dashboard-tones/'+tone+'.wav', (_req,res) =>
            res.sendFile(path.join(__dirname,'dashboard-tones',tone+'.wav')));
    }
    RED.httpNode.get('/home-automation/troubleshoot/signals', async (_req, res) => {
        res.set('Cache-Control','no-store');
        if (!popups.enabled()) {
            // Entfernt auch bestehende Warnfenster in älteren offenen Tabs.
            const keys = [...Object.keys(rooms),'solar','homematic','wallbox'];
            return res.json(keys.map(key=>({key,issue:null})));
        }
        const signals = [...await readRooms()];
        const relay = RED.nodes.getNode('sissi_ewelink_control')?.context().get('room');
        const sissi = signals.find(signal => signal.key === 'sissi');
        if (relay?.message?.includes('Kontofreigabe')) sissi.issue = 'Die eWeLink-Kontofreigabe fehlt.';
        const context = RED.nodes.getNode('hmip_device_snapshot')?.context();
        const hm = context?.get('snapshot');
        const solar = context?.global.get('SolarEdgeData');
        const fresh = solar && Math.abs(Date.now() - Date.parse(solar.UpdatedAt)) < 30000;
        let solarIssue = null;
        if (fresh && solar.State === 'ONLINE') solarIssue = false;
        if (fresh && solar.State === 'OFFLINE' && solar.OfflineReason !== 'Modbus-Verbindung wird aufgebaut')
            solarIssue = solar.OfflineReason || 'SolarEdge meldet eine Unterbrechung.';
        signals.push({key:'solar', name:'SolarEdge', article:'solar', issue:solarIssue});

        let cloudIssue = null;
        if (hm?.errorCode === 'rate_limited') cloudIssue = 'Die Homematic-Cloud drosselt die Abfragen.';
        else if (hm?.errorCode === 'cloud_error') cloudIssue = 'Die letzte Cloud-Abfrage ist fehlgeschlagen.';
        else if (hm?.cloudConnected === false) cloudIssue = 'Die Cloud meldet den Access Point offline.';
        else if (hm?.cloudConnected === true) cloudIssue = false;
        signals.push({key:'homematic', name:'Homematic IP',
            article:hm?.errorCode === 'rate_limited' ? 'hmip-limit' : 'hap-offline', issue:cloudIssue});
        const box = RED.nodes.getNode('wallbox_client');
        const transport = box?.actualServiceState?.value;
        let boxIssue = null;
        if (['broken','closed','failed','reconnecting'].includes(transport)) boxIssue = 'Modbus-Verbindung unterbrochen.';
        else if (box?.messageAllowedStates?.includes(transport) || transport === 'opened') boxIssue = false;
        const sample = RED.nodes.getNode('datenbank_history_store')?.latestWallboxStatus?.();
        if (sample && !boxIssue) {
            if (Date.now() - Date.parse(sample.observed_at) >= 90000) boxIssue = 'Seit über 90 Sekunden fehlen neue Ladestationswerte.';
            else if (sample.state === 7 || sample.error_code) boxIssue = 'Gerätestörung, PCE-Fehlercode '+sample.error_code+'.';
            else boxIssue = false;
        }
        signals.push({key:'wallbox', name:'PCE-Wallbox', article:'wallbox', issue:boxIssue});
        res.json(signals);
    });
}
module.exports = {register,roomSignal};
