"use strict";

const {isDeepStrictEqual} = require("node:util");
const fs = require("node:fs");
const {join} = require("node:path");
const {randomUUID} = require("node:crypto");

function validateLabel(input) {
    if (typeof input!=="string" || !input.trim() || input.trim().length>64 ||
        /[\x00-\x1f\x7f]/.test(input)) throw Error("Bitte 1 bis 64 Zeichen als Namen eingeben.");
    return input.trim();
}

function createArchive(dir) {
    // Der Schlüssel bleibt beim Umbenennen der Gruppe stabil. Messwerte und
    // temporäre Vorgaben gehören nie in eine gespeicherte Gerätekonfiguration.
    const entries = new Map();
    function read(id) {
        if (!/^[a-z0-9-]{1,48}$/.test(id)) throw Error("Ungültige Gruppenkennung.");
        if (!entries.has(id)) {
            const file = dir && join(dir,id+".json");
            const records = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,"utf8")) : [];
            if (!Array.isArray(records) || records.some(r=>r.groupId!==id || !r.config || !r.savedAt)) {
                throw Error("Ungültiges Konfigurationsarchiv.");
            }
            entries.set(id,records);
        }
        return entries.get(id);
    }
    function save(group,config,savedAt,options={}) {
        const {id:groupId,name,host="home",location} = group;
        const old = read(groupId);
        const snapshot = {schema:1,groupId,name,host,location,savedAt,config};
        if (options.label!==undefined) {
            snapshot.label = validateLabel(options.label);
            snapshot.readAt = options.readAt;
            if (options.confirmedTarget===true) snapshot.confirmedTarget = true;
        }
        // Die zehn jüngsten schnellen Sicherungen rotieren separat. Ein
        // benannter Stand bleibt auch nach häufigem Sichern erhalten.
        let quick = 0;
        const records = [snapshot,...old].filter(r=>r.label || ++quick<=10);
        persist(groupId,records);
        return snapshot;
    }
    function nameQuick(groupId,savedAt,label) {
        const records = read(groupId).slice();
        const index = records.findIndex(r=>r.savedAt===savedAt);
        if (index<0 || records[index].label) throw Error("Sicherung geändert. Bitte Archiv neu öffnen.");
        records[index] = {...records[index],label:validateLabel(label)};
        persist(groupId,records);
        return index;
    }
    function persist(groupId,records) {
        if (dir) {
            fs.mkdirSync(dir,{recursive:true,mode:0o700});
            const file = join(dir,groupId+".json");
            const temp = file + "." + randomUUID();
            try {
                fs.writeFileSync(temp, JSON.stringify(records,null,2)+"\n",{flag:"wx",mode:0o600});
                fs.renameSync(temp,file);
            } finally {
                fs.rmSync(temp,{force:true});
            }
        }
        entries.set(groupId,records);
    }
    return {read,save,nameQuick};
}

function differences(previous,current) {
    if (!previous) return [];
    const changes = [];
    if (!isDeepStrictEqual(previous.gateway,current.gateway)) changes.push("Gateway");
    if (!isDeepStrictEqual(previous.project,current.project)) changes.push("Projekt");
    if (previous.raw?.base !== current.raw?.base) changes.push("Grunddaten");
    if (previous.interrupts!==current.interrupts || !isDeepStrictEqual(previous.inputs,current.inputs)) {
        changes.push("Analogparameter");
    }
    const count = Math.max(previous.modules.length,current.modules.length);
    for (let i=0;i<count;i++) {
        if (!isDeepStrictEqual(previous.modules[i],current.modules[i])) changes.push("Platz "+(i+1));
    }
    return changes;
}
module.exports = {createArchive,differences,validateLabel};
