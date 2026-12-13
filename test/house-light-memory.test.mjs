import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import test from 'node:test';
import register from '../nodes/home-automation-house-lights.js';
import registerMotion from '../nodes/home-automation-motion.js';
import notices from '../nodes/dashboard-notices.cjs';
import io from '../nodes/living-room-io.cjs';
import pwm from '../nodes/light-output-http.cjs';

test('Haus-Aus merkt nur gemeldete Lichtkreise, auch über ein wiederholtes Aus und einen Neustart',async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'house-memory-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    let stops = 0;
    let eastOn = true, entryOn = true;
    const commands = [];
    t.mock.method(io,'sample',async side => side === 'east' ? {
        [io.first]:{until:Date.now()+10000,outputs:eastOn ? 1 : 0}
    } : {});
    t.mock.method(io,'switchLight',async (id,on) => commands.push({id,on}));
    t.mock.method(globalThis,'fetch',async () => {throw Error('offline');});
    t.mock.method(pwm,'readKidOutputs',async () => { throw Error('offline'); });
    const routes = {}, sent = [];
    let HouseLights;
    register({
        settings:{userDir:dir},
        httpNode:{get(url,handler){routes[url]=handler;}},
        nodes:{
            registerType(type,ctor){HouseLights=ctor;},
            createNode(node){node.on=(type,handler)=>{node[type]=handler;}; node.send=outputs=>sent.push(outputs);},
            getNode(id){if(id==='datenbank_history_store')return {stopGallery(){stops++;}};if(id==='vorraum_outputs')return {context:()=>({get:()=>({state:entryOn?'on':'off',validUntil:Date.now()+5000})})};}
        }
    });
    const node = new HouseLights({});
    const off = {topic:'house/lights',payload:false};
    await node.input({topic:'house/lights/restore'});
    assert.equal(sent.at(-1)[4].payload.available,false);
    await Promise.all([node.input(off),node.input(off)]);
    assert.equal(sent.filter(outputs=>outputs[0]).length,1);
    assert.deepEqual(sent.find(outputs=>outputs[0])[0],off);
    eastOn = entryOn = false;
    await node.input(off);
    node.close();
    const restarted = new HouseLights({});
    sent.length = 0;
    await restarted.input({topic:'house/lights/restore'});
    assert.deepEqual(commands,[{id:'down-1',on:true}]);
    assert.deepEqual(sent.filter(outputs=>outputs[1]).map(outputs=>outputs[1]),[{topic:'vorraum/set',payload:true}]);
    assert.ok(sent.every(outputs=>!outputs[0] && !outputs[2] && !outputs[3]));
    assert.equal(stops,2);
    restarted.close();
});

test('Verzögertes Haus-Aus läuft einmal über den bisherigen Schaltweg und ist widerrufbar',async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'house-delay-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
    t.mock.method(io,'sample',async () => ({}));
    t.mock.method(globalThis,'fetch',async () => {throw Error('offline');});
    t.mock.method(pwm,'readKidOutputs',async () => null);
    let HouseLights, stops = 0;
    const sent = [];
    register({
        settings:{userDir:dir},httpNode:{get(){}},
        nodes:{
            registerType(_type,ctor){HouseLights=ctor;},
            createNode(node){
                const events = new EventEmitter();
                node.emit = events.emit.bind(events);
                node.on = (type, handler) => {
                    if (type === 'input' || type === 'close') node[type] = handler;
                    else events.on(type,handler);
                };
                node.send = outputs => sent.push(outputs);
            },
            getNode(id){if(id==='datenbank_history_store')return {stopGallery(){stops++;}};}
        }
    });
    const node = new HouseLights({});
    const updates = [];
    node.on('off-timer',active => updates.push(active));
    const start = minutes => node.input({topic:'house/lights/delay',payload:minutes});
    const state = () => sent.at(-1)[4].payload;
    for(const bad of [0,11,1.5,'1']) {await start(bad);assert.equal(state().offAt,null);}
    await start(1);
    const first = state().offAt;
    assert.equal(first,61000);
    t.mock.timers.tick(59999);
    await start(10);
    await node.input({topic:'house/memory/read'});
    assert.equal(state().offAt,first);
    assert.equal(stops,0);
    t.mock.timers.tick(1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(stops,1);
    assert.deepEqual(sent.filter(o=>o[0]).map(o=>o[0]),[{topic:'house/lights',payload:false}]);
    assert.equal(state().offAt,null);
    await start(10);
    assert.equal(state().offAt,Date.now()+600000);
    await node.input({topic:'house/lights/cancel-delay'});
    assert.equal(state().offAt,null);
    await start(1);
    await node.input({topic:'house/lights',payload:true});
    assert.equal(state().offAt,null);
    await start(1);
    node.close();
    t.mock.timers.tick(600000);
    assert.equal(stops,1);
    assert.deepEqual(updates,[true,false,true,false,true,false,true,false]);
});

test('Wohnzimmer und Galerie haben Vorrang vor einem gleichzeitig oder früher gestarteten Haus-Aus',async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'house-room-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
    t.mock.method(globalThis,'fetch',async () => {throw Error('offline');});
    t.mock.method(pwm,'readKidOutputs',async () => null);
    let finishRead;
    t.mock.method(io,'sample',async side => side==='east' ?
        new Promise(resolve=>{finishRead=resolve;}) : {});
    let HouseLights, stops=0;
    const sent=[], logs=[];
    register({
        settings:{userDir:dir},httpNode:{get(){}},
        nodes:{
            registerType(_type,ctor){HouseLights=ctor;},
            createNode(node){
                const events=new EventEmitter();
                node.emit=events.emit.bind(events);
                node.on=events.on.bind(events);
                node.send=outputs=>{if(outputs[0])sent.push(outputs[0]);};
                node.log=message=>logs.push(message);
            },
            getNode(id){if(id==='datenbank_history_store')return {stopGallery(){stops++;}};}
        }
    });
    const house = new HouseLights({});
    const tick = async ms => {
        t.mock.timers.tick(ms);
        await new Promise(resolve=>setImmediate(resolve));
    };
    for (const [start,cancel] of [['off-timer','delay'],['delay','off-timer']]) {
        house.noteRoomLight('Matter lounge',true);
        await tick(11000);
        assert.throws(()=>house.voiceTimer(start,true),/nicht gestartet/);
        assert.equal(house.isOffTimerActive(),false);
        await tick(60000);
        house.voiceTimer(start,true);
        await tick(59999);
        house.noteRoomLight('Matter gallery',true);
        await tick(1);
        assert.equal(house.isOffTimerActive(),false);
        await tick(20000);
        house.voiceTimer(cancel,false);
        assert.throws(()=>house.voiceTimer(start,true),/nicht gestartet/);
        await tick(20000);
        house.voiceTimer(start,true);
        house.voiceTimer(cancel,false);
        await tick(60000);
        assert.equal(stops,0);
    }
    house.noteRoomLight('Matter lounge',false);
    await tick(7000);
    assert.throws(()=>house.voiceTimer('delay',true),/nicht gestartet/);
    await tick(60000);
    assert.equal(stops,0);
    house.voiceTimer('delay',true);
    await tick(7000);
    house.noteRoomLight('Matter lounge',false);
    await tick(60000);
    assert.equal(stops,0);
    house.voiceTimer('off-timer',true);
    await tick(60000);
    assert.equal(stops,1);
    assert.equal(house.isOffTimerActive(),true);
    house.noteRoomLight('Dashboard Wohnzimmer',true);
    finishRead({});
    await tick(1);
    assert.deepEqual(sent,[]);
    assert.equal(house.isOffTimerActive(),false);
    await tick(20000);
    house.voiceTimer('delay',true);
    await tick(60000);
    finishRead({});
    await tick(1);
    assert.deepEqual(sent,[{topic:'house/lights',payload:false}]);
    assert.equal(house.isOffTimerActive(),false);
    assert.ok(logs.some(line=>line.includes('Matter Alle Lichter verzögert') && line.includes('abgelaufen')));
    house.emit('close');
});

function setupMotionTimer(t) {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(),'house-motion-'));
    t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date(2026,11,13,10).getTime()});
    t.mock.method(io,'sample',async()=>({}));
    t.mock.method(globalThis,'fetch',async()=>{throw Error('offline');});
    t.mock.method(pwm,'readKidOutputs',async()=>null);
    const types = {}, nodes = {}, checks = [], commands = [], sounds = [], warnings = [], contacts = [], timers = [];
    t.mock.method(notices,'publisher',()=>event=>sounds.push(event.type));
    let state;
    const RED = {settings:{userDir},httpNode:{get(){}},nodes:{
        registerType(type,ctor){types[type]=ctor;},
        getNode:id=>nodes[id],
        createNode(node){
            const events = new EventEmitter();
            node.on = events.on.bind(events);
            node.emit = events.emit.bind(events);
            node.warn = message=>warnings.push(message);
            node.send = outputs=>{
                if (outputs[0]) commands.push(outputs[0]);
                if (outputs[4]) state = outputs[4].payload;
            };
        }
    }};
    register(RED);
    registerMotion(RED);
    const house = nodes.house_light_memory = new types['home-automation-house-lights']({});
    house.on('off-warning',value=>contacts.push(value));
    house.on('off-timer',value=>timers.push(value));
    const gallery = nodes.datenbank_history_store = {stopGallery:t.mock.fn()};
    nodes.presence_east_read = {receive:msg=>checks.push(msg)};
    const sensors = new Map();
    function sensor(detector,msg) {
        if (!sensors.has(detector)) sensors.set(detector,new types['home-automation-motion']({detector,databasePath:'test.sqlite'}));
        sensors.get(detector).emit('input',msg,()=>{},error=>assert.ifError(error));
    }
    const packet = (detector,ip,seq,time=Date.now())=>sensor(detector,{ip,payload:JSON.stringify({
        v:1,detector,kind:'motion',state:'Active',boot:'test',seq,ts:new Date(time).toISOString()
    })});
    const tick = async ms=>{
        t.mock.timers.tick(ms);
        await new Promise(resolve=>setImmediate(resolve));
    };
    t.after(()=>{
        house.emit('close');
        for(const node of sensors.values()) node.emit('close');
        fs.rmSync(userDir,{recursive:true,force:true});
    });
    return {house,checks,commands,sounds,warnings,contacts,timers,gallery,sensor,packet,tick,state:()=>state,
        start:minutes=>house.emit('input',{topic:'house/lights/delay',payload:minutes}),
        cancel:()=>house.emit('input',{topic:'house/lights/cancel-delay'}),
        respond:(check,payload='')=>sensor('DetectorPiEast',{...check,payload,rc:{code:0}})};
}

test('Jede frische Bewegung verlängert um die gewählten Minuten, der Originaltermin schaltet nicht mehr',async t=>{
    const r=setupMotionTimer(t);
    const start=Date.now();
    r.start(3);
    await r.tick(169999);
    assert.deepEqual(r.sounds,[]);
    r.packet('DetectorEntryRoom','192.168.0.190',1,start-1);
    r.sensor('DetectorEntryRoom',{topic:'presence/refresh'});
    assert.equal(r.state().offAt,start+180000);
    r.packet('DetectorEntryRoom','192.168.0.190',2);
    assert.equal(r.state().offAt,Date.now()+180000);
    await r.tick(120000);
    r.packet('DetectorPiAnte','192.168.0.125',3);
    const deadline=Date.now()+180000;
    await r.tick(10000);
    r.packet('DetectorPiAnte','192.168.0.125',3);
    r.packet('DetectorEntryRoom','192.168.0.190',4,start+100);
    assert.equal(r.state().offAt,deadline);
    const west=payload=>r.sensor('DetectorPiWest',{ip:'192.168.0.105',payload});
    west('1_5_True'); west('2_5_False'); west('3_1_True');
    assert.equal(r.state().offAt,deadline);
    west('4_5_True');
    assert.equal(r.state().offAt,Date.now()+180000);
    await r.tick(170000);
    assert.deepEqual(r.sounds,['house-off-warning']);
    await r.tick(9999);
    r.packet('DetectorPiEast','192.168.0.104',5);
    assert.equal(r.state().motionAt,Date.now());
    assert.equal(r.state().offAt,Date.now()+180000);
    assert.deepEqual(r.contacts,[true,false]);
    await r.tick(180000);
    assert.equal(r.checks.length,1);
    assert.equal(r.gallery.stopGallery.mock.callCount(),0);
    r.respond(r.checks[0]);
    await r.tick(1);
    assert.deepEqual(r.timers,[true,false]);
    assert.deepEqual(r.contacts,[true,false,true,false]);
    assert.equal(r.sounds.length,2);
    assert.deepEqual(r.commands,[{topic:'house/lights',payload:false}]);
    assert.equal(r.state().offAt,null);
});

test('Ost-Protokoll verlängert einen Alexa-Timer nach Ereigniszeit, auch bei der Abschlussprüfung',async t=>{
    const r=setupMotionTimer(t);
    r.house.voiceTimer('off-timer',true);
    const start=Date.now();
    const log=['True','False','True','False','True'].map((state,index)=>
        '13122026_10h00m'+[10,12,15,54,57][index]+'s000ms Device digital input  (5)  is: '+state).join('\n');
    await r.tick(60000);
    assert.equal(r.state().checkingMotion,true);
    r.sensor('DetectorPiEast',{topic:'presence/east-log',payload:''});
    assert.equal(r.state().checkingMotion,true);
    r.respond(r.checks[0],log);
    assert.equal(r.state().offAt,start+117000);
    assert.deepEqual(r.contacts,[true,false]);
    r.house.noteRoomLight('Matter lounge',false);
    await r.tick(56999);
    assert.equal(r.commands.length,0);
    await r.tick(1);
    r.respond(r.checks[0],log);
    assert.equal(r.gallery.stopGallery.mock.callCount(),0);
    r.respond(r.checks[1],log);
    await r.tick(1);
    assert.equal(r.commands.length,1);
    assert.equal(r.state().offAt,null);
});

test('Neue Bewegung während Galeriestopp und Lesevorgang verwirft jeweils das ausstehende Haus-Aus',async t=>{
    const r=setupMotionTimer(t);
    let resume;
    r.gallery.stopGallery.mock.mockImplementationOnce(()=>new Promise(resolve=>{resume=resolve;}));
    r.start(1);
    for (let seq=1; seq<=2; seq++) {
        if (seq===2) io.sample.mock.mockImplementationOnce(()=>new Promise(resolve=>{resume=resolve;}));
        await r.tick(60000);
        r.respond(r.checks.at(-1));
        await r.tick(1);
        assert.equal(r.state().busy,true);
        r.packet('DetectorPiAnte','192.168.0.125',seq);
        assert.equal(r.house.isOffWarningActive(),false);
        resume({});
        await r.tick(0);
        assert.equal(r.state().busy,false);
        assert.equal(r.state().offAt,Date.now()+60000);
        assert.deepEqual(r.commands,[]);
    }
    await r.tick(60000);
    r.respond(r.checks.at(-1));
    await r.tick(1);
    assert.equal(r.commands.length,1);
});

test('Testton schaltet nichts, Abbruch, erneutes Ein und Schließen entwerten alte Vorwarnungen',async t=>{
    const r=setupMotionTimer(t);
    assert.equal(r.house.testOffWarning(),true);
    assert.equal(r.house.testOffWarning(),false);
    await r.tick(10000);
    assert.deepEqual(r.contacts,[true,false]);
    assert.deepEqual(r.timers,[]);
    r.start(1);
    assert.equal(r.house.testOffWarning(),false);
    await r.tick(60000);
    r.cancel();
    r.respond(r.checks[0]);
    r.start(1);
    await r.tick(50000);
    r.house.noteRoomLight('Matter living-top',true);
    r.start(1);
    await r.tick(50000);
    r.house.emit('close');
    await r.tick(100000);
    assert.deepEqual(r.contacts,[true,false,true,false,true,false,true,false]);
    assert.equal(r.sounds.length,4);
    assert.equal(r.checks.length,1);
    assert.deepEqual(r.commands,[]);
});

test('Fehlende Ost-Antwort blockiert den Timer nicht und eine späte Antwort schaltet kein zweites Mal',async t=>{
    const r=setupMotionTimer(t);
    r.house.voiceTimer('delay',true);
    await r.tick(60000);
    await r.tick(10000);
    assert.match(r.warnings[0],/PIEAST/);
    r.respond(r.checks[0]);
    await r.tick(1);
    assert.equal(r.commands.length,1);
    assert.equal(r.house.isOffWarningActive(),false);
});
