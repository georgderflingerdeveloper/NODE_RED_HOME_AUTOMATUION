import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {downloadedStarts} from '../nodes/sheep-hub-client.cjs';

test('Flüssig blockiert keinen HD-Abruf derselben Aufnahme, Klar wird nur einmal geladen',()=>{
    const day='20261212',start=day+'142933';
    const clip=stream=>'Hub-2-Stall-'+stream+'-'+start+'-'+day+'142935.mp4';
    const files=[clip(1),clip(0)+'.tmp',clip(0).replace('Stall','Hof'),clip(0).replace(day,'20261211')];
    assert.deepEqual(downloadedStarts(files,day,true),[]);
    assert.deepEqual(downloadedStarts(files,day,false),[start]);
    files.push(clip(0));
    assert.deepEqual(downloadedStarts(files,day,true),[start]);
});

test('Stallabruf startet nur konfiguriert, zu vollen zehn Minuten und ohne Überlappung', t=>{
    const require=createRequire(import.meta.url);
    const userDir=mkdtempSync(join(tmpdir(),'sheep-poll-'));
    t.after(()=>rmSync(userDir,{recursive:true,force:true}));
    const jobs=[];
    t.mock.method(require('node:child_process'),'execFile',(file,args,options,done)=>{
        const child={stdin:{on(){},end(data){child.config=JSON.parse(data);}},kill(){}};
        jobs.push({child,done});return child;
    });
    let construct;
    require('../nodes/home-automation-sheep.js')({
        settings:{userDir},httpNode:{get(){},post(){}},
        nodes:{registerType(name,fn){construct=fn;},createNode(){}}
    });
    function start(credentials) {
        const node=Object.assign(new EventEmitter(),{status(){},credentials});
        construct.call(node,{cameraOrigin:'http://192.168.9.1',switchWifi:true});
        return node;
    }
    t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.UTC(2026,11,8,12,8)});
    const waiting=start({});
    t.mock.timers.tick(120000);
    assert.equal(jobs.length,0);
    waiting.emit('close');
    const active=start({user:'fixture',password:randomUUID()});
    t.mock.timers.tick(599999);assert.equal(jobs.length,0);
    t.mock.timers.tick(1);assert.equal(jobs.length,1);
    assert.equal(jobs[0].child.config.switchWifi,true);
    t.mock.timers.tick(45000);jobs[0].done(null);
    t.mock.timers.tick(554999);assert.equal(jobs.length,1);
    t.mock.timers.tick(1);assert.equal(jobs.length,2);
    t.mock.timers.tick(600000);assert.equal(jobs.length,2);
    active.emit('close');jobs[1].done(null);
    t.mock.timers.tick(600000);assert.equal(jobs.length,2);
});

test('Freigabe wiederholt ohne Medien nach zwei Minuten und kehrt nach Empfang zum Zehnminutentakt zurück', t=>{
    const require=createRequire(import.meta.url), userDir=mkdtempSync(join(tmpdir(),'sheep-hub-poll-'));
    const previous=process.env.GEORG_STALL_REOLINK_HUB;
    process.env.GEORG_STALL_REOLINK_HUB='1';
    t.after(()=>{
        if(previous===undefined)delete process.env.GEORG_STALL_REOLINK_HUB;else process.env.GEORG_STALL_REOLINK_HUB=previous;
        rmSync(userDir,{recursive:true,force:true});
    });
    let construct;
    const runs=[],configs=[];
    t.mock.method(require('node:child_process'),'execFile',(file,args,options,done)=>{
        runs.push(done);return {stdin:{on(){},end(data){configs.push(JSON.parse(data));}},kill(){}};
    });
    // The node captures execFile at module load.
    delete require.cache[require.resolve('../nodes/home-automation-sheep.js')];
    require('../nodes/home-automation-sheep.js')({settings:{userDir},httpNode:{get(){},post(){}},
        nodes:{registerType(name,fn){construct=fn;},createNode(){}}});
    const node=Object.assign(new EventEmitter(),{status(){}});
    t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.UTC(2026,11,8,12,0)});
    construct.call(node,{});t.mock.timers.tick(5000);
    assert.equal(runs.length,1);
    t.mock.timers.tick(35000);assert.equal(runs.length,1);
    runs[0](null,'{"mediaComplete":false}');
    t.mock.timers.tick(119999);assert.equal(runs.length,1);
    t.mock.timers.tick(1);assert.equal(runs.length,2);
    runs[1](null,'{"mediaComplete":true}');
    t.mock.timers.tick(439999);assert.equal(runs.length,2);
    t.mock.timers.tick(1);assert.equal(runs.length,3);node.emit('close');
    assert.deepEqual(configs,Array(3).fill({hubClient:true,pollMinutes:10}));
});
