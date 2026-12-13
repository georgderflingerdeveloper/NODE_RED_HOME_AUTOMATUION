'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const io = require('./living-room-io.cjs');
const {inputs, lightState, setLight} = require('./load-devices.cjs');
const kidUrl = 'http://192.168.0.150:1880/georgszimmer/light';
// Ein Raumauftrag kann die Matter-Endpunkte mit mehreren Sekunden Abstand erreichen.
const roomCommandWindowMs = 20000;
const eastCheckTimeoutMs = 10000;
const warningLeadMs = 10000;

async function kidRequest(action) {
    const options = {signal: AbortSignal.timeout(3500)};
    if (action) Object.assign(options, {
        method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(action)
    });
    const response = await fetch(kidUrl, options);
    if (!response.ok) throw Error('PICENTER2 antwortet nicht.');
    return response.json();
}
function kitchenOutput(RED) {
    const node = RED.nodes.getNode('lightcontrollerkitchen');
    if (!node) return;
    if (!node.context().get('lightControllerKitchen')) node.receive({topic:'house/kitchen/read'});
    return node.context().get('lightControllerKitchen')?.getOutput();
}
function entryLamp(RED) {
    return RED.nodes.getNode('vorraum_outputs')?.context().get('lamp');
}
function validLevels(values, count, max) {
    return Array.isArray(values) && values.length === count &&
        values.every(value => Number.isFinite(value) && value >= 0 && value <= max);
}
function kidScene(room, pwm) {
    const levels = room?.sceneLevels?.[room.scenario];
    if (!room?.on || room.scenario === 'Gute Nacht' || room.scenario !== pwm?.profile ||
        !validLevels(pwm.duty,5,1) || !validLevels(levels,5,100) ||
        !levels.every((level,index) => (level > 0) === (pwm.duty[index] > 0)) ||
        !levels.some(Boolean) || !(room.brightness > 0 && room.brightness <= 100)) return null;
    return {profile:room.scenario, levels, brightness:room.brightness};
}
async function restoreKid(saved) {
    const room = await kidRequest();
    if (JSON.stringify(room.sceneLevels?.[saved.profile]) !== JSON.stringify(saved.levels))
        throw Error('Die Szene in Georgszimmer wurde geändert.');
    if (room.brightness !== saved.brightness)
        await kidRequest({type:'brightness', value:saved.brightness, ramp:false});
    const result = await kidRequest({type:'on', profile:saved.profile, ramp:false});
    if (!result.on || result.scenario !== saved.profile) throw Error('PICENTER2 hat die Szene nicht bestätigt.');
    if (result.brightness !== saved.brightness)
        await kidRequest({type:'brightness', value:saved.brightness, ramp:false});
}

async function capture(RED) {
    const [east, west, ante, kid, pwm] = await Promise.all([
        ...['east','west','ante'].map(side => io.sample(side).catch(() => ({}))),
        kidRequest().catch(() => null),
        require('./light-output-http.cjs').readKidOutputs().catch(() => null)
    ]);
    const cards = {...east,...west,...ante};
    const channels = inputs.filter(channel => lightState(channel,cards) === 'on').map(channel => channel.key);
    const entry = entryLamp(RED);
    const kitchen = kitchenOutput(RED);
    const relay = RED.nodes.getNode('sissi_ewelink_control')?.context().get('room');
    return {
        channels, entry: entry?.state === 'on' && entry.validUntil > Date.now(),
        kitchen: kitchen?.LedOutput.some(Boolean) ? {outputs:kitchen.LedOutput,state:kitchen.PersistentState} : null,
        kid:kidScene(kid,pwm),
        relay:relay?.light === true && relay.lastUpdate > Date.now()-120000 &&
            relay.devices.relay === 'online' && relay.devices.bridge === 'online'
    };
}
function count(saved) {
    if (!saved) return 0;
    return saved.channels.length + [saved.entry,saved.kitchen,saved.kid,saved.relay].filter(Boolean).length;
}

module.exports = RED => {
    require('./room-connectivity.cjs').register(RED,kitchenOutput);
    RED.httpNode.get('/home-automation/room-live.mjs',(_req,res) =>
        res.set('Cache-Control','no-cache').sendFile(path.join(__dirname,'room-live.mjs')));
    function HouseLights(config) {
        RED.nodes.createNode(this,config);
        const node = this;
        const notifyDashboard = require('./dashboard-notices.cjs').publisher(RED,message=>node.warn?.(message));
        const file = path.join(RED.settings.userDir,'house-last-lights.json');
        let saved, busy = false, closed = false;
        let notice = '';
        let pendingOff = null;
        let warningActive = false, warningTest;
        let lastRoomCommand = null;
        let lastTimerCancel = null;
        try { saved = JSON.parse(fs.readFileSync(file,'utf8')); count(saved); }
        catch (error) { saved = null; if (error.code !== 'ENOENT') node.warn('Lichtauswahl konnte nicht gelesen werden.'); }
        function publish() {
            if (closed) return;
            const payload = {
                available:count(saved)>0, busy, notice, offAt:pendingOff?.at ?? null,
                motionAt:pendingOff?.motionAt ?? null, delayMinutes:pendingOff?.minutes ?? null,
                checkingMotion:Boolean(pendingOff?.checkId)
            };
            node.send([null,null,null,null,{topic:'house/memory',payload}]);
        }
        function sendAt(index, msg) {
            if (closed) return;
            const outputs = Array(5).fill(null);
            outputs[index] = msg;
            node.send(outputs);
        }
        async function restore() {
            let failed = 0;
            for (const channel of inputs.filter(channel => saved.channels.includes(channel.key))) {
                if (closed) return;
                try { await setLight(channel,true); } catch { failed++; }
            }
            if (closed) return;
            if (saved.entry) sendAt(1,{topic:'vorraum/set',payload:true});
            if (saved.relay) sendAt(3,{topic:'sissi/light',payload:true});
            if (saved.kitchen) {
                const controller = RED.nodes.getNode('lightcontrollerkitchen')?.context().get('lightControllerKitchen');
                if (controller) {
                    const probe = new controller.constructor(controller.getConfiguration());
                    const preview = probe.restorePersistentState(saved.kitchen.state);
                    if (JSON.stringify(preview.LedOutput) === JSON.stringify(saved.kitchen.outputs))
                        sendAt(2,{topic:'house/kitchen/restore',payload:saved.kitchen});
                    else failed++;
                } else failed++;
            }
            if (saved.kid && !closed) {
                try {await restoreKid(saved.kid);} catch { failed++; }
            }
            notice = failed ? 'Wiederherstellung teilweise angefordert. Übersprungen: '+failed+'.' :
                'Einschalten der gemerkten Lichter angefordert.';
        }
        node.isOffTimerActive = () => pendingOff !== null;
        node.isOffWarningActive = () => warningActive;
        function setWarning(active) {
            if (warningActive === active) return;
            warningActive = active;
            node.emit('off-warning',active);
            if (active) notifyDashboard({type:'house-off-warning'});
        }
        node.testOffWarning = () => {
            if (closed || busy || pendingOff || warningActive) return false;
            setWarning(true);
            warningTest = setTimeout(() => setWarning(false),warningLeadMs);
            return true;
        };
        function clearDelayedOff(reason) {
            clearTimeout(warningTest);
            setWarning(false);
            if (!pendingOff) return;
            clearTimeout(pendingOff.handle);
            node.log?.('Hauslicht-Timer · ' + pendingOff.source + ' · ' + reason);
            pendingOff = null;
            node.emit('off-timer',false);
        }
        function cancelDelay(reason) {
            if (!pendingOff) return;
            clearDelayedOff(reason);
            notice = 'Verzögertes Ausschalten abgebrochen.';
            publish();
        }
        node.noteRoomLight = (source, on) => {
            const now = Date.now();
            lastRoomCommand = {source, on, at:now};
            if (on || (pendingOff?.voice && now - pendingOff.started < roomCommandWindowMs)) {
                cancelDelay('abgebrochen durch ' + source);
            }
        };
        function runDelayedOff(timer) {
            return handleInput({topic:'house/lights',payload:false},null,null,timer);
        }
        node.finishEastCheck = (id, success) => {
            const timer = pendingOff;
            if (!id || timer?.checkId !== id) return;
            clearTimeout(timer.handle);
            timer.checkId = null;
            if (!success) node.warn('Hauslicht-Timer · PIEAST nicht aktuell, letzte bekannte Bewegung verwendet.');
            return runDelayedOff(timer);
        };
        function checkBeforeOff(timer) {
            if (pendingOff !== timer) return;
            // Das Ost-Protokoll kommt sonst nur minütlich. Auch die letzte Minute vor Aus prüfen.
            const reader = RED.nodes.getNode('presence_east_read');
            if (!reader) return runDelayedOff(timer);
            const id = randomUUID();
            timer.checkId = id;
            timer.handle = setTimeout(() => node.finishEastCheck(id,false),eastCheckTimeoutMs);
            publish();
            reader.receive({topic:'presence/east-log',houseTimerCheck:id});
        }
        function warnBeforeOff(timer) {
            if (timer !== pendingOff) return;
            setWarning(true);
            const remaining = timer.at - Date.now();
            if (remaining <= 0) return checkBeforeOff(timer);
            timer.handle = setTimeout(() => checkBeforeOff(timer),remaining);
        }
        function armTimer(timer) {
            const untilWarning = timer.at - Date.now() - warningLeadMs;
            if (untilWarning <= 0) return warnBeforeOff(timer);
            setWarning(false);
            timer.handle = setTimeout(() => warnBeforeOff(timer),untilWarning);
        }
        node.noteMotion = (detector, eventTime) => {
            const timer = pendingOff;
            if (!timer || !Number.isFinite(eventTime)) return;
            const now = Date.now();
            const motionAt = Math.min(eventTime,now);
            const at = motionAt + timer.minutes * 60000;
            if (at <= timer.at || at <= now) return;
            clearTimeout(timer.handle);
            // Eine neue Instanz entwertet auch einen bereits laufenden Galerie-Stopp oder Lesevorgang.
            const {source, voice, started, minutes} = timer;
            pendingOff = {source, voice, started, minutes, at, motionAt};
            if (at - now > warningLeadMs) setWarning(false);
            if (!busy) armTimer(pendingOff);
            notice = '';
            node.log?.('Hauslicht-Timer · ' + source + ' · verlängert durch ' + detector + ' bis ' + new Date(at).toISOString());
            publish();
        };
        function startDelay(minutes, source, voice) {
            if (busy || pendingOff || closed) return;
            if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10) {
                notice = 'Bitte 1 bis 10 ganze Minuten wählen.';
                return;
            }
            const started = Date.now();
            clearTimeout(warningTest);
            pendingOff = {source, voice, started, minutes, at:started + minutes * 60000};
            armTimer(pendingOff);
            notice = '';
            node.log?.('Hauslicht-Timer · ' + source + ' · Start für ' + minutes + ' min');
            node.emit('off-timer',true);
        }
        node.voiceTimer = (target, start) => {
            const source = target === 'off-timer' ? 'Matter Lichttimer' : 'Matter Alle Lichter verzögert';
            const now = Date.now();
            if (!start) {
                lastTimerCancel = {target, at:now};
                cancelDelay('abgebrochen durch ' + source);
                return;
            }
            // Beide Timer haben entgegengesetzte Schaltlogik. Bei einem gemeinsamen
            // Ein oder Aus gewinnt der Abbruch unabhängig von der Empfangsreihenfolge.
            const otherCanceled = lastTimerCancel && lastTimerCancel.target !== target &&
                now - lastTimerCancel.at < roomCommandWindowMs;
            if ((lastRoomCommand && now - lastRoomCommand.at < roomCommandWindowMs) || otherCanceled) {
                const reason = otherCanceled ? 'Abbruch am zweiten Timer' :
                    lastRoomCommand.source + (lastRoomCommand.on ? ' Ein' : ' Aus') + ' vor ' + (now-lastRoomCommand.at) + ' ms';
                node.log?.('Hauslicht-Timer · ' + source + ' · Start verworfen nach ' + reason);
                notice = 'Hauslicht-Timer nicht gestartet. Nach 20 Sekunden einzeln anfordern.';
                publish();
                throw Error(notice);
            }
            startDelay(1, source, true);
            publish();
        };
        async function handleInput(msg,send,done,timer) {
            if (closed) {done?.(); return;}
            if (timer && pendingOff !== timer) return;
            if (msg.topic === 'house/memory/read') {publish(); done?.(); return;}
            if (msg.topic === 'house/lights/delay' || msg.topic === 'house/lights/cancel-delay') {
                if (msg.topic === 'house/lights/cancel-delay') {
                    cancelDelay('abgebrochen im Dashboard');
                } else {
                    startDelay(msg.payload,'Dashboard',false);
                    publish();
                }
                done?.(); return;
            }
            const restoreLast = msg.topic === 'house/lights/restore';
            if (busy && pendingOff && (restoreLast || (msg.topic==='house/lights' && msg.payload===true))) {
                cancelDelay('abgebrochen durch neuen Hauslichtbefehl');
            }
            if (busy || !(restoreLast || msg.topic === 'house/lights' && typeof msg.payload === 'boolean')) {
                done?.(); return;
            }
            // Ein neuer direkter Hauslichtbefehl ersetzt einen noch ausstehenden Ausschaltauftrag.
            if (!timer) {
                clearDelayedOff('ersetzt durch direkten Hauslichtbefehl');
                if (!restoreLast && !msg.payload) node.log?.('Haus-Aus direkt angefordert');
            }
            busy = true;
            notice = restoreLast ? 'Gemerkte Lichter werden angefordert …' : msg.payload ? 'Einschalten …' : 'Lichtzustände werden gelesen …';
            publish();
            try {
                if (restoreLast) {
                    if (count(saved)) await restore();
                    else notice = 'Keine eingeschalteten Lichter gespeichert.';
                } else {
                    if (!msg.payload) {
                        let galleryStopped = false;
                        try {
                            await RED.nodes.getNode('datenbank_history_store').stopGallery();
                            galleryStopped = true;
                        } catch {
                            node.warn('Der Galerie-Stopp konnte nicht bestätigt werden.');
                        }
                        if (closed || (timer && timer !== pendingOff)) return;
                        try {
                            const selection = await capture(RED);
                            if (closed || (timer && timer !== pendingOff)) return;
                            // Wiederholtes Aus bei dunklem Haus behält die letzte belegte Auswahl.
                            if (count(selection)) {
                                fs.writeFileSync(file+'.tmp',JSON.stringify(selection),{mode:0o600});
                                fs.renameSync(file+'.tmp',file);
                                saved = selection;
                            }
                            notice = 'Ausschalten angefordert.';
                        } catch {
                            if (closed || (timer && timer !== pendingOff)) return;
                            saved = null;
                            try { fs.rmSync(file,{force:true}); }
                            catch { node.warn('Lichtspeicher auf dem Datenträger nicht beschreibbar.'); }
                            notice = 'Ausschalten angefordert. Auswahl konnte nicht gespeichert werden.';
                        }
                        if (!galleryStopped) notice += ' Galerie-Stopp unbestätigt.';
                    } else notice = 'Einschalten angefordert.';
                    if (timer) clearDelayedOff('abgelaufen, Haus-Aus gesendet');
                    sendAt(0,{topic:'house/lights',payload:msg.payload});
                }
            } catch {notice = 'Der Lichtbefehl konnte nicht vollständig verarbeitet werden.';}
            finally {
                busy = false;
                if (timer && pendingOff && pendingOff !== timer) armTimer(pendingOff);
                publish();
                done?.();
            }
        }
        node.on('input',handleInput);
        node.on('close',() => {closed=true;clearDelayedOff('Node-RED beendet');});
    }
    RED.nodes.registerType('home-automation-house-lights',HouseLights);
};
