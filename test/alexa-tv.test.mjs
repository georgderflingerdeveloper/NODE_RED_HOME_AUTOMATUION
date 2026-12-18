import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import lights from '../nodes/alexa-targets.cjs';
import io from '../nodes/living-room-io.cjs';
import tv from '../nodes/fire-tv.cjs';

const flow=new Map(JSON.parse(fs.readFileSync(new URL('../flows.json',import.meta.url))).map(n=>[n.id,n]));
test('Alle Alexa-Ziele nutzen vorhandene Steuerungen. Haus-Aus bleibt auch bei Wiederholung ein Befehl.',async()=>{
    const calls=[];
    const node=id=>{
        assert.ok(flow.has(id),id);
        return {receive:m=>calls.push([id,m]),operate:(...args)=>calls.push(['tv',args]),voiceGallery:(...args)=>calls.push(['effect',args]),
            overrideGallery:()=>calls.push(['manual-override']),
            voiceTimer:(target,start)=>calls.push([id,target,start]),
            context:()=>({get:()=>({devices:{relay:'online'},lastUpdate:Date.now()})})};
    };
    const settings={enabled:true,learnedId:9,scene1:'gallery',scene2:'house'};
    const deps={node,settings,allowed:()=>settings.enabled,setCircuit:(c,on)=>calls.push([c.key,on]),
        setRoom:(id,on)=>calls.push([id,on])};
    for(const [id,name] of lights.targets){
        assert.ok(name.length<=32,name);
        await lights.route(id,true,deps);
        await lights.route(id,false,deps);
    }
    calls.length=0;
    await lights.route('scene1',true,deps);await lights.route('house',false,deps);await lights.route('house',false,deps);
    assert.deepEqual(calls,[['effect',[true,9]],...Array(2).fill(['house_light_memory',{topic:'house/lights',payload:false}])]);
    calls.length=0;
    await lights.route('off-timer',true,deps);
    await lights.route('off-timer',false,deps);
    assert.deepEqual(calls,[
        ['house_light_memory','off-timer',true],
        ['house_light_memory','off-timer',false]
    ]);
    await lights.route('delay',false,deps);
    await lights.route('delay',true,deps);
    assert.deepEqual(calls.slice(2),[
        ['house_light_memory','delay',true],
        ['house_light_memory','delay',false]
    ]);
    await lights.route('tv-zib',true,deps);await lights.route('tv-zib',false,deps);
    assert.deepEqual(calls.at(-1),['tv',['play','zib']]);
    settings.enabled=false;
    await assert.rejects(lights.route('house',false,deps),/ausgeschaltet/);
    await assert.rejects(lights.route('off-timer',true,deps),/ausgeschaltet/);
    assert.equal(calls.length,5);
});
test('Alexa wartet unten auf den letzten Effektschritt und verwirft inzwischen abgebrochene Aufträge',async()=>{
    for (const cancel of [true,false]) {
        let finish, enabled=true;
        const sent=[];
        const pending=lights.route('living-down',true,{
            node:()=>({overrideGallery:()=>new Promise(resolve=>{finish=resolve;})}),
            allowed:()=>enabled,
            setCircuit:(c,on)=>sent.push([c.key,on])
        });
        assert.deepEqual(sent,[]);
        enabled=!cancel;
        finish();
        if(cancel) await assert.rejects(pending,/abgebrochen/);
        else await pending;
        assert.deepEqual(sent,cancel?[]:[['living/down',true]]);
    }
});
test('Licht Dreieck oben schaltet ausschließlich die beiden Balken im Westen',async()=>{
    const packets=[];
    assert.equal(lights.targets.get('living-top'),'Licht Dreieck oben');
    assert.equal(lights.targets.has('preoff'),false);
    const deps={
        allowed:()=>true,
        setCircuit:({key},on)=>io.switchLight(key.slice('living/'.length),on,(...packet)=>packets.push(packet))
    };
    for (const on of [true,false]) {
        await lights.route('living-top',on,deps);
        const suffix=on?'ON':'OFF';
        assert.deepEqual(packets.splice(0),[
            ['192.168.0.105',10000,'TURN-LIGHT-TRIANGLE-SMALL-WEST-'+suffix],
            ['192.168.0.104',10000,'TURN-PIEAST-LED-8-'+suffix]
        ]);
    }
    await assert.rejects(lights.route('living-top',true,{...deps,allowed:()=>false}),/ausgeschaltet/);
    assert.deepEqual(packets,[]);
});
test('Cube-Prüfung und getrennte Ein-/Aus-Tasten adressieren nur das zugeordnete Modell',async()=>{
    assert.throws(()=>tv.address('8.8.8.8'));
    assert.throws(()=>tv.address('192.168.1.999'));
    const calls=[];
    const cube=tv.cube('192.168.1.240',async(_cmd,args)=>{
        calls.push(args);
        return {stdout:args.at(-1).includes('getprop')?'AFTGAZL':''};
    });
    await cube.verify();await cube.power(true);await cube.power(false);
    assert.ok(calls.some(c=>c.at(-1).includes('KEYCODE_WAKEUP')));
    assert.ok(calls.some(c=>c.at(-1).includes('KEYCODE_SLEEP')));
    assert.ok(calls.every(c=>c.includes('192.168.1.240:5555')));
    await assert.rejects(tv.cube('192.168.1.240',async()=>({stdout:'Anderes Modell'})).verify(),/Modell/);
});
test('Favoriten akzeptieren nur App-Pakete und HTTPS-Links. ZIB folgt der aktuellen ORF-Ausgabe.',async()=>{
    assert.throws(()=>tv.favorite({id:'zib',name:'Test',type:'app',value:'bad; input keyevent 26'}));
    assert.throws(()=>tv.favorite({id:'zib',name:'Test',type:'link',value:'file:///etc/passwd'}));
    const item=tv.favorite({id:'zwei',name:'Film',type:'link',value:"https://example.org/movie?a=b&c=x'y"});
    const calls=[];
    const cube=tv.cube('192.168.1.240',async(_cmd,args)=>{calls.push(args.at(-1));return {stdout:'Status: ok'};});
    await cube.play(item);assert.match(calls.at(-1),/android\.intent\.action\.VIEW/);
    assert.match(calls.at(-1),/x'\\''y/);
    const request=async url=>url.startsWith('https://tv.orf.at')?
        {ok:true,text:async()=>'<h2 id="title-last-broadcast"></h2><div data-ppid="12345678-1234-1234-1234-123456789abc">'}:
        {ok:true,json:async()=>({episode:{id:'12345',title:'ZIB 1 vom Sonntag'}})};
    assert.equal(await tv.latestZib(request),'https://on.orf.at/video/12345/zib-1');
});

test('Cube-Suche verwendet nur Gerätebeschreibungen des antwortenden Geräts im jeweiligen Hausnetz', async()=>{
    const {descriptionUrl}=await import('../nodes/fire-tv-discovery.cjs');
    const packet=url=>Buffer.from('HTTP/1.1 200 OK\r\nLOCATION: '+url+'\r\nST: dial\r\n');
    const local='192.168.1.236', peer='192.168.1.123';
    assert.equal(descriptionUrl(packet('http://'+peer+':8009/desc'),peer,local).hostname,peer);
    assert.equal(descriptionUrl(packet('http://192.168.0.123/desc'),'192.168.0.123',local),undefined);
    assert.equal(descriptionUrl(packet('http://127.0.0.1/desc'),peer,local),undefined);
    assert.equal(descriptionUrl(packet('http://user@'+peer+'/desc'),peer,local),undefined);
});
test('Cube-Suche berücksichtigt beide Hausnetze, prüft Name und Modell und meldet Mehrdeutigkeit', async () => {
    const {findCube} = await import('../nodes/fire-tv-discovery.cjs');
    const interfaces = Object.fromEntries(['192.168.0.149','192.168.1.236','172.17.0.1'].map((address, i) =>
        ['netz' + i, [{address, family:'IPv4'}]]));
    const cubeIp = '192.168.0.124', otherIp = '192.168.1.50';
    const searched = [];
    async function search(address) {
        searched.push(address);
        const ip = address.startsWith('192.168.0.') ? cubeIp : otherIp;
        return new Map([[ip, ip]]);
    }
    function description(name, model) {
        return {ok:true, text:async () => '<friendlyName>' + name + '</friendlyName><modelName>' + model + '</modelName>'};
    }
    const match = description('Georgs Fire TV Cube', 'AFTGAZL');
    for (const other of [description('TV', 'AFTGAZL'), description('Georgs Fire TV Cube', 'Echo')]) {
        searched.length = 0;
        assert.equal(await findCube(interfaces, search, async ip => ip === cubeIp ? match : other), cubeIp);
        assert.deepEqual(searched.sort(), ['192.168.0.149', '192.168.1.236']);
    }
    await assert.rejects(findCube(interfaces, search, async () => match), /Mehrere/);
    const oneNetwork = async address => {
        if (address.startsWith('192.168.1.')) throw Error('Schnittstelle getrennt');
        return search(address);
    };
    assert.equal(await findCube(interfaces, oneNetwork, async () => match), cubeIp);
    await assert.rejects(findCube({}, search), /keine Verbindung/);
});
test('Cube meldet fehlende ADB-Freigabe und abgewiesenen Port getrennt', async()=>{
    const verify=result=>tv.cube('192.168.1.240',async()=>({stdout:result})).verify();
    await assert.rejects(verify('failed to authenticate'),/ADB-Freigabe/);
    await assert.rejects(verify('failed: Connection refused'),/abgewiesen/);
    await assert.rejects(verify('failed: No route to host'),/Keine ADB-Verbindung/);
});

test('Fernbedienungssperre meldet Schlafzustand, bestätigte Sperre und Freigabe vom Cube', async () => {
    const {EventEmitter} = await import('node:events');
    const {PassThrough} = await import('node:stream');
    const {createRemoteLock} = await import('../nodes/fire-tv-remote-lock.cjs');
    const child = Object.assign(new EventEmitter(), {
        stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough()
    });
    let args;
    const lock = createRemoteLock(() => {}, (_adb, command) => { args = command; return child; });
    try {
        assert.throws(() => lock.start('192.168.0.124', 0), /Minuten/);
        lock.start('192.168.0.124', 15);
        assert.equal(args.at(-1), '900');
        assert.equal(lock.state.phase, 'starting');
        child.stdout.write('WAITING\n');
        assert.equal(lock.state.phase, 'waiting');
        child.stdout.write('LOCKED\n');
        assert.equal(lock.state.phase, 'locked');
        assert.throws(() => lock.start('192.168.0.124', 60), /läuft bereits/);
        child.stdout.write('WAITING\nLOCKED\n');
        lock.release();
        assert.equal(lock.state.phase, 'releasing');
        assert.equal(child.stdin.read().toString(), 'release\n');
        child.stdout.write('RELEASED\n');
        child.emit('close', 0);
        assert.equal(lock.state.phase, 'free');
    } finally { lock.close(); }
});
