import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LoadControl, importWatts} from '../nodes/wallbox-control.cjs';
import register from '../nodes/home-automation-wallbox-control.js';

function connected() {
    const c=new LoadControl({stopped:false,cap:null,revision:0});
    c.box={state:4,error_code:0,limit_a:16};c.boxAt=10000;
    for(let t=0;t<=10000;t+=2000)c.meter(1000,t);
    c.decide(10000);return c;
}
test('Only valid live meter registers can grant charging headroom',()=>{
    assert.equal(importWatts([64536,0,0,0,0]),1000);
    assert.equal(importWatts([1000,0,0,0,0]),0);
    for(const value of [[],[32768,0,0,0,0],[0,0,0,0,32768],[null,0,0,0,0]])assert.equal(importWatts(value),null);
    const c=connected();assert.equal(c.target,10);
    c.decide(17000);assert.equal(c.target,0);
    c.meter(100,18000);c.decide(18000);assert.equal(c.target,0);
});
test('Cut back before 10 kW, latch the pause and enforce reserve on Overrule',()=>{
    const c=connected();c.box.state=6;
    c.meter(9250,12000);c.decide(12000);assert.equal(c.target,8);
    c.decide(13000);assert.equal(c.target,8);
    c.meter(9500,14000);c.decide(14000);assert.equal(c.target,0);assert.equal(c.cap,0);
    assert.throws(()=>c.action('overrule',0,14000));
    for(let t=16000;t<=28000;t+=2000)c.meter(1500,t);
    c.decide(28000);assert.equal(c.target,0);
    c.action('overrule',0,28000);assert.equal(c.target,9);
});
test('Manual stop persists, restart needs valid measurements and at least 6 A',()=>{
    const c=connected();c.action('stop',0,10000);assert.equal(c.target,0);
    const restored=new LoadControl({stopped:c.stopped,cap:c.cap,revision:1});
    restored.decide(11000);assert.equal(restored.reason,'Manuell gestoppt');
    assert.throws(()=>restored.action('start',1,11000));
    assert.throws(()=>c.action('start',1,10000));
    c.meter(6000,12000);assert.throws(()=>c.action('start',0,12000));
    assert.equal(c.stopped,true);
});
test('The node pairs the setpoint with offline pause, checks acknowledgements and retains stop across restart',async t=>{
    t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:100000});
    const dir=mkdtempSync(join(tmpdir(),'wallbox-test-')), writes=[],receives=[],routes={};
    const bus=new EventEmitter();
    Object.assign(bus,{isActive:()=>true,registerForModbus:()=>{},deregisterForModbus:(_,done)=>done()});
    // Node-RED dispatches custom events asynchronously and returns undefined from emit().
    bus.emit=(...args)=>{EventEmitter.prototype.emit.apply(bus,args);};
    const RED={nodes:{createNode:n=>{const events=new EventEmitter();n.on=events.on.bind(events);n.emit=events.emit.bind(events);
        n.send=m=>receives.push(m);n.status=()=>{};},registerType:(_,fn)=>RED.create=fn,getNode:()=>bus},
        httpNode:{get:(_,fn)=>routes.get=fn,post:(_,mw,fn)=>routes.post=fn},settings:{userDir:dir}};
    let damaged=false;
    const registers=[0,0,45,0];
    bus.on('readModbus',(m,ok)=>queueMicrotask(()=>ok({data:registers.slice()})));
    bus.on('writeModbus',(m,ok)=>{const p=m.payload;writes.push(p);
        assert.equal(p.fc,16);
        registers.splice(p.address-200,p.quantity,...p.value);
        queueMicrotask(()=>ok({address:damaged?999:p.address,length:p.quantity}));});
    const launch=()=>new RED.create({databasePath:'events.sqlite',server:'pce'});
    const response={set(){return this;},status(n){this.code=n;return this;},json(data){this.data=data;}};
    const view=()=>{routes.get({},response);return response.data;};
    const act=(action,confirmed=true)=>{response.code=200;routes.post({is:()=>true,headers:{},body:{action,confirmed,revision:view().revision}},response);return response.code;};
    const sample=(n,watts)=>{n.emit('input',{topic:'history/source/wallbox',payload:[4,0,16000,1,0,0,0,0,0,50,0]});
        n.emit('input',{payload:[65536-watts,0,0,0,0]});};
    const advance=async()=>{t.mock.timers.tick(1000);await new Promise(resolve=>setImmediate(resolve));};
    register(RED);let node=launch();
    try{
        for(let i=0;i<16;i++){sample(node,1000);await advance();}
        assert(writes.some(p=>p.address===200 && p.value[0]===42768 && p.value[1]===0));
        assert(writes.every(p=>[200,203].includes(p.address)));
        assert.equal(view().confirmed,10);
        assert.equal(act('stop',false),400);assert.equal(view().stopped,false);
        assert.equal(act('stop'),200);
        for(let i=0;i<4;i++)await advance();
        assert.equal(view().confirmed,0);
        node.emit('close',()=>{});node=launch();assert.equal(view().stopped,true);
        damaged=true;sample(node,11000);await advance();assert.equal(view().confirmed,null);
        assert.match(view().error,/quittiert/);assert.notEqual(act('start'),200);
        assert(receives.some(m=>m.payload.includes('10-kW-Grenze')));
        assert(view().events.some(e=>e.message.includes('Manueller Ladestopp')));
    }finally{node.emit('close',()=>{});rmSync(dir,{recursive:true,force:true});}
});
