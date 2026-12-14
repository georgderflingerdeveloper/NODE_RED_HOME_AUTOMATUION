import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openLedger} from '../nodes/sheep-ledger.cjs';
import stall from '../nodes/sheep-stall.cjs';
import water from '../nodes/sheep-water.cjs';
import levels from '../nodes/sheep-levels.cjs';
import {daily,periods,trend,dayBounds} from '../nodes/sheep-level-history.cjs';

test('Wiener Tagesgrenzen berücksichtigen beide Zeitumstellungen',()=>{
    assert.deepEqual(dayBounds('2026-03-29'),['2026-03-28T23:00:00.000Z','2026-03-29T22:00:00.000Z']);
    assert.deepEqual(dayBounds('2026-10-25'),['2026-10-24T22:00:00.000Z','2026-10-25T23:00:00.000Z']);
    for(const day of ['2026-02-29','2026-19-99','2026-12-01T04:00Z',['2026-12-01']])
        assert.throws(()=>dayBounds(day),/Datum/);
});

test('Keine Fortschreibung über unklare Bilder, Schätzungen, Zeitlücken oder nach dem letzten Bild',()=>{
    const point=(minute,level,source='Markierung')=>{
        const state={level,source};
        return {seen:new Date(minute*60000).toISOString(),feed:state,water:state};
    };
    const points=[point(0,'Voll'),point(20,'Voll'),point(45,'Voll'),point(48,'Unklar'),
        point(50,'Voll'),point(51,'Voll','Bildvergleich'),point(52,'Leer'),point(83,'Leer')];
    assert.deepEqual(periods(points,'feed').map(p=>p.frames),[3,1,1,1,1]);
    const water=periods(points,'water');
    assert.deepEqual(water.map(p=>p.frames),[2,1,1,1,1,1]);
    assert.equal(water[0].to,points[1].seen);
    assert.equal(water.at(-1).from,water.at(-1).to);
});

test('Strukturhinweise setzen sichtbare Bereiche und Lernbilder voraus',()=>{
    const refs=[{level:'Leer',sample:[2]},{level:'Voll',sample:[35]}];
    const hay={edges:.82,strong:.45,bars:.14};
    assert.equal(trend('Futterkrippe',hay,[60],refs),'Voll');
    assert.equal(trend('Futterkrippe',{...hay,bars:.52},[60],refs),undefined);
    assert.equal(trend('Futterkrippe',hay,null,refs),undefined);
    assert.equal(trend('Futterkrippe',hay,[60],refs.slice(1)),undefined);
    assert.equal(trend('Futterkrippe',{strong:0,edges:.06,bars:.28},[3],refs),'Leer');
    assert.equal(trend('Tränker',hay,[35],refs),undefined);
    assert.equal(trend('Tränker',null,[35],[refs[1]]),undefined);
    assert.equal(trend('Tränker',null,[35],[refs[1],{level:'Voll',sample:[37]}]),'Voll');
});

test('Verlauf nutzt alle Aufnahmezeiten, kürzt Serien, trennt Regionen und überträgt unveränderte Fotos nur einmal',t=>{
    const db=openLedger(':memory:'),cache=new DatabaseSync(':memory:');
    t.after(()=>{cache.close();db.close();});
    stall.initialize(db);
    cache.exec(`CREATE TABLE details_v1(digest TEXT PRIMARY KEY,areas TEXT,samples TEXT);
        CREATE TABLE counts_v1(digest TEXT PRIMARY KEY,result TEXT);
        CREATE TABLE level_crops_v1(digest TEXT PRIMARY KEY,areas TEXT,structure TEXT,feed BLOB,water BLOB)`);
    const add=db.prepare(`INSERT INTO stall_attempt(received,observed,status,digest,width,height,detected)
        VALUES('2026-01-02T03:00:00.000Z',?,'Bild',?,3840,2160,0)`);
    const positions=[['Futterkrippe',[.3,.1,.6,.35]],['Tränker',[.7,.6,.8,.8]]];
    const areas=JSON.stringify(positions.map(([k,r])=>[k,JSON.stringify(r),3840,2160]));
    function frame(id,time){
        const digest=String(id);
        add.run(time && new Date(time).toISOString(),digest);
        cache.prepare('INSERT INTO details_v1 VALUES(?,?,?)').run(digest,areas,'{"Futterkrippe":[3],"Tränker":[4]}');
        cache.prepare('INSERT INTO counts_v1 VALUES(?,?)').run(digest,'{"boxes":[]}');
        cache.prepare('INSERT INTO level_crops_v1 VALUES(?,?,?,?,?)').run(digest,areas,'null',Buffer.from([1]),Buffer.from([2]));
    }
    const now=Date.parse('2026-01-01T22:45:00Z');
    frame(1,'2026-01-01T04:01:00Z');
    frame(2,'2026-01-01T04:01:03Z');
    frame(3,'2026-01-01T03:59:59Z');
    frame(4,null);
    frame(5,'2026-01-01T22:50:00Z');
    frame(6,'2025-12-31T22:59:59Z');
    for(let i=0;i<165;i++)frame(7+i,Date.parse('2026-01-01T04:10:00Z')+i*60000);
    for(const [kind,roi] of positions)water.saveArea(db,{kind,frame:1,roi,version:0});
    const mark=(frame,kind,level,version=0)=>levels.mark(db,{frame,kind,level,version,areaVersion:1});
    const v=mark(1,'Futterkrippe','Leer');
    mark(1,'Tränker','Voll');mark(3,'Tränker','Voll');
    const data=daily(db,cache,{morning:'1'},now);
    assert.equal(data.total,167);
    assert.equal(data.points.length,166);
    assert.equal(data.points[0].id,1);
    assert.equal(data.points[0].feed.level,'Leer');
    assert.equal(data.points[0].water.level,'Voll');
    assert.equal(data.points[1].water.level,'Unklar');
    assert.equal(data.points[1].water.hint,'Voll');
    assert.equal(data.points[1].water.source,'Ähnlichkeit');
    assert.notEqual(data.images[1].feed,data.images[1].water);
    assert.equal(daily(db,cache,{},now).points[0].id,3);
    mark(1,'Futterkrippe','Unklar',v);
    const updated=daily(db,cache,{morning:'1',known:data.key},now);
    assert.equal(updated.images,undefined);
    assert.equal(updated.points[0].feed.level,'Unklar');
    assert.equal(updated.points[0].feed.hint,undefined);
    cache.exec("UPDATE level_crops_v1 SET feed=NULL,water=NULL WHERE digest='7'");
    assert.equal(daily(db,cache,{},now).damaged,1);
    water.saveArea(db,{frame:1,kind:'Futterkrippe',roi:[.3,.1,.5,.4],version:1});
    assert.equal(daily(db,cache,{},now).points.length,0);
    assert.equal(daily(db,null,{},now).points.length,0);
    assert.throws(()=>daily(db,cache,{day:'2026-01-02'},now),/keine Aufnahmen/);
});
