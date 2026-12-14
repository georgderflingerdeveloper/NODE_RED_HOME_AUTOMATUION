import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openLedger,save,summary,history} from '../nodes/sheep-ledger.cjs';

function fixture(t) {
    const db = openLedger(':memory:');
    t.after(()=>db.close());
    return {db,add:(kind,day,amount,extra)=>save(db,{kind,day,amount,request:randomUUID(),...extra})};
}

test('Zählung und datierte Veränderungen ergeben den aktuellen und historischen Bestand', t=>{
    const {db,add}=fixture(t);
    add('birth','2025-01-03',3);
    assert.equal(summary(db).count,null);
    add('census','2025-01-01',6);
    add('loss','2025-01-04',2);
    add('arrival','2025-01-02',4);
    add('departure','2025-01-02',1);
    assert.equal(summary(db,'2025-01-03').count,12);
    assert.equal(summary(db).count,10);
    add('census','2025-01-05',7);
    assert.equal(summary(db).count,7);
    assert.throws(()=>add('loss','2025-01-02',20),/negativ/);
    assert.equal(history(db).rows.length,6);
    assert.equal(summary(db,'2025-01-31').stats.find(s=>s.kind==='birth').amount,3);
});

test('Vorratsprognosen berücksichtigen Nachfüllungen, gleichdatierte Messungen und Rückdatierungen', t=>{
    const {db,add}=fixture(t);
    add('feed','2025-03-01',100);
    add('feed','2025-03-01',110);
    add('feed','2025-03-05',90);
    add('feedAdded','2025-03-03',20);
    add('feedAdded','2025-03-20',30);
    add('water','2025-03-01',10);
    add('water','2025-03-02',15);
    const s=summary(db,'2025-03-21');
    assert.equal(s.feed.rate,10);
    assert.equal(s.feed.estimate,20);
    assert.equal(s.feed.daysLeft,2);
    assert.equal(s.water.rate,undefined);
    assert.equal(summary(db,'2025-03-01').feed.rate,undefined);
});

test('Foto und Eingabe sind atomar, wiederholbare Übertragung und paginierter Verlauf',t=>{
    const {db,add}=fixture(t);
    const extras={note:'Weide Nord',request:randomUUID(),photo:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6x8AAAAASUVORK5CYII='};
    const id=add('pasture','2025-04-04',null,extras);
    assert.equal(add('pasture','2025-04-04',null,extras),id);
    assert.throws(()=>add('pasture','2025-04-04',null,{...extras,note:'Andere Weide'}),/ursprüngliche/);
    assert.equal(history(db).rows[0].hasPhoto,1);
    assert.equal(Buffer.from(db.prepare('SELECT bytes FROM photo').get().bytes).toString('base64'),extras.photo.split(',')[1]);
    for(let i=0;i<21;i++)add('water','2025-04-04',10);
    assert.equal(history(db,0,'water').more,true);
    assert.equal(history(db,1,'water').rows.length,1);
    for(const entry of [['census','2025-01-01',0.5],['water','2025-02-31',25],['water','2099-01-01',25],['parasites','2025-01-01',null],['loss','2025-01-01',0]])
        assert.throws(()=>add(...entry));
    assert.throws(()=>add('feed','2025-03-01',20,{photo:'data:image/png;base64,Zm9v'}),/Foto/);
});

test('Verhaltensmuster trennen Tiere und unterscheiden Beobachtungen von Beobachtungstagen',async t=>{
    const {observations}=await import('../nodes/sheep-ledger.cjs').then(m=>m.default);
    const {db,add}=fixture(t);
    const one={subject:'AT 77',behavior:'Frisst',clock:'08:15',request:randomUUID()};
    const id=add('observation','2025-03-01',null,one);
    assert.equal(add('observation','2025-03-01',null,one),id);
    assert.throws(()=>add('observation','2025-03-01',null,{...one,clock:'08:16'}),/ursprüngliche/);
    add('observation','2025-03-01',null,{...one,request:randomUUID(),clock:'17:45'});
    add('observation','2025-03-02',null,{...one,request:randomUUID(),subject:'at   77'});
    add('observation','2025-03-02',null,{subject:'AT 88',behavior:'Liegt'});
    const result=observations(db,'AT 77');
    assert.equal(result.subjects.length,2);
    assert.deepEqual({...result.patterns[0]},{behavior:'Frisst',records:3,days:2,firstDay:'2025-03-01',lastDay:'2025-03-02'});
    assert.equal(result.rows[1].clock,'17:45');
    assert.equal(history(db,0,'observation').rows.length,4);
    assert.throws(()=>add('observation','2025-03-01',null,{...one,subject:''}),/Tier/);
    assert.throws(()=>add('observation','2025-03-01',null,{...one,clock:'24:01'}),/Beobachtungszeit/);
});
