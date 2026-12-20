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

function createIoSession(exchange) {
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
