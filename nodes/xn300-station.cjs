"use strict";

const {crc16, identify, readPlan, responseData, analogParams} = require("./xn300-protocol.cjs");

// Eaton MN050003-DE, Abschnitt 6.2.6. Die Typkennung sagt noch nichts
// über die Bytefolge der Prozessdaten eines Moduls aus.
const models = {
    8001:"20DI-PD", 8002:"20DI-PCNT", 8003:"20DI-PF", 8004:"12DO-P17",
    8005:"16DO-P05", 8006:"2DMS-WM", 8007:"4AI-PTNI", 8008:"7AI-U2PT",
    8009:"8AI-I", 8010:"10AI-TEKT", 8011:"8AIO-U2", 8012:"8AIO-I",
    8013:"8AO-U2", 8014:"1DCD-B35", 8015:"1CNT-8DIO", 8016:"2SSI",
    8018:"4DO-RNO", 8019:"20DI-ND", 8020:"16DI-PD", 8021:"8DI-PD",
    8022:"16DIO-PD05", 8023:"16DIO-PC05", 8024:"8DIO-PD05", 8025:"8DO-P05",
    8026:"4AIO-U2", 8027:"4AIO-I"
};
const ascii = bytes => bytes.toString("ascii").split("\0")[0].trim();
const hex = bytes => bytes.toString("hex");
function verify(ok, key) {
    if (!ok) throw Error("Unvollständige oder widersprüchliche USB-Daten (" + key + ").");
}

function reader(blocks, full) {
    const plan = readPlan(full);
    function block(key) {
        const parts = blocks[key];
        verify(Array.isArray(parts) && parts.length > 0 && parts.length <= 11, key);
        if (parts.length === 1) return responseData(parts[0]);
        return Buffer.concat(parts.map((part,index)=>responseData(part,parts.length-index-1)));
    }
    function config(key) {
        const data = block(key);
        verify(data.length >= 4 && data.readUInt16LE() === data.length &&
            data.readUInt16LE(2) === crc16(data.subarray(4)), key);
        return data;
    }
    function service(key,code) {
        const data = block(key);
        verify(data.length >= 4 && data.readUInt16LE() === data.length &&
            data[2] === code && data[3] === 0,key);
        return data.subarray(4);
    }
    function object(key, optional=false) {
        const data = block(key);
        if (optional && hex(data) === "04003204") return null;
        const request = Buffer.from(plan[key],"hex");
        verify(data.length >= 13 && data.readUInt16LE() === data.length &&
            data[2] === 0x32 && data[3] === 0 && data.readUInt16LE(4) === request.readUInt16LE(11) &&
            data[6] === request[13] && data[7] === data[6] && data[10] === data[6] &&
            data.readUInt16LE(8) === data.length-4 && data[11] === data.length-12, key);
        return data.subarray(12);
    }
    function number(key, optional=false) {
        const bytes = object(key,optional);
        if (!bytes) return null;
        verify([1,2,4].includes(bytes.length),key);
        return bytes.readUIntLE(0,bytes.length);
    }
    return {block,config,service,object,number};
}

function slots(data) {
    if (data.length === 28 && data.subarray(4).every(byte=>byte===0)) return [];
    verify(data.length >= 32 && data.readUInt16LE(8) <= 32 &&
        data.length === 32 + 24*data.readUInt16LE(8),"Modulanzahl");
    return Array.from({length:data[8]},(_,i)=>{
        const offset = 32 + 24*i;
        const id = data.readUInt16LE(offset);
        return {slot:i+1,id,type:models[id] ? "XN-322-"+models[id] : "Typ "+id,
            serial:ascii(data.subarray(offset+8,offset+20)),flags:data.readUInt32LE(offset+4)};
    });
}

function readChannels(module,bytes) {
    const digital = (kind,count)=>Array.from({length:count},(_,i)=>({
        label:kind+(i+1),value:(bytes[i>>3] >> (i%8)) & 1
    }));
    const raw = hex(bytes);
    switch (module.id) {
        case 8020:
            verify(bytes.length===2,module.type);
            return {kind:"DI",raw,channels:digital("DI",16)};
        case 8005:
            verify(bytes.length===3,module.type);
            return {kind:"DO",raw,channels:digital("DO",16),supply:[Boolean(bytes[2]&1),Boolean(bytes[2]&2)]};
        case 8013:
            verify(bytes.length===18,module.type);
            return {kind:"AO",raw,diagnostic:bytes.readUInt16LE(16),
                channels:Array.from({length:8},(_,i)=>({label:"AO"+(i+1),value:bytes.readInt16LE(2*i)}))};
        case 8018:
            verify(bytes.length===1,module.type);
            return {kind:"DO",raw,channels:digital("DO",4)};
        case 8008: {
            verify(bytes.length===18 || bytes.length===20,module.type);
            const wire = bytes.readUInt16LE(16);
            const channels = Array.from({length:7},(_,i)=>({
                label:"AI"+(i+1),value:bytes.readInt16LE(2+i*2),
                fault:wire & (1<<i) ? "Drahtbruch" : ""
            }));
            return {kind:"AI",raw,channels,diagnostic:bytes.readUInt16LE(),wire};
        }
        default:
            // Slotweise lesen. Auch hinter einem unbekannten Modul bleiben
            // alle weiteren Kanäle ohne Annahmen über Byteversätze lesbar.
            return {kind:"?",raw,channels:[]};
    }
}

function settings(read,gateway,modules,actual,project,planned) {
    verify(ascii(read.object("serial")) === gateway.serial && ascii(read.object("name")) === gateway.type,
        "Gateway-Identität");
    const network = {};
    for (const key of ["guard","factor","heartbeat","sync","emcy"]) network[key] = read.number(key,true);
    const identity = {...gateway,hardware:ascii(read.object("hardware")),firmware:ascii(read.object("software")),
        vendor:read.number("vendor"),product:read.number("product"),version:hex(read.block("version")),network};
    let analog = 0;
    const configured = modules.map(module=>{
        const data = read.service("params"+module.slot,0x30);
        verify(data[0]===module.slot && data.length===2+6*data[1],"Modulparameter");
        const parameters = Array.from({length:data[1]},(_,i)=>hex(data.subarray(2+i*6,8+i*6)));
        if (module.id!==8008) return {...module,parameters};
        analog++;
        const filters = Array.from({length:6},(_,i)=>read.number("filter"+(i+1)+"_"+analog,true));
        return {...module,parameters,filters,mode:read.number("mode"+analog,true)};
    });
    const count = read.number("ai0",true);
    verify(count===null || count<=254,"Analogparameter");
    const inputs = Array.from({length:count || 0},(_,i)=>{
        const channel = {index:i+1};
        for (const key of Object.keys(analogParams)) channel[key] = read.number(key+(i+1),true);
        return channel;
    });
    return {gateway:identity,modules:configured,project:planned,inputs,
        interrupts:count===null ? null : read.number("interrupts",true),
        raw:{actual:hex(actual),project:hex(project),base:hex(read.config("base"))}};
}

function decodeStation(blocks,full=false) {
    const read = reader(blocks,full);
    verify(blocks.type?.length===1,"Gerätetyp");
    const gateway = identify(blocks.type[0]);
    const actual = read.config("actual");
    const check = read.config("check");
    // Prüfsumme und laufender Lesezähler (Byte 11) ändern sich bei jedem Durchlauf.
    verify(actual.length>=32 && actual.subarray(4,11).equals(check.subarray(4,11)) &&
        actual.subarray(12).equals(check.subarray(12)),"Bestückung während der Abfrage geändert");
    gateway.serial = ascii(actual.subarray(20,32));
    const modules = slots(actual);
    verify(gateway.serial && modules.length===read.number("moduleCount"),"Stationskennung");
    const project = read.config("project");
    const planned = slots(project);
    const mismatch = [];
    for (let i=0;i<Math.max(modules.length,planned.length);i++) {
        if (modules[i]?.id!==planned[i]?.id) mismatch.push(i+1);
    }
    const status = read.block("status");
    verify(status.length>=4 && status[2]===0x17 && status[3]===0,"Status");
    const io = modules.map(module=>{
        verify(module.id===read.number("id"+module.slot),"Platz "+module.slot);
        return {...module,...readChannels(module,read.service("io"+module.slot,0x10))};
    });
    const station = {gateway,io,planned,mismatch,error:read.number("error"),status:hex(status)};
    if (full) station.config = settings(read,gateway,modules,actual,project,planned);
    return station;
}

module.exports = {decodeStation,readChannels};
