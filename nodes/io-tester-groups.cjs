"use strict";

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

function validate(groups) {
    if (!Array.isArray(groups) || !groups.length) {
        throw Error("Mindestens eine Gruppe muss erhalten bleiben.");
    }
    const names = new Set(), ids = new Set(), ports = new Set();
    for (const {id,name,location,host="home"} of groups) {
        if (typeof name !== "string" || !name.trim() || name.length > 48 || /[\x00-\x1f]/.test(name)) {
            throw Error("Bitte einen Gruppennamen mit 1 bis 48 Zeichen eingeben.");
        }
        if (typeof id !== "string" || !/^[a-z0-9-]{1,48}$/.test(id) || ids.has(id)) {
            throw Error("Ungültige Gruppenkennung.");
        }
        const key = name.trim().toLocaleLowerCase("de");
        if (names.has(key)) throw Error("Dieser Gruppenname ist schon vergeben.");
        names.add(key);
        ids.add(id);
        if (typeof host !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(host)) {
            throw Error("Ungültiger USB-Rechner.");
        }
        if (location === "") continue;
        if (typeof location !== "string" || !/^\d+-\d+(?:\.\d+)*$/.test(location) || location.length > 48) {
            throw Error("Ungültiger USB-Anschluss.");
        }
        if (ports.has(host + "/" + location)) throw Error("Dieser Anschluss gehört bereits zu einer anderen Gruppe.");
        ports.add(host + "/" + location);
    }
}

function createGroups(file) {
    let current = {revision:0,groups:[
        {id:"usb-1", name:"Gruppe 1", location:""},
        {id:"usb-2", name:"Gruppe 2", location:""}
    ]};
    if (file && fs.existsSync(file)) {
        current = JSON.parse(fs.readFileSync(file,"utf8"));
        if (!Number.isSafeInteger(current.revision)) throw Error("Ungültige Gruppenversion.");
        validate(current.groups);
    }

    function change({action,groupId,name,location,revision,host="home"}) {
        if (revision !== current.revision) throw Error("Gruppen wurden geändert. Bitte nochmals prüfen.");
        const groups = current.groups.slice();
        const index = groups.findIndex(g=>g.id === groupId);
        if (action !== "add" && index < 0) throw Error("Diese Gruppe fehlt.");
        let selected = groupId;
        if (action === "remove") {
            groups.splice(index,1);
            selected = groups[0]?.id;
        } else {
            if (action === "add") selected = randomUUID();
            if (typeof name !== "string") throw Error("Gruppenname fehlt.");
            groups[action === "add" ? groups.length : index] = {id:selected,name:name.trim(),location,host};
        }
        validate(groups);
        const next = {revision:revision+1,groups};
        if (file) {
            // Die laufende Zuordnung erst nach erfolgreichem Ersetzen aktualisieren.
            const temp = file + ".tmp";
            try {
                fs.writeFileSync(temp, JSON.stringify(next) + "\n", {mode:0o600});
                fs.renameSync(temp,file);
            } catch {
                throw Error("Gruppen konnten nicht gespeichert werden. Die vorige Zuordnung bleibt erhalten.");
            }
        }
        current = next;
        return selected;
    }
    return {read:()=>current,change};
}

module.exports = { createGroups };
