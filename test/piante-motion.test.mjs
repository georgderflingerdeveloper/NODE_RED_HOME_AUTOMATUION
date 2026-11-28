import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import register from '../nodes/home-automation-motion.js';

test('PIANTE zählt ausschließlich die fallende Flanke von 311893 an Eingang 3', () => {
    let Motion;
    const dir=mkdtempSync(path.join(tmpdir(),'ante-motion-'));
    const filter=path.join(dir,'filter');
    execFileSync('cc',['-std=c99','-Wall','-Werror','tools/piante/presence-filter.c','-o',filter]);
    const report=(bits,address='004',status='0:8')=>
        'ff 123 C Ii:1:'+address+':1 '+status+' 4 = '+bits+'000080';
    const reports=[report('00'),report('08'),report('00','005'),report('00','004','-2:8'),
        report('01'),report('00')].join('\n')+'\n';
    const input=path.join(dir,'usbmon.txt');
    writeFileSync(input,reports);
    const result=execFileSync(filter,['Ii:1:004:1',input],{encoding:'utf8'});
    assert.equal(result,'motion\n');
    const packet=execFileSync('python3',['-B','-c',
        "from presence import packet; print(packet('usb-test',1).decode())"],
        {cwd:'tools/piante',encoding:'utf8'});
    register({settings:{userDir:dir},nodes:{registerType(_,ctor){Motion=ctor;},createNode(node){
        const emitter=new EventEmitter();
        node.on=emitter.on.bind(emitter);node.emit=emitter.emit.bind(emitter);
    }}});
    const node=new Motion({detector:'DetectorPiAnte',databasePath:'test.sqlite'});
    function read(msg) {
        let result;
        node.emit('input',msg,m=>{result=m.payload;},err=>{if(err) throw err;});
        return result;
    }
    try {
        assert.equal(read({ip:'192.168.0.104',payload:packet}),undefined);
        const event={ip:'192.168.0.125',payload:packet};
        const data=read(event);
        assert.equal(data.bins.length,24);
        assert.equal(data.total,1);
        assert.match(data.reception.source,/311893.*Eingang 3/);
        assert.equal(read(event),undefined);
    } finally {node.emit('close');rmSync(dir,{recursive:true,force:true});}
});
