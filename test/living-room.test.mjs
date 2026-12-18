import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import io from '../nodes/living-room-io.cjs';

test('Galerie-Gruppen spiegeln die Ausgänge der installierten Controller', () => {
    const view = (mask, until = 100) => Object.fromEntries(io.status({[io.second]:{outputs:mask, until}}, 50).map(row=>[row.id,row.state]));
    assert.equal(view(4).up, 'off');
    assert.equal(view(1).up, 'mixed');
    assert.equal(view(2043).up, 'on');
    assert.equal(view(2043)['up-11'], 'off');
    assert.equal(view(2048)['up-11'], 'on');
    assert.equal(view(2048).up, 'off');
    assert.equal(view(2048, 50)['up-11'], 'unknown');
    assert.equal(view(2048).wall, 'unknown');
});

test('Galerie unten umfasst die drei Spotkreise und die Decke am Fernseher', async () => {
    const groupState = outputs => io.status({[io.first]:{outputs, until:100}}, 50).find(row => row.id === 'down').state;
    const spots = 1 << 14;
    for (const [mask, state] of [[0, 'off'], [64 | 256, 'off'], [128, 'mixed'], [3, 'mixed'],
        [131, 'mixed'], [spots, 'mixed'], [spots | 3, 'mixed'], [spots | 131, 'on'], [spots | 195 | 32768, 'on']])
        assert.equal(groupState(mask), state);
    for (const on of [true, false]) {
        const sent = [];
        await io.switchLight('down', on, (...args) => sent.push(args));
        const suffix = on ? 'ON' : 'OFF';
        assert.deepEqual(sent, ['LIGHT-WINDOW-SOUTHEAST-UPSIDE', 'GALLERY-DOWN'].map(command =>
            ['192.168.0.104', 10000, 'TURN-' + command + '-' + suffix]));
    }
});

test('Schalter senden ausschließlich die benannten Lichtbefehle an ihren jeweiligen Pi', async () => {
    const sent = [];
    const capture = (...args) => sent.push(args);
    for (const lamp of io.lights) for (const on of [true, false])
        await io.switchLight(lamp.id, on, capture);
    assert.equal(new Set(sent.map(row=>row.join(' '))).size, 56);
    assert.ok(sent.every(([ip, port, text]) => ['192.168.0.104','192.168.0.105'].includes(ip) && port===10000 && /^TURN-[A-Z0-9-]+-(ON|OFF)$/.test(text)));
    assert.deepEqual(sent[0], ['192.168.0.105',10000,'TURN-LIGHTS-WALL-WEST-ON']);
    assert.deepEqual(sent.at(-1), ['192.168.0.104',10000,'TURN-PIEAST-LED-14-OFF']);
    await assert.rejects(io.switchLight('heater', true, capture));
    await assert.rejects(io.switchLight('wall', 'OFF', capture));
});

test('Unten 3 belegt DO14 genau einmal, beide Dashboard-Schalter erhalten die Rückmeldung', () => {
    const gallery=io.status({[io.first]:{outputs:1<<14,ledControls:true,until:100}},50)
        .filter(l=>l.section==='Galerie einzeln');
    assert.deepEqual(gallery.slice(0,4).map(l=>l.id),['down-1','down-2','led-14','up-1']);
    assert.equal(gallery[2].name,'Unten 3 · 3 Spots zum Fenster');
    assert.equal(gallery[2].state,'on');
    assert.equal(io.lights.filter(l=>l.serial===io.first && l.channels.length===1 && l.channels[0]===14).length,1);
    assert.deepEqual(io.galleryLights.slice(0,3).map(l=>l.channels[0]),[0,1,14]);
    assert.ok(io.galleryLights[3].retired);
    assert.equal(io.galleryLights[4].id,'up-1');
    const flow=new Map(JSON.parse(readFileSync('flows.json')).map(n=>[n.id,n]));
    const outputs=flow.get('wz_room_io').wires.slice(1).map(([id])=>flow.get(id));
    const ids=['down','down-1','down-2','led-14','up',...io.upperSingles.map(l=>l.id)];
    assert.deepEqual(outputs.map(n=>n.topic),ids.map(id=>'living-room/switch/'+id));
    assert.equal(outputs[3].passthru,false);
    assert.equal(outputs[3].order,3);
    assert.deepEqual(outputs[3].wires,[['wz_room_io']]);
});

test('DO8 bis DO14 verwenden die untere Karte und die bestätigte LED-Steuerung', async () => {
    const channels = [8, 9, 10, 11, 12, 13, 14];
    const ceiling = io.lights.find(l => l.name === 'Decke unten Vorderseite bei Fernseher');
    assert.deepEqual([ceiling.id, ceiling.serial, ceiling.channels], ['window', '345764', [7]]);
    const bar = io.lights.find(l => l.name === 'Dreieckfenster West Balken 2');
    assert.deepEqual([bar.id, bar.serial, bar.channels], ['led-8', '345764', [8]]);
    assert.deepEqual(io.lights.filter(l => l.section === 'LEDs unten').map(l => l.channels[0]), channels.slice(0,-1));
    assert.ok(io.lights.filter(l => l.serial === io.first).every(l => l.channels.every(ch => ch < 2 || ch > 5)));
    for (const channel of channels) {
        const id = 'led-' + channel;
        const state = ledControls => io.status({
            [io.first]: {outputs:1 << channel, until:100, ledControls},
            [io.second]: {outputs:65535, until:100}
        }, 50).filter(l => l.id.startsWith('led-'));
        assert.deepEqual(state(true).filter(l => l.state === 'on').map(l => l.id), [id]);
        assert.ok(state(false).every(l => l.state === 'unknown'));
        for (const on of [true, false]) {
            await io.switchLight(id, on, (...args) => assert.deepEqual(args,
                ['192.168.0.104', 10000, 'TURN-PIEAST-LED-' + channel + (on ? '-ON' : '-OFF')]));
        }
    }
});

test('Kontaktzustände berücksichtigen Raum, Kanal, Erreichbarkeit, Alter und Quelle', () => {
    const row = {id:'ost',name:'Fenster Ost',rooms:'Wohnzimmer',quality:'current',reachable:true,lastSeen:100,
        points:[{name:'1.functionalChannelType',value:'SHUTTER_CONTACT_CHANNEL'},{name:'1.windowState',value:'CLOSED'}]};
    const hm = {rows:[row,{...row,rooms:'Wintergarten'},{...row,points:[{name:'1.windowState',value:'OPEN'}]}],lastSuccess:100,intervalMs:3000};
    const result = io.contacts(hm, {[io.first]:{inputs:8,until:300}}, 200);
    assert.deepEqual(result.map(r=>r.state), ['Unbekannt','Unbekannt','Geschlossen','Kontakt aktiv','Zuordnung offen']);
    assert.equal(io.contacts(hm, {}, 70000)[2].state,'Unbekannt');
    assert.deepEqual(result[4].candidates.map(r=>r.level), ['inaktiv','unbekannt']);
    assert.deepEqual(io.contacts(hm, {[io.second]:{inputs:16,until:300}}, 200)[4].candidates.map(r=>r.level), ['unbekannt','aktiv']);
    row.quality='stale';
    assert.deepEqual(io.contacts(hm, {}, 200).slice(2,4).map(r=>r.state), ['Unbekannt','Unbekannt']);
    row.quality='current';row.reachable=false;
    assert.equal(io.contacts(hm, {}, 200)[2].state,'Unbekannt');
});

import windows from '../nodes/living-room-windows.cjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('West und Ost lernen nur eindeutige Fensterkontakte mit Rückkehr und richtiger Polarität',()=>{
 const west={'348403':16},east={'345764':2,'346077':0};
 const a=windows.detect('west',west,{'348403':0},west,[]);
 const b=windows.detect('east',{'345764':0,'346077':0},east,{'345764':0,'346077':0},[a]);
 assert.deepEqual([a.pin,a.openHigh,b.pin,b.openHigh],[4,false,1,true]);
 assert.throws(()=>windows.detect('west',west,{'348403':0},west,[a]),/bereits/);
 assert.throws(()=>windows.detect('west',west,{'348403':16|32},west,[]),/Kein/);
 assert.throws(()=>windows.detect('west',west,{'348403':64},west,[]),/Mehrere/);
 assert.throws(()=>windows.detect('west',west,{'348403':0},{'348403':0},[]),/Kein/);
 assert.throws(()=>windows.measure('east',{'345764':{until:200,inputs:0}},100),/vollständige/);
 const dir=mkdtempSync(join(tmpdir(),'wz-map-')),file=join(dir,'windows.json');
 try{
   windows.save(file,[{...a,name:'Fenster links'},{...b,name:'Fenster Ost'}]);
   const view=windows.windowRows(windows.load(file),{'348403':{inputs:0,until:200},'345764':{inputs:2,until:200}},100);
   assert.deepEqual(view.map(x=>x.state),['Offen','Offen']);
   assert.deepEqual(windows.windowRows(windows.load(file),{'348403':{inputs:16,until:200}},100).map(x=>x.state),['Geschlossen','Unbekannt']);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Alexa-Galeriezustand folgt den bestätigten Ausgängen 1–10 und verwirft veraltete USB-Werte', () => {
    const state = (outputs, until=Date.now()+1000) => io.upperState({[io.second]:{outputs,until}});
    assert.equal(state(2048), 'off');
    assert.equal(state(2), 'mixed');
    assert.equal(state(2043), 'on');
    assert.equal(state(2043, Date.now()-1), 'unknown');
    assert.equal(io.upperState({}), 'unknown');
});
