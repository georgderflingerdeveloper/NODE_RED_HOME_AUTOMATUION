'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tv = require('./fire-tv.cjs');
const {createRemoteLock, durations, remotePath} = require('./fire-tv-remote-lock.cjs');
const {findCube} = require('./fire-tv-discovery.cjs');

module.exports = RED => {
    function FireTV(config) {
        RED.nodes.createNode(this, config);
        const file = path.join(RED.settings.userDir, 'fire-tv-favorites.json');
        let settings = structuredClone(tv.defaults);
        let busy = false, apps = [], notice = '', connection = 'ungeprüft';
        try {
            const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
            settings = {
                address: tv.address(saved.address),
                favorites: tv.slots.map(id => tv.favorite(saved.favorites.find(f => f.id === id)))
            };
        } catch (err) {
            if (err.code !== 'ENOENT') this.warn('TV-Zuordnungen konnten nicht gelesen werden.');
        }
        const publish = socketid => this.send({socketid, topic:'tv/state', payload:{
            ...settings, busy, notice, apps, connection, remoteLock:remoteLock.state
        }});
        const remoteLock = createRemoteLock(() => publish());
        this.on('close', () => remoteLock.close());
        function save(updated) {
            if (updated.address !== settings.address && remoteLock.state.phase !== 'free')
                throw Error('Vor dem Adresswechsel die Fernbedienung freigeben.');
            fs.writeFileSync(file + '.tmp', JSON.stringify(updated), {mode:0o600});
            fs.renameSync(file + '.tmp', file);
            if (settings.address !== updated.address) {
                apps = [];
                connection = 'ungeprüft';
            }
            settings = updated;
        }

        async function connect(action) {
            let previousError;
            if (action !== 'discover') {
                const device = tv.cube(settings.address);
                try {
                    await device.verify();
                    return {ip:settings.address, device};
                } catch (err) {
                    connection = 'nicht verbunden';
                    if (action === 'check') throw err;
                    previousError = err;
                    notice = 'Gespeicherte Adresse nicht bestätigt. Suche in beiden Hausnetzen …';
                    publish();
                }
            }

            let ip;
            try {
                ip = await findCube();
            } catch (err) {
                if (previousError) throw Error(previousError.message + ' ' + err.message);
                throw err;
            }
            const device = tv.cube(ip);
            try {
                await device.verify();
            } catch (err) {
                if (ip === settings.address) connection = 'nicht verbunden';
                throw err;
            }
            if (ip !== settings.address) save({...settings, address:ip});
            return {ip, device};
        }

        this.operate = async (action, id, minutes) => {
            if (busy) throw Error('Am Cube läuft bereits ein Auftrag.');
            busy = true;
            notice = action === 'discover' ? 'Suche in beiden Hausnetzen …' : 'Verbindung zum Cube wird geprüft …';
            publish();
            try {
                const {ip, device} = await connect(action);
                connection = 'verbunden';
                if (action === 'lock') {
                    if (!durations.includes(minutes)) throw Error('Bitte 15, 30 oder 60 Minuten wählen.');
                    if (remoteLock.state.phase !== 'free') throw Error('Es läuft bereits eine Fernbedienungssperre.');
                    await device.installRemoteLock(remotePath);
                    remoteLock.start(ip, minutes);
                    notice = '';
                } else if (action === 'discover' || action === 'check') notice = 'Cube unter ' + ip + ' bestätigt.';
                else if (action === 'apps') {
                    apps = await device.apps();
                    notice = 'App-Liste vom Cube geladen.';
                } else if (action === 'on' || action === 'off') notice = await device.power(action === 'on');
                else if (action === 'play') {
                    const entry = settings.favorites.find(f => f.id === id);
                    if (!entry) throw Error('Unbekannter Favorit.');
                    notice = await device.play(entry);
                } else throw Error('Unbekannte TV-Aktion.');
            } catch (err) {
                notice = err.message;
                throw err;
            } finally {
                busy = false;
                publish();
            }
        };

        this.on('input', async (msg, send, done) => {
            try {
                if (msg.topic === 'tv/read') publish(msg.socketid);
                else if (msg.socketid && ['tv/address','tv/favorite','tv/save'].includes(msg.topic)) {
                    if (busy) throw Error('Bitte den laufenden Cube-Auftrag abwarten.');
                    const updated = structuredClone(settings);
                    if (msg.topic !== 'tv/favorite') updated.address = tv.address(msg.payload.address);
                    if (msg.topic !== 'tv/address') {
                        const entry = tv.favorite(msg.payload);
                        updated.favorites[tv.slots.indexOf(entry.id)] = entry;
                    }
                    save(updated);
                    notice = msg.topic === 'tv/address' ? 'Cube-Adresse gespeichert.' : 'Favorit gespeichert.';
                    publish();
                } else if (msg.topic === 'tv/control' && msg.socketid) {
                    if (msg.payload.action === 'unlock') remoteLock.release();
                    else await this.operate(msg.payload.action, msg.payload.id, msg.payload.minutes);
                }
            } catch (err) {
                notice = err.message;
                publish(msg.socketid);
            }
            done?.();
        });
    }
    RED.nodes.registerType('home-automation-tv', FireTV);
};
