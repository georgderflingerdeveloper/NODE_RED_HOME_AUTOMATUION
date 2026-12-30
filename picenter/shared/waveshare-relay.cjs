"use strict";

const {createConnection} = require("node:net");
const {readFile} = require("node:fs/promises");
const {randomUUID} = require("node:crypto");

const host = "192.168.0.110";
const mac = "04:ee:e8:16:1e:ee";
const port = 4196;

function frame(bytes) {
    // Der TCP-Server transportiert RTU inklusive Modbus-Prüfsumme, ohne MBAP-Kopf.
    let crc = 0xffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xa001 : 0);
    }
    return Buffer.from([...bytes, crc & 255, crc >>> 8]);
}

const readAll = frame([1, 1, 0, 0, 0, 16]);

function matchesDevice(arp,lan="enp1s0") {
    return arp.split("\n").some(line => {
        const [ip,,flags,address,,device] = line.trim().split(/\s+/);
        return ip===host && device===lan && (Number(flags) & 2) && address?.toLowerCase()===mac;
    });
}

async function verifyDevice(lan) {
    return matchesDevice(await readFile("/proc/net/arp","utf8"),lan);
}

function exchange(socket, command) {
    return new Promise((resolve,reject) => {
        const expected = command===readAll ? 7 : 8;
        let reply = Buffer.alloc(0);
        function finish(error) {
            socket.off("data", receive);
            socket.off("close", closed);
            if (error) reject(error);
            else resolve(reply);
        }
        function closed() { finish(Error("Verbindung unterbrochen")); }
        function receive(chunk) {
            if (reply.length+chunk.length>expected) return finish(Error("Überlange Antwort"));
            reply = reply.length ? Buffer.concat([reply,chunk]) : chunk;
            if (reply.length<2) return;
            if (reply[0]!==1 || reply[1]!==command[1]) return finish(Error("Modbus-Fehler"));
            if (reply.length<expected) return;
            const valid = command===readAll
                ? reply[2]===2 && reply.equals(frame(reply.subarray(0,5)))
                : reply.equals(command);
            finish(valid ? null : Error("Antwort ungültig"));
        }
        socket.on("data",receive);
        socket.once("close",closed);
        socket.write(command);
    });
}

async function transact(change, signal, connect=createConnection, verify=verifyDevice) {
    if (signal.aborted) throw Error("Abgebrochen");
    const socket = connect({host,port,signal});
    const deadline = setTimeout(()=>socket.destroy(),1800);
    // Ein Verbindungsfehler schließt auch einen gerade ausstehenden Lesevorgang.
    socket.on("error",()=>socket.destroy());
    async function read() {
        return (await exchange(socket,readAll)).readUInt16LE(3);
    }
    try {
        let mask = await read();
        if (!await verify()) throw Error("Gerätekennung abweichend");
        if (!change) return mask;
        if (Object.hasOwn(change,"kitchenMask")) {
            const target = change.kitchenMask;
            if (!Number.isInteger(target) || target<0 || target>127) throw Error("Ungültiges Küchenbild");
            // Ein TCP-Aufbau für die Szene. Nur geänderte Einzelspulen, Aus vor Ein.
            for (const value of [false,true]) {
                for (let coil=0; coil<7; coil++) {
                    const bit = 1 << coil;
                    if (Boolean(target & bit)!==value || Boolean(mask & bit)===value) continue;
                    if (signal.aborted || socket.destroyed) throw Error("Abgebrochen");
                    await exchange(socket,frame([1,5,0,coil,value ? 255 : 0,0]));
                    mask = await read();
                    if (Boolean(mask & bit)!==value) throw Error("CH"+(coil+1)+" unbestätigt");
                }
            }
            if ((mask & 127)!==target) throw Error("Küchenbild abweichend");
            return mask;
        }
        const {channel,value} = change;
        const bit = 1 << (channel-1);
        // Bei externer Bedienung kein zweites Mal schalten. FC05 adressiert nur einen Ausgang.
        if (Boolean(mask & bit)===value) return mask;
        if (signal.aborted || socket.destroyed) throw Error("Abgebrochen");
        await exchange(socket,frame([1,5,0,channel-1,value ? 255 : 0,0]));
        return await read();
    } finally {
        clearTimeout(deadline);
        socket.destroy();
    }
}

function createWaveshare(run=transact,now=Date.now) {
    const controller = new AbortController();
    const grants = new Map();
    const failure = text=>({ok:false,text});
    let reading, writing;
    function snapshot(mask,peer) {
        const ticket = randomUUID();
        for (const [id,grant] of grants) {
            if (grant.until<=now() || grants.size>=128) grants.delete(id);
        }
        grants.set(ticket,{peer,mask,until:now()+5000});
        return {ok:true,mask,ticket,checkedAt:now()};
    }
    async function handle(body,peer) {
        if (controller.signal.aborted) return failure("IO Tester beendet.");
        if (body?.action==="read") {
            try {
                // Gleichzeitige Ansichten teilen eine Lesung. Während einer Schaltung
                // erst das abschließende Gerätebild verwenden.
                const current = writing || (reading ??= run(null,controller.signal).finally(()=>{reading=null;}));
                return snapshot(await current,peer);
            } catch {
                return failure("Keine gültige Rückmeldung. LAN und Gerätekennung prüfen.");
            }
        }
        const {channel,value,ticket} = body || {};
        if (body?.action!=="set" || !Number.isInteger(channel) || channel<1 || channel>16 ||
            typeof value!=="boolean") return failure("Ungültiger Schaltauftrag.");
        if (reading || writing) return failure("Gerät belegt. Bitte Rückmeldung abwarten.");
        const grant = grants.get(ticket);
        if (!grant || grant.peer!==peer || grant.until<=now() || Boolean(grant.mask & (1 << (channel-1)))===value) {
            return failure("Anzeige abgelaufen. Bitte den neuen Stand prüfen.");
        }
        grants.clear();
        try {
            writing = run({channel,value},controller.signal);
            const mask = await writing;
            if (Boolean(mask & (1 << (channel-1)))!==value) {
                return failure("CH"+channel+" meldet einen abweichenden Zustand.");
            }
            return snapshot(mask,peer);
        } catch {
            return failure("CH"+channel+" nicht bestätigt. Kein erneuter Schaltversuch.");
        } finally {
            writing = null;
        }
    }
    return {handle, close() { controller.abort(); grants.clear(); }};
}

module.exports = {createWaveshare, transact, matchesDevice, verifyDevice};
