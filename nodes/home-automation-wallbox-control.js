'use strict';

const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {parseSample} = require('./wallbox.cjs');
const {LoadControl, importWatts, limitW, targetW} = require('./wallbox-control.cjs');

module.exports = RED => {
    const route = '/home-automation/wallbox/control';
    let active;
    RED.httpNode.get(route, (_req,res) => active ? res.set('Cache-Control','no-store').json(active.view()) : res.sendStatus(503));
    RED.httpNode.post(route, require('express').json({limit:'2kb'}), (req,res) => {
        if (!active) return res.sendStatus(503);
        const origin = req.headers.origin;
        if (!req.is('application/json') || (origin && !['http://','https://'].some(s => s + req.get('host') === origin)))
            return res.sendStatus(403);
        if (!['stop','start','overrule'].includes(req.body?.action) || req.body.confirmed !== true ||
            !Number.isSafeInteger(req.body.revision)) return res.status(400).json({error:'Bestätigter Befehl erforderlich.'});
        try { res.json(active.command(req.body)); }
        catch (e) { res.status(409).json({error:e.message}); }
    });

    function WallboxControl(config) {
        RED.nodes.createNode(this,config);
        const node = this;
        const client = RED.nodes.getNode(config.server);
        const startedAt=Date.now();
        const db = new DatabaseSync(path.resolve(RED.settings.userDir,config.databasePath));
        db.exec(`PRAGMA busy_timeout=2000;
            CREATE TABLE IF NOT EXISTS wallbox_control_state(
                id INTEGER PRIMARY KEY CHECK(id=1), stopped INTEGER NOT NULL, cap INTEGER, revision INTEGER NOT NULL);
            INSERT OR IGNORE INTO wallbox_control_state VALUES(1,0,NULL,0);
            CREATE TABLE IF NOT EXISTS wallbox_control_event(
                id INTEGER PRIMARY KEY, at INTEGER NOT NULL, message TEXT NOT NULL, grid_w REAL, target_a INTEGER);`);
        const saved = db.prepare('SELECT * FROM wallbox_control_state WHERE id=1').get();
        const control = new LoadControl({...saved,stopped:Boolean(saved.stopped)});
        const persist = db.prepare('UPDATE wallbox_control_state SET stopped=?,cap=?,revision=? WHERE id=1');
        const insert = db.prepare('INSERT INTO wallbox_control_event(at,message,grid_w,target_a) VALUES(?,?,?,?)');
        const recent = db.prepare('SELECT * FROM wallbox_control_event ORDER BY id DESC LIMIT 25');
        let closed=false, busy=false, written=null, confirmed=null, heartbeatAt=0, nextIO=0, error='';
        let lastTarget=0;
        let beat=Math.floor(Date.now()/1000)%65535, lastDecision='', lastAckAt=0, feedbackAlarm=false, over=false;
        client.registerForModbus(node);

        function event(message, popup=true) {
            insert.run(Date.now(),message,control.watts,control.target);
            if (popup) {
                const grid = control.watts === null ? '' : ' · Netzbezug '+(control.watts/1000).toFixed(2).replace('.',',')+' kW';
                node.send({topic:'PCE · Lastregelung',payload:message+grid});
            }
        }
        function save() {
            control.revision++;
            persist.run(Number(control.stopped),control.cap,control.revision);
        }
        function view() {
            const now = Date.now();
            return {limitW,targetW,watts:now-control.meterAt<=6000 ? control.watts : null,
                meterAt:control.meterAt, reason:control.reason, target:control.target, confirmed,
                heartbeatAt,lastAckAt,error,feedbackAlarm,stopped:control.stopped,cap:control.cap,
                revision:control.revision,events:recent.all()};
        }
        function decide(now) {
            const before = control.cap;
            control.decide(now);
            if (before !== control.cap) save();
            const key = control.target+' '+control.reason;
            if (key !== lastDecision) {
                const plugged = control.box?.state >= 3 && control.box?.state <= 6;
                event(control.reason+' · Sollwert '+control.target+' A', plugged || control.stopped || lastTarget>control.target);
                lastTarget=control.target;
                lastDecision = key;
            }
        }
        function issue(payload) {
            return new Promise((resolve,reject) => {
                const timeout=setTimeout(()=>reject(Error('Zeitüberschreitung')),2500);
                const finish=fn=>value=>{clearTimeout(timeout);fn(value);};
                if (!client.isActive()) {
                    clearTimeout(timeout); reject(Error('Modbus-Verbindung fehlt')); return;
                }
                client.emit(payload.fc===3?'readModbus':'writeModbus',{payload:{unitid:1,...payload}},finish(resolve),finish(reject));
            });
        }
        // Keep 40203 (the installation's charging time limit) untouched between current and heartbeat.
        async function service(now) {
            if (closed || busy || now < nextIO) return;
            const requested = !heartbeatAt ? 0 : control.target;
            const change = written !== requested;
            if (!change && confirmed === written && now-heartbeatAt < 20000) return;
            busy=true;
            try {
                if (change) {
                    const value = requested ? 32768 + requested*1000 : 0;
                    const ack = await issue({fc:16,address:200,quantity:2,value:[value,0]});
                    if (ack?.address !== 200 || ack.length !== 2) throw Error('Stromvorgabe nicht quittiert');
                    if (closed) return;
                    written=requested;
                    // The device uses the online setpoint only while its heartbeat is valid.
                    confirmed=null;
                } else {
                    beat=(beat+1)&65535;
                    const ack = await issue({fc:16,address:203,quantity:1,value:[beat]});
                    if (ack?.address !== 203 || ack.length !== 1) throw Error('Heartbeat nicht quittiert');
                    if (closed) return;
                    const readback=await issue({fc:3,address:200,quantity:4});
                    const expected=written ? 32768+written*1000 : 0;
                    if (readback?.data?.[0] !== expected || readback.data[1] !== 0 || readback.data[3] !== beat)
                        throw Error('Rücklesung von Sollwert, Ausfallvorgabe oder Heartbeat abweichend');
                    if (closed) return;
                    heartbeatAt=Date.now();
                    if (confirmed !== written || error) {
                        confirmed=written;lastAckAt=heartbeatAt;
                        event('PCE zurückgelesen · '+confirmed+' A · Ausfallvorgabe 0 A',false);
                    }
                    error='';
                }
                nextIO=Date.now()+1000;
            } catch (e) {
                if (closed) return;
                if (!error && Date.now()-startedAt<6000 && !client.isActive()) {
                    nextIO=Date.now()+1000;return;
                }
                if (!error) event('PCE-Schreibzugriff gestört · Wirkung unbestätigt');
                error=e.message;
                written=null;confirmed=null;heartbeatAt=0;nextIO=Date.now()+3000;
            } finally {busy=false;}
        }
        function tick() {
            const now=Date.now();
            decide(now);
            void service(now);
            node.status({fill:error||feedbackAlarm?'red':confirmed===null?'yellow':'green',shape:'dot',
                text:error || control.reason+' · '+control.target+' A'});
        }
        function command(body) {
            try {
                if (body.action !== 'stop' && (error || feedbackAlarm || !heartbeatAt || Date.now()-heartbeatAt>30000))
                    throw Error('Freigabe abgelehnt. Bestätigte Wallbox-Verbindung fehlt.');
                control.action(body.action,body.revision,Date.now());
            }
            catch (e) {event('Bedienung abgelehnt · '+e.message,false);throw e;}
            save();
            const label={stop:'Manueller Ladestopp',start:'Manueller Ladestart freigegeben',overrule:'Overrule mit Netzreserve freigegeben'};
            event(label[body.action]);
            tick();
            return view();
        }
        active={view,command};
        node.on('input',(msg,_send,done)=>{
            const now=Date.now();
            if (msg.topic==='history/source/wallbox') {
                const box=parseSample(msg.payload);
                control.box=box;control.boxAt=now;
                if (box && [1,2].includes(box.state) && control.cap !== null) {control.cap=null;save();}
                const mismatch = box?.state === 6 && confirmed !== null && now-lastAckAt>20000 &&
                    (confirmed===0 || box.offered_a>confirmed+0.1);
                if (mismatch && !feedbackAlarm) {
                    control.cap=0;save();
                    event('Wallbox meldet weiter zu hohen Ladestrom · Schutzpause angefordert');
                }
                feedbackAlarm=mismatch;
            } else {
                const watts=importWatts(msg.payload);
                control.meter(watts,now);
                if (watts !== null && watts>=limitW && !over) {
                    over=true;event('10-kW-Grenze am Hausanschluss erreicht');
                }
                if (watts !== null && watts<targetW) over=false;
            }
            tick();done?.();
        });
        // The watchdog also runs when both measurement streams stop delivering messages.
        const timer=setInterval(tick,1000);
        node.on('close',done=>{
            closed=true;active=null;clearInterval(timer);db.close();
            client.deregisterForModbus(node.id,typeof done==='function'?done:()=>{});
        });
    }
    RED.nodes.registerType('home-automation-wallbox-control',WallboxControl);
};
