'use strict';

const {existsSync} = require('node:fs');
const path = require('node:path');
const {imageSync} = require('qr-image');

const options = {
    id: 'georgshome-wohnzimmer',
    name: 'GEORGSHOME Wohnzimmer',
    productName: 'GEORGSHOME Wohnzimmer',
    iface: ['enp1s0','wlp2s0'],
    separateNetwork: true,
    port: 5541
};
// Die bestehende Hauptbridge behält ihre Gerätenamen und Identitäten.
const pianteNames = new Map([
    ['bath', 'Licht Bad'],
    ['ante', 'Licht Vorhaus'],
    ['wc', 'Licht Klo']
]);
const targets = new Map([
    ['lounge', 'Wohnzimmerbeleuchtung'],
    ['off-timer', 'Lichttimer'],
    ['delay', 'Alle Lichter verzögert'],
    ['entry', 'Wintergarten'],
    ['living-up', 'Galerie oben'],
    ['gallery', 'Galerie Effekt'],
    ['preoff', 'Lichtvorwarnung'],
    ['living-top', 'Licht Dreieck oben'],
    ...pianteNames
]);
const windowMs = 5 * 60 * 1000;

function loungePairing({userDir, createBridge, command, publish, report}) {
    let service, timer, expires = 0, closed = false;
    let pending = Promise.resolve();
    // Opening, timeout, retry and redeploy must never start two identities or close a newer window.
    function serialize(operation) {
        const result = pending.then(operation);
        pending = result.catch(() => {});
        return result;
    }
    function clearWindow() {
        clearTimeout(timer);
        expires = 0;
    }
    function changed() {
        if (service?.paired()) clearWindow();
        if (!closed) publish();
    }
    async function start() {
        if (closed) throw Error('Alexa-Steuerung wird neu gestartet.');
        if (service) return;
        service = await createBridge(userDir, targets, command, options);
        service.bridge.events.commissioning.fabricsChanged.on(changed);
        changed();
    }
    async function end() {
        if (service && expires) await service.endPairing();
        clearWindow();
        changed();
    }
    return {
        restore() {
            if (existsSync(path.join(userDir, 'alexa-matter', options.id))) return serialize(start);
        },
        controllers: () => service?.controllers() || [],
        expires: () => expires,
        open: () => serialize(async () => {
            await start();
            if (service.paired()) throw Error('Wohnzimmerbeleuchtung ist bereits gekoppelt.');
            const codes = await service.pair();
            clearWindow();
            expires = Date.now() + windowMs;
            const deadline = expires;
            timer = setTimeout(() => serialize(() => expires === deadline && end()).catch(report), windowMs);
            const png = imageSync(codes.qrPairingCode, {type:'png', size:6, margin:4});
            changed();
            return {code:codes.manualPairingCode, qr:'data:image/png;base64,' + png.toString('base64'), expires};
        }),
        end: () => serialize(end),
        close() {
            closed = true;
            return serialize(async () => {
                clearWindow();
                if (service) {
                    service.bridge.events.commissioning.fabricsChanged.off(changed);
                    await service.close();
                }
            });
        }
    };
}

module.exports = {loungePairing, pianteNames};
