"use strict";

// Eaton EasyCom (XN300-Assist 2.20). Die Richtung ist nicht von der
// CRC-16/ARC abgedeckt und muss deshalb separat geprüft werden.
function crc16(bytes) {
    let crc = 0;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc >>> 1) ^ ((crc & 1) ? 0xa001 : 0);
        }
    }
    return crc;
}

function requestFrame(data) {
    if (data.length > 253) throw Error("Telegramm zu lang.");
    const frame = Buffer.from([0x45, data.length + 2, ...data, 0, 0]);
    frame.writeUInt16LE(crc16(frame.subarray(1,-2)),frame.length - 2);
    return frame;
}

function responseData(hex, remaining = 0) {
    if (typeof hex !== "string" || hex.length > 771 || !/^(?:[0-9a-f]{2} ?)+$/i.test(hex)) {
        throw Error("Ungültiges Antwortformat.");
    }
    const frame = Buffer.from(hex.replaceAll(" ",""),"hex");
    if (frame.length < 6 || frame[0] !== 0x65 || frame[1] !== frame.length - 2) {
        throw Error("Richtung oder Länge der Antwort stimmt nicht.");
    }
    if (crc16(frame.subarray(1,-2)) !== frame.readUInt16LE(frame.length - 2)) {
        throw Error("Prüfsumme der USB-Antwort stimmt nicht.");
    }
    if (frame[2] !== 0 || frame[3] !== remaining) throw Error("Gateway-Fehler " + frame.subarray(2,4).toString("hex"));
    return frame.subarray(4,-2);
}

function identify(hex) {
    const data = responseData(hex);
    if (data.length !== 2 || data.readUInt16LE() !== 0x7180) throw Error("Unbekannter Gateway-Typ.");
    return {type:"XN-312-GW-CAN", typeId:"0x7180", usbId:"188a:3100"};
}



// XN300-Assist liest über 0x31 die Bestückung und über 0x34 die
// Parameter und Objekte. Der schreibende Objektdienst ist hier ausgeschlossen.
const command = (...bytes)=>requestFrame([0,0,...bytes]).toString("hex");
const object = (index,sub=0)=>command(0x34,0,0,10,0,0x32,0,index&255,index>>8,sub,sub,32,0);

const analogParams = {trigger:0x6421,upper:0x6424,lower:0x6425,delta:0x6426,negative:0x6427,positive:0x6428};

function createPlan(full) {
    const plan = {type:command(0x80,0,0),status:command(0x34,0,0,5,0,0x17,0,0),
        error:object(0x1001),moduleCount:object(0x1027)};
    const configs = {actual:1,check:1,project:2};
    if (full) {
        configs.base = 0;
        Object.assign(plan,{
            version:command(0x35,0,0),name:object(0x1008),hardware:object(0x1009),software:object(0x100a),
            serial:object(0x4000),vendor:object(0x1018,1),product:object(0x1018,2),
            guard:object(0x100c),factor:object(0x100d),heartbeat:object(0x1017),
            sync:object(0x1005),emcy:object(0x1014),interrupts:object(0x6423)
        });
    }
    for (const [key,index] of Object.entries(configs)) {
        plan[key] = command(0x31,index,0);
        plan[key+"Next"] = requestFrame([128,0,0x31,index,128]).toString("hex");
    }
    for (let slot = 1;slot <= 32;slot++) {
        plan["id"+slot] = object(0x1027,slot);
        plan["io"+slot] = command(0x34,0,0,12,0,0x10,0,slot,0,0,0,0,0,0,0);
        if (!full) continue;
        plan["params"+slot] = command(0x34,0,0,5,0,0x30,0,slot);
        plan["mode"+slot] = object(0x5080,slot);
        for (let i=1;i<=6;i++) plan["filter"+i+"_"+slot] = object(0x5080+i,slot);
    }
    if (full) {
        plan.ai0 = object(0x6401);
        for (const [key,index] of Object.entries(analogParams)) {
            for (let i=1;i<=254;i++) plan[key+i] = object(index,i);
        }
    }
    return Object.freeze(plan);
}

const plans = new Map();
function readPlan(full) {
    if (!plans.has(full)) plans.set(full,createPlan(full));
    return plans.get(full);
}
module.exports = {crc16,requestFrame,responseData,identify,readPlan,analogParams};
