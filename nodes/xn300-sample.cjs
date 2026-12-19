"use strict";

const {createHash} = require("node:crypto");

// Rohblöcke enthalten wechselnde Lesezähler. Nur die dekodierte
// Konfiguration bestimmt die Identität, niemals die aktuellen Messwerte.
function configurationId(config) {
    const {gateway,modules,project,inputs,interrupts} = config;
    return createHash("sha256").update(JSON.stringify({gateway,modules,project,inputs,interrupts})).digest("hex");
}

function analogValue(raw,wireBreak) {
    return {raw,value:wireBreak ? null : raw,quality:wireBreak ? "wireBreak" : "valid"};
}

// Die USB-Ausgänge sind ein Sollbild. Es gibt keine Rückmeldung über die
// mechanische Stellung der Kontakte. Unbekannte Typen bleiben als Rohdaten erhalten.
function fromStation(station) {
    const sample = {inputs:[],outputs:[],analog:[],unknown:[]};
    for (const {slot,id,kind,raw,channels,wire,diagnostic} of station.io) {
        if (kind==="DI" || kind==="DO") {
            const group = kind==="DI" ? sample.inputs : sample.outputs;
            group.push({slot,values:channels.map(c=>Boolean(c.value))});
        } else if (kind==="AI") {
            sample.analog.push({slot,wire,diagnostic,
                channels:channels.map(c=>analogValue(c.value,Boolean(c.fault)))});
        } else sample.unknown.push({slot,id,raw});
    }
    return sample;
}

function fromSession(io) {
    const {slot,wire,diagnostic,channels} = io.analog;
    return {inputs:io.inputs,outputs:[io.outputs],unknown:[],
        analog:[{slot,wire,diagnostic,channels:channels.map(c=>analogValue(c.raw,c.wireBreak))}]};
}

module.exports = {configurationId,fromStation,fromSession};
