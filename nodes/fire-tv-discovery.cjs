'use strict';

const dgram = require('node:dgram');
const os = require('node:os');

const service = 'urn:dial-multiscreen-org:service:dial:1';

function descriptionUrl(packet, peer, localAddress) {
    if (peer.split('.').slice(0, 3).join('.') !== localAddress.split('.').slice(0, 3).join('.')) return;
    const location = packet.toString().match(/^location:[ \t]*(\S+)\s*$/im)?.[1];
    if (!location) return;
    try {
        const url = new URL(location);
        if (url.protocol === 'http:' && url.hostname === peer && !url.username && !url.password) return url;
    } catch { /* Ignore incomplete advertisements. */ }
}

const request = Buffer.from(['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', 'ST: ' + service, '', ''].join('\r\n'));

async function searchInterface(localAddress) {
    const socket = dgram.createSocket('udp4');
    const candidates = new Map();
    await new Promise((resolve, reject) => {
        socket.once('error', reject);
        const timer = setTimeout(resolve, 3000);
        socket.once('close', () => clearTimeout(timer));
        socket.on('message', (data, peer) => {
            const url = descriptionUrl(data, peer.address, localAddress);
            if (url) candidates.set(peer.address, url);
        });
        socket.bind(0, localAddress, () => {
            try {
                socket.setMulticastInterface(localAddress);
                socket.send(request, 1900, '239.255.255.250', err => { if (err) reject(err); });
            } catch (err) { reject(err); }
        });
    }).finally(() => socket.close());
    return candidates;
}

async function findCube(interfaces = os.networkInterfaces(), search = searchInterface, describe = fetch) {
    const addresses = Object.values(interfaces).flat().filter(ip =>
        ip && ip.family === 'IPv4' && !ip.internal && /^192\.168\.[01]\./.test(ip.address));
    if (!addresses.length) throw Error('Der Home-PC hat keine Verbindung zu den Hausnetzen.');
    const replies = await Promise.allSettled(addresses.map(ip => search(ip.address)));
    const candidates = new Map();
    for (const reply of replies) {
        if (reply.status === 'fulfilled') {
            for (const [ip, url] of reply.value) candidates.set(ip, url);
        }
    }
    if (replies.every(reply => reply.status === 'rejected')) throw Error('Die Gerätesuche konnte in keinem Hausnetz ausgeführt werden.');
    const matches = await Promise.all(Array.from(candidates, async ([ip, url]) => {
        try {
            const response = await describe(url, {redirect:'error', signal:AbortSignal.timeout(2500)});
            if (!response.ok) return;
            const xml = await response.text();
            if (/<friendlyName>\s*Georgs Fire TV Cube\s*<\/friendlyName>/i.test(xml) &&
                /<modelName>\s*AFTGAZL\s*<\/modelName>/i.test(xml)) return ip;
        } catch { /* Other DIAL devices can disappear before sending their description. */ }
    }));
    const found = matches.filter(Boolean);
    if (found.length > 1) throw Error('Mehrere passende Cubes gefunden. Bitte die Adresse am Fernseher prüfen.');
    if (!found.length) throw Error('Georgs Cube antwortet in den erreichbaren Hausnetzen nicht auf die Gerätesuche. Cube aufwecken und erneut suchen.');
    return found[0];
}

module.exports = {findCube, descriptionUrl};
