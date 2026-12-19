"use strict";

// Testwerte gelten nur im anfragenden IO Tester. Die tatsächlichen USB-Werte
// bleiben sichtbar. Kein Schreibzugriff auf Gateway, Hausbus oder Relais.
function createSimulation(now) {
    const active = new Map();
    const key = (socket,id)=>socket+"/"+id;

    function attach(socket,id,rack,request) {
        const session = key(socket,id);
        const timestamp = now();
        for (const [k,v] of active) {
            if (v.until<=timestamp) active.delete(k);
        }
        const identity = JSON.stringify([rack.gateway.serial,...rack.io.map(m=>[m.id,m.serial])]);
        if (request) {
            const {slot,channel,value,confirmed} = request;
            const module = rack.io.find(m=>m.slot===slot);
            const valid = module && Number.isInteger(channel) && channel>=0 && channel<module.channels.length;
            const allowed = module?.kind==="AI" ? value>=-32768 && value<=32767 : value===0 || value===1;
            if (!valid || !Number.isInteger(value) || !allowed || confirmed!==true ||
                request.identity!==identity) throw Error("Testwert oder Bestückung geändert. Bitte erneut prüfen.");
            active.set(session,{slot,channel,value,identity,until:timestamp+30000});
        }
        const test = active.get(session);
        if (test && test.identity!==identity) active.delete(session);
        rack.identity = identity;
        if (!active.has(session)) return;
        const {slot,channel,value,until} = test;
        rack.io[slot-1].channels[channel].testValue = value;
        rack.simulation = {slot,channel,value,remaining:until-timestamp};
    }
    return {attach,release:(socket,id)=>active.delete(key(socket,id)),clear:()=>active.clear()};
}

module.exports = {createSimulation};
