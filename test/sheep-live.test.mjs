import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as flush} from 'node:timers/promises';
import {createLive,inspectPlayer} from '../nodes/sheep-live.cjs';
import {runInNewContext} from 'node:vm';

test('Nur der laufende Stallkanal am Hub mit tatsächlich aktivem Nebenstream darf ein Bild liefern',()=>{
    let requested;
    const channel={name:'Stall',device:{name:'Hub'},lives:[{qualityMap:new Map([[0,0],[2,1]])}]};
    const player={playerKey:'live',availablePlayerChannels:[{channel,realisticChannelIndex:0}],
        streamType:0,actualStreamType:0,viewQuality:'high',changeQuality:key=>{requested=key;}};
    const cell={__vue__:player,querySelector:()=>({getBoundingClientRect:()=>({x:1,y:2,width:640,height:360})})};
    const device={innerText:'Hub'};
    const document={querySelector(s){
        if(s.includes('title="Hub"'))return {closest:()=>device};
        return s.includes('tab-link')?{innerText:'Live-Ansicht'}:cell;
    }};
    const state=()=>runInNewContext('('+inspectPlayer.toString()+')()',{document,devicePixelRatio:1,screenX:0,screenY:0}).state;
    assert.equal(state(),'quality');
    assert.equal(requested,2);
    player.actualStreamType=player.streamType=1;player.viewQuality='low';
    assert.equal(state(),'ready');
    device.innerText='Hub\nAutorisierung abgelaufen';
    assert.equal(state(),'expired');
    device.innerText='Hub';
    channel.name='Hof';assert.equal(state(),'connect');
    channel.name='Stall';player.playerKey='playback';assert.equal(state(),'connect');
    player.playerKey='live';channel.device.name='Zweiter Hub';assert.equal(state(),'connect');
});

test('Livebild versucht es weiter, teilt einen Leser und setzt nach Archivabruf und Standbild fort',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100000});
    const workers=[];
    let attempts=0,ready=false;
    const live=createLive('',{
        inspect:async()=>ready?{state:'ready',region:[1,2,640,360]}:{state:'connect'},
        connect:async()=>{attempts++;},
        open:()=>{
            const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){this.killed=true;}});
            workers.push(child);return child;
        }
    });
    t.after(()=>live.close());
    const client=()=>{
        const res=Object.assign(new EventEmitter(),{messages:[],set(){},flushHeaders(){},end(){},
            write(data){this.messages.push(data);}});
        live.subscribe(res);
        return res;
    };
    const a=client(),b=client();
    const tick=async ms=>{t.mock.timers.tick(ms);await flush();};
    await flush();
    for(let i=0;i<80;i++)await tick(15000);
    assert.ok(attempts>=80);
    ready=true;await tick(3000);
    assert.equal(workers.length,1);
    workers[0].stdout.write('/9j/frame1\n');
    assert.match(a.messages.at(-1),/frame1/);
    assert.match(b.messages.at(-1),/frame1/);
    live.setArchive(true);
    assert.ok(workers[0].killed);
    workers[0].stdout.write('/9j/archiv\n');
    await tick(30000);
    assert.ok(!a.messages.some(m=>m.includes('/9j/archiv')));
    live.setArchive(false);await flush();
    assert.equal(workers.length,2);
    workers[1].stdout.write('/9j/frame2\n');
    await tick(6000);
    assert.ok(workers[1].killed);
    await tick(3000);
    assert.equal(workers.length,3);
    b.emit('close');
    assert.ok(!workers[2].killed);
    a.emit('close');
    assert.ok(workers[2].killed);
    await tick(30000);
    assert.equal(workers.length,3);
});

test('Abgelaufene Hub-Sitzung wird mit Abstand erneuert, nur bei Zuschauern und außerhalb des Archivabrufs',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100000});
    const actions=[];
    const live=createLive('',{inspect:async()=>({state:'expired'}),manage:action=>actions.push(action)});
    t.after(()=>live.close());
    const client=Object.assign(new EventEmitter(),{set(){},flushHeaders(){},write(){},end(){}});
    const tick=async ms=>{t.mock.timers.tick(ms);await flush();};
    live.setArchive(true);
    live.subscribe(client);
    await tick(130000);
    assert.deepEqual(actions,[]);
    live.setArchive(false);
    await flush();
    await tick(115000);
    assert.deepEqual(actions,['restart']);
    await tick(5000);
    assert.deepEqual(actions,['restart','restart']);
    client.emit('close');
    await tick(130000);
    assert.equal(actions.length,2);
});

test('Standbild behält die Empfangszeit bei Wiederverbindung und Archivpause',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100000});
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){}});
    const live=createLive('',{inspect:async()=>({state:'ready',region:[1,2,640,360]}),open:()=>child});
    t.after(()=>live.close());
    function viewer(time){
        const res=Object.assign(new EventEmitter(),{messages:[],set(){},flushHeaders(){},end(){},
            write(data){this.messages.push(data);}});
        live.subscribe(res,()=>({id:42,seen:new Date(time).toISOString()}));
        return res;
    }
    const a=viewer(100);
    assert.match(a.messages.at(-1),/event: archive.*"id":42/s);
    await flush();
    child.stdout.write('/9j/original\n');
    assert.match(a.messages.at(-1),/id: 100000\nevent: image/);
    live.setArchive(true);
    a.emit('close');
    t.mock.timers.tick(60000);
    const b=viewer(100);
    assert.match(b.messages.at(-1),/id: 100000\nevent: still\ndata: \/9j\/original/);
    const newer=viewer(150000);
    assert.match(newer.messages.at(-1),/event: archive/);
});

test('Dashboard hält das letzte dekodierte Foto und den Zeitstempel bis zum nächsten gültigen Livebild',async()=>{
    const {readFileSync}=await import('node:fs');
    const page=readFileSync(new URL('../flow-src/flows/schafzucht--sheep_flow/templates/schafzucht.html',import.meta.url),'utf8');
    const script=page.slice(page.indexOf('    let stream,liveTimer'),page.indexOf('    scope.liveFullscreen='));
    const ui={page:'LiveAnsicht'},scope={stamp:value=>value,$evalAsync:fn=>fn?.(),stallImage:id=>'archive/'+id};
    let connection,tick,time=100000;
    const screen={parentElement:{getClientRects:()=>[1]}};
    const document={querySelector:()=>screen,addEventListener(){},removeEventListener(){}};
    class Source extends EventEmitter{
        constructor(){super();connection=this;}
        addEventListener(name,fn){this.on(name,fn);}
        close(){this.closed=true;}
    }
    class Image{
        set src(url){if(!url.includes('broken'))this.onload();}
    }
    runInNewContext(script+'\nstartLive();',{ui,scope,document,Image,EventSource:Source,base:'',Date:class extends Date{
        static now(){return time;}
    },setInterval:fn=>{tick=fn;},requestAnimationFrame:fn=>fn()});
    const frame=(value,when=time)=>connection.emit('image',{lastEventId:String(when),data:'/9j/'+value});
    connection.emit('archive',{data:JSON.stringify({id:42,seen:new Date(100).toISOString()})});
    assert.equal(screen.src,'archive/42');
    assert.equal(ui.streaming,false);
    frame('first');
    const src=screen.src,stamp=ui.liveStamp;
    assert.ok(ui.streaming);
    time+=3000;
    frame('broken');
    connection.emit('status',{data:'Archivabruf'});
    assert.equal(ui.streaming,false);
    assert.equal(screen.src,src);
    assert.equal(ui.liveStamp,stamp);
    connection.onerror();
    const old=connection;
    time+=3000;tick();
    assert.ok(old.closed);
    old.emit('image',{lastEventId:String(time),data:'/9j/stale'});
    connection.emit('still',{lastEventId:'100000',data:'/9j/first'});
    assert.equal(screen.src,src);
    assert.equal(ui.liveStamp,stamp);
    assert.equal(ui.streaming,false);
    frame('next');
    assert.ok(ui.streaming);
    assert.notEqual(ui.liveStamp,stamp);
    time+=7200;tick();
    assert.equal(ui.streaming,false);
    assert.match(screen.src,/next$/);
    assert.equal(ui.liveStamp,new Date(time-7200).toISOString());
    assert.match(page,/ng-show="ui.liveStamp"/);
});
