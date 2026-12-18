'use strict';
const {inputs,setLight}=require('./load-devices.cjs');
const {setRoomLights}=require('./home-automation-piante-room.js');
const {slots}=require('./fire-tv.cjs');
const legacy = {
    outside:['Außenlicht','6fc6b4bc.2db89c'], eastledge:['Fensterbank Ost','b53402c9.abef1'],
    front:['Küchenfront','573539e9.5b4038'], board:['Küchenarbeitsplatte','25c0e3c3.9c37ac'],
    // Position und Name der Hauptbridge bleiben erhalten. Die WC-Gruppe geht direkt an PIANTE.
    wc:['WC Licht'],
    kid1:['Georg Deckenlicht','8616432a.605b1'],kid2:['Georg Licht rechts','36494773.294568'],
    kid3:['Georg Licht drei','fd30c31e.bb36e'],kid4:['Georg Licht vier','37283ba1.3eff64'],kid5:['Georg Licht fünf','13bbf6ae.e581a9']
};
const definitions=[
    ['house','Hauslicht'],['gallery','Galerie Szene'],['entry','Vorraumlicht'],['kitchen','Küchenlicht'],
    ['kid','Licht Georgszimmer'],['sissi','Licht Sissis Zimmer'],['lounge','Licht Wohnzimmer'],
    ['ante','Licht Vorhaus'],['bath','Licht Badezimmer'],['upper','Bodenspots oben'],
    ['tv','Fernseher Cube'],...slots.map(id=>['tv-'+id,id==='zib'?'ZIB':'TV Favorit '+id]),
    ...Object.entries(legacy).map(([id,[name]])=>[id,name]),
    ...inputs.map(c=>[c.key.replace('/','-'),c.key==='living/window'?'Decke unten vorne beim Fernseher':
        c.key.startsWith('living/up-')?'Galerie '+c.name:
        c.key.startsWith('living/down-')?'Galerie '+c.name:c.key.startsWith('bath/')?'Bad '+c.name:c.name]),
    ['scene1','Sprachszene eins'],['scene2','Sprachszene zwei'],['off-timer','Lichttimer'],['delay','Alle Lichter verzögert'],
    ['living-top','Licht Dreieck oben']
];
const targets=new Map(definitions);
const circuits=new Map(inputs.map(c=>[c.key.replace('/','-'),c]));
// Galerie unten enthält die Deckenleuchte am Fernseher bereits.
const loungeCircuits=inputs.filter(c=>c.key.startsWith('living/') && c.key!=='living/window' &&
    !/^living\/(up|down|led)-/.test(c.key));
const groups={
    'living-top':['living-triangle-west','living-led-8'],
    lounge: [...loungeCircuits.map(c=>c.key.replace('/','-')),'living-up-11','eastledge'],
    upper:['upper-0','upper-1']
};
async function route(id,on,deps,level) {
    const {node,settings,allowed,setCircuit=setLight,setRoom=setRoomLights}=deps;
    if(!allowed()) throw Error('Sprachsteuerung ist ausgeschaltet.');
    if(typeof on!=='boolean'||!targets.has(id))throw Error('Sprachziel unbekannt.');
    function send(target,topic,payload) {node(target).receive({topic,payload});}
    if (id==='scene1'||id==='scene2') {
        const bound=settings[id];
        if(!targets.has(bound)||bound.startsWith('scene')) throw Error('Sprachszene zuerst zuordnen.');
        return route(bound,on,deps);
    }
    if (id==='bath' || id==='ante' || id==='wc') return setRoom(id,on,allowed);
    if (groups[id]) {
        for(const member of groups[id]) {
            await route(member,on,deps);
            await new Promise(resolve=>setTimeout(resolve,35));
        }
    } else if(id==='living-down') {
        // Der obere Schalter kann bei einer USB-Störung ausfallen. Den letzten
        // Effektschritt vor dem ersten Befehl für die untere Gruppe abwarten.
        await node('datenbank_history_store').overrideGallery();
        if(!allowed()) throw Error('Sprachbefehl wurde abgebrochen.');
        await setCircuit(circuits.get(id),on);
    } else if(circuits.has(id)) await setCircuit(circuits.get(id),on);
    else if(legacy[id]) send(legacy[id][1],'alexa/light',on);
    else if(id==='house') send('house_light_memory','house/lights',on);
    else if(id==='off-timer' || id==='delay') {
        // „Lichttimer ein“ und „Alle Lichter verzögert aus“ starten denselben Countdown.
        const start = id==='off-timer' ? on : !on;
        node('house_light_memory').voiceTimer(id, start);
    }
    else if(id==='entry') send('vorraum_command','vorraum/set',on);
    else if(id==='sissi') {
        const relay=node('sissi_ewelink_control').context().get('room');
        if(relay?.devices?.relay!=='online'||!relay.lastUpdate||Date.now()-relay.lastUpdate>120000)throw Error('eWeLink-Lichtrelais ist nicht schaltbereit.');
        send('sissi_ewelink_control','sissi/light',on);
    } else if(id==='kid') {
        if(level!==undefined && on)send('kid_profile','georgszimmer/set',{type:'brightness',value:level,ramp:false});
        send('kid_profile','georgszimmer/set',on?{type:'on'}:{type:'off',ramp:false});
    } else if(id==='kitchen') send('kitchen_profile','light-controller/dashboard',on?{Command:'AllLightsOn'}:{Command:'AllLightsOff',KeepScenario:false,ramp:false});
    else if(id==='gallery') await node('datenbank_history_store').voiceGallery(on,settings.learnedId);
    else if(id==='tv') await node('tv_cube').operate(on?'on':'off');
    else if(id.startsWith('tv-')&&on) await node('tv_cube').operate('play',id.slice(3));
}
module.exports={targets,route};
