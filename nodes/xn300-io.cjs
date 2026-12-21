"use strict";

// Für einen bereits freigegebenen Handbetrieb. Der Aufrufer besitzt die
// Verbindung. Dieser Adapter öffnet keinen Port und speichert keine Freigabe.
function decodeSample(reply, expected) {
    const {mask,digital,analog,wire,watchdogSeconds} = reply;
    const word = n=>Number.isInteger(n) && n>=0 && n<=65535;
    if (reply.state!=="active" || mask!==expected || !word(mask) || mask>15 ||
        !Array.isArray(digital) || digital.length!==4 || !digital.every(word) ||
        !Array.isArray(analog) || analog.length!==7 ||
        !analog.every(n=>Number.isInteger(n) && n>=-32768 && n<=32767) ||
        !word(wire) || (reply.diagnostic!==undefined && !word(reply.diagnostic)) || watchdogSeconds!==5) {
        throw Error("USB-Rückmeldung weicht vom Auftrag ab. Ausgänge und Testmodus vor Ort prüfen.");
    }
    const bits = (value,count)=>Array.from({length:count},(_,i)=>Boolean(value & (1<<i)));
    return {
        version:1,
        outputs:{slot:3,values:bits(mask,4)},
        inputs:[1,2,5,6].map((slot,i)=>({slot,values:bits(digital[i],16)})),
        analog:{slot:4,diagnostic:reply.diagnostic ?? null,wire,
            channels:analog.map((raw,i)=>({raw,wireBreak:Boolean(wire & (1<<i))}))},
        remainingSeconds:null,watchdogSeconds
    };
}

// Neue Racks liefern pro Steckplatz die rückgelesenen Prozessdaten.
// Ein Kanalwechsel darf weder Nachbarbits noch ein anderes Modul ändern.
function createModuleSession(exchange,layout) {
    const {readChannels}=require("./xn300-station.cjs");
    const {fromStation}=require("./xn300-sample.cjs");
    const {availableOutputs}=require("./xn300-relay.cjs");
    let lastSample;
    let masks=new Map(availableOutputs(layout).map(m=>[m.slot,0]));
    let active=false, busy=false, closed=false;
    async function request(command,expected=masks) {
        if (closed || busy || Boolean(command.action)!==active) throw Error("USB-Sitzung nicht bereit.");
        busy=true;
        try {
            const reply=await exchange(command);
            if (reply.state!=="active") {
                closed=true;
                return reply;
            }
            if (command.action==="stop" || reply.watchdogSeconds!==5 || !Array.isArray(reply.data) ||
                reply.data.length!==layout.length) throw Error("Unvollständige USB-Rückmeldung.");
            const io=layout.map(({slot,id,size},i)=>{
                const raw=reply.data[i];
                if (typeof raw!=="string" || raw.length!==size*2 || !/^[0-9a-f]+$/.test(raw)) throw Error("Ungültige Moduldaten.");
                const module=readChannels({id},Buffer.from(raw,"hex"));
                if (module.kind==="DO" && module.channels.some((c,j)=>c.value!==((expected.get(slot)>>j)&1))) {
                    throw Error("USB-Sollwerte weichen ab.");
                }
                return {slot,id,...module};
            });
            active=true;
            masks=expected;
            lastSample=fromStation({io});
            return {state:"active",watchdogSeconds:5,io:{version:2,sample:lastSample}};
        } catch (error) {
            closed=true;
            throw error;
        } finally {busy=false;}
    }
    return {
        start:settings=>request(settings),
        read:()=>request({action:"read"}),
        stop:()=>request({action:"stop"}),
        setOutput(channel,value,slot) {
            const count=availableOutputs(layout).find(m=>m.slot===slot)?.count;
            if (!count || !Number.isInteger(channel) || channel<1 || channel>count || typeof value!=="boolean") {
                throw Error("Digitalausgang prüfen.");
            }
            const supply=lastSample?.outputs.find(m=>m.slot===slot)?.supply;
            if (value && supply && !supply[(channel-1)>>3]) {
                return {state:"notice",ok:false,text:"24-V-Versorgung der Ausgangsgruppe fehlt."};
            }
            const bit=1<<(channel-1), mask=masks.get(slot);
            const next=new Map(masks).set(slot,value ? mask|bit : mask&~bit);
            return request({action:"set",slot,channel,value},next);
        }
    };
}

function createIoSession(exchange,layout) {
    if (layout) return createModuleSession(exchange,layout);
    let mask, busy=false, closed=false;
    async function request(command,expected) {
        if (closed || busy) throw Error("USB-Sitzung beendet oder belegt.");
        busy=true;
        try {
            const reply=await exchange(command);
            if (reply.state!=="active") {
                closed=true;
                return reply;
            }
            if (command.action==="stop") throw Error("Testmodus noch aktiv.");
            const io=decodeSample(reply,expected);
            mask=reply.mask;
            return {...reply,io};
        } catch (error) {
            closed=true;
            throw error;
        } finally {
            busy=false;
        }
    }
    function requireStarted() {
        if (mask===undefined) throw Error("Handbetrieb fehlt.");
    }
    return {
        start(settings) {
            if (mask!==undefined) throw Error("Handbetrieb bereits gestartet.");
            return request(settings,0);
        },
        read() {
            requireStarted();
            return request({action:"read"},mask);
        },
        setOutput(channel,value) {
            requireStarted();
            if (!Number.isInteger(channel) || channel<1 || channel>4 || typeof value!=="boolean") {
                throw Error("DO1 bis DO4 und einen booleschen Wert angeben.");
            }
            // Immer die vier zurückgelesenen Bits prüfen, auch bei erneutem Ein.
            const bit=1<<(channel-1);
            const expected=value ? mask|bit : mask&~bit;
            return request({action:"set",channel,value},expected);
        },
        stop() {
            requireStarted();
            return request({action:"stop"});
        }
    };
}

module.exports={createIoSession};
