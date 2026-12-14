import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openLedger,summary} from '../nodes/sheep-ledger.cjs';
import waterTools from '../nodes/sheep-water.cjs';
import {autoCount,initialize,animal,changeAnimalStatus,review,frame,overview,lambChecks,portraits} from '../nodes/sheep-stall.cjs';

function fixture(t) {
    const db=openLedger(':memory:');
    t.after(()=>db.close());
    initialize(db);
    return db;
}
const profile=(name,extra={})=>({public_id:randomUUID(),name,tag:'',horns:'',born:'',version:0,...extra});

test('Ohrmarken ergänzen bestehende Tiere, parallele Änderungen und Abstammungskreise werden erkannt',t=>{
    const db=fixture(t), parent=profile('Mutter'), lamb=profile('Lamm');
    const mother=animal(db,parent);
    const child=animal(db,{...lamb,mother_id:mother,born:'2026-03-01'});
    const tagged={...parent,tag:'At 0007',version:1};
    assert.equal(animal(db,tagged),mother);
    assert.equal(animal(db,tagged),mother);
    assert.throws(()=>animal(db,{...tagged,name:'Andere Änderung'}),/inzwischen/);
    assert.throws(()=>animal(db,{...parent,version:2,mother_id:child}),/Abstammungskreis/);
    assert.throws(()=>animal(db,{...parent,version:2,born:'2026-06-01'}),/Lämmer/);
    assert.throws(()=>animal(db,{...lamb,version:1,tag:'AT0007'}),/Ohrmarke/);
    assert.equal(overview(db,999).animals[1].mother_id,mother);
    assert.equal(summary(db).count,null);
});

test('Sichtungen bleiben prüfbar, Korrekturen und Wiederholungen zählen pro Bild nur einmal',t=>{
    const db=fixture(t), id=animal(db,profile('Locke'));
    db.prepare('INSERT INTO stall_attempt(received,status,digest,detected) VALUES(?,?,?,?)').run(new Date().toISOString(),'Ausgewertet','foto',1);
    db.prepare('INSERT INTO stall_detection(frame,slot,score,box) VALUES(1,1,.7,?)').run('[0,0,1,1]');
    const first={frame:1, slot:1, animal:id, version:0, verdict:'Schaf', horns:'links gebogen',feed:'Am Futterplatz',roi:[.1,.1,.4,.4]};
    const one=review(db,first);
    assert.equal(review(db,first),one);
    assert.throws(()=>review(db,{...first,slot:2}),/bereits zugeordnet/);
    assert.throws(()=>review(db,{...first,roi:[1,0,0,1]}),/Hornbereich/);
    assert.throws(()=>review(db,{...first,feed:'Unklar'}),/inzwischen/);
    review(db,{...first,version:one,feed:'Vom Futterplatz verdrängt'});
    review(db,{...first,slot:2,roi:null,animal:null});
    assert.equal(frame(db,1).reviews.length,2);
    assert.deepEqual(frame(db,1).reviews[0].roi,first.roi);
    assert.equal(db.prepare('SELECT count(*) AS n FROM stall_review').get().n,3);
    assert.equal(db.prepare('SELECT revision FROM stall_version').get().revision,5);
    assert.equal(summary(db).count,null);
});

test('Tränkerreferenz, Beobachtungszeit und korrigierte Trinkbeobachtung bleiben nachvollziehbar', t=>{
    const db=fixture(t);
    const water=waterTools;
    const old='2026-01-03T08:30:00.000Z';
    db.prepare('INSERT INTO stall_attempt(received,status,digest,width,height) VALUES(?,?,?,?,?)').run(old,'Ausgewertet','test',640,480);
    const ref={frame:1,version:0,roi:[.1,.2,.3,.4],level:'Niedrig oder leer'};
    assert.equal(water.reference(db,ref),water.reference(db,ref));
    assert.throws(()=>water.reference(db,{...ref,level:'Wasser sichtbar'}),/geändert/);
    let status=water.overview(db);
    assert.ok(status.stale);
    assert.equal(status.lastLow.observed,old);
    const data={frame:1,slot:1,animal:null,version:0,verdict:'Schaf',feed:'Unklar',horns:'',drink:'Trinken sichtbar'};
    const version=review(db,data);
    assert.equal(water.overview(db).drink.drink,'Trinken sichtbar');
    review(db,{...data,version,drink:'Unklar'});
    assert.equal(water.overview(db).drink,null);
});

test('Tränker lernen zeigt Quellzeit, bestätigt hochgeladene Festansicht ausdrücklich und trennt sie vom Onlinestatus',t=>{
    const db=fixture(t);
    const time=new Date().toISOString();
    db.prepare("INSERT INTO stall_attempt(received,status,digest,width,height,source) VALUES(?,'Ausgewertet','lern',200,160,'Lernbild')").run(time);
    db.prepare('INSERT INTO stall_learning_image VALUES(1,?)').run(time);
    assert.equal(waterTools.learning(db,999,false).images[0].level,null);
    assert.equal(waterTools.learning(db,999,true).images.length,0);
    const ref={frame:1,version:0,roi:[.1,.1,.5,.5],level:'Wasser sichtbar'};
    assert.throws(()=>waterTools.reference(db,ref),/Kamerabild/);
    waterTools.reference(db,{...ref,fixedView:true});
    assert.equal(waterTools.learning(db,999,true).images[0].level,ref.level);
    assert.equal(waterTools.cameraStatus(db).state,'unknown');
    const event=db.prepare('INSERT INTO stall_attempt(received,status,reason,source) VALUES(?,?,?,?)');
    event.run(time,'UID-Anmeldung abgewiesen (401)','','Fernzugriff');
    assert.equal(waterTools.cameraStatus(db).state,'denied');
    event.run(time,'Online','Direkte Geräteanmeldung erfolgreich.','Kamerastatus');
    assert.equal(waterTools.cameraStatus(db).state,'online');
    assert.equal(waterTools.cameraStatus(db,Date.parse(time)+21*60000).state,'unknown');
});

test('Bildmenü speichert beide Bereiche unabhängig und schützt konkurrierende Markierungen',t=>{
    const db=fixture(t);
    db.prepare("INSERT INTO stall_attempt(received,status,digest,width,height) VALUES(?,'Bild','test',640,360)").run(new Date().toISOString());
    const area={frame:1,kind:'Tränker',roi:[.1,.2,.3,.4],version:0};
    assert.equal(waterTools.saveArea(db,area),1);
    assert.equal(waterTools.saveArea(db,area),1);
    waterTools.saveArea(db,{...area,kind:'Futterkrippe'});
    assert.throws(()=>waterTools.saveArea(db,{...area,roi:[.2,.3,.4,.5]}),/geändert/);
    assert.equal(frame(db,1).areas.length,2);
    assert.deepEqual(waterTools.learning(db,999,false).images[0].areas,frame(db,1).areas);
    assert.equal(waterTools.overview(db).last,null);
});

test('Futterwarnung erfordert eine durchgehende Folge erfolgloser Beobachtungen desselben Lamms',t=>{
    const db=fixture(t), id=animal(db,profile('',{feed_hours:6})), now=Date.now();
    const ago=n=>new Date(now-n*3600000).toISOString();
    db.prepare('UPDATE stall_animal SET feed_since=?,version=version+1 WHERE id=?').run(ago(12),id);
    const check=()=>lambChecks(db,now)[0];
    assert.equal(check().warning,false);
    function observe(n,feed){
        const index=Number(db.prepare("INSERT INTO stall_attempt(received,observed,status,digest,width,height) VALUES(?,?,'Bild',?,640,360)").run(ago(0),ago(n),'d'+n).lastInsertRowid);
        return review(db,{frame:index,slot:1,animal:id,version:0,feed,verdict:'Schaf',horns:''});
    }
    for(const n of [7,6,5,4])observe(n,'Futter angeboten, frisst nicht');
    assert.equal(check().warning,false);
    observe(1,'Vom Futterplatz verdrängt');
    assert.equal(check().warning,false);
    for(const n of [3,2])observe(n,'Vom Futterplatz verdrängt');
    assert.equal(check().warning,true);
    assert.deepEqual(overview(db,999).lambChecks,[]);
    observe(.5,'Futteraufnahme sichtbar');
    assert.equal(check().warning,false);
});

test('Nachfluss braucht wiederholte Video-Beobachtungen und verfällt bei fehlender Abdeckung',t=>{
    const db=fixture(t), now=Date.now(), ago=n=>new Date(now-60000*n).toISOString();
    const vision={level:'Unklar',observed:ago(2)};
    const drink='Trinken und Nachfluss im Video sichtbar';
    for(const n of [20,2]){
        const id=Number(db.prepare("INSERT INTO stall_attempt(received,observed,status,digest,width,height) VALUES(?,?,'Bild',?,640,360)").run(ago(n),ago(n),'d'+n).lastInsertRowid);
        const row={frame:id,slot:1,version:0,feed:'Unklar',drink,verdict:'Schaf',horns:''};
        assert.throws(()=>review(db,row),/Videos/);
        db.prepare("INSERT INTO stall_clip(id,recording,name,started,digest,format) VALUES(?,?, 'Stall',?,?,'mp4')").run(id,'v'+n,ago(n),'c'+n);
        db.prepare('INSERT INTO stall_clip_sample VALUES(?,0,?)').run(id,id);
        review(db,row);
        assert.equal(waterTools.supply(db,vision,now).warning,n===20);
    }
    assert.equal(waterTools.supply(db,vision,now+21*60000).warning,true);
    assert.equal(waterTools.supply(db,{...vision,level:'Niedrig oder leer'},now).warning,true);
});

test('Einzelfoto vergibt eine stabile Stallnummer, Bestand und siebentägiges Lernen bleiben getrennt',async t=>{
    const {default:identity}=await import('../nodes/sheep-identity.cjs'),db=fixture(t);
    const stamp=new Date().toISOString();
    db.prepare("INSERT INTO stall_attempt(received,status,digest,width,height,source) VALUES(?,'Bild','ref',640,360,'Vergleichsfoto')").run(stamp);
    const ref={animal:null,key:randomUUID(),roi:[.1,.1,.4,.5]};
    const initial=identity.attach(db,1,ref);
    assert.deepEqual(identity.attach(db,1,ref),initial);
    assert.equal(identity.training(db).pictured,1);
    assert.equal(identity.training(db).complete,false);
    identity.confirmRoster(db,{animals:[initial.animal]});
    const state=identity.training(db);
    assert.ok(state.learning && state.complete);
    assert.equal(Date.parse(state.ends)-Date.parse(state.started),7*86400000);
    assert.equal(identity.training(db,Date.parse(state.ends)).learning,false);
    assert.throws(()=>identity.attach(db,1,{...ref,key:randomUUID()}),/bereits/);
    animal(db,profile('Weiteres Tier'));
    assert.equal(identity.training(db).complete,false);
});

test('Letzte Kameramarkierung bleibt nach Migration und Neustart auf Stand- und Videobildern fest',t=>{
    const db=fixture(t);
    const insert=db.prepare("INSERT INTO stall_attempt(received,status,digest,width,height,source) VALUES('2026-12-08','Bild',?,?,?,?)");
    for(const [key,w,h,source] of [['1',640,360,'Videobild'],['2',640,360,'Reolink'],['3',1280,720,'Videobild'],['4',640,360,'Handy'],['5',640,480,'Reolink']])insert.run(key,w,h,source);
    const a=[.1,.2,.3,.4],b=[.80,.72,.86,.81],c=[.81,.73,.87,.82];
    const legacy=db.prepare("INSERT INTO stall_area VALUES(?,'Tränker',?,1)");
    legacy.run(1,JSON.stringify(a));legacy.run(2,JSON.stringify(b));legacy.run(4,JSON.stringify(a));
    waterTools.initialize(db);
    const read=id=>waterTools.areas(db,id);
    assert.deepEqual(read(3)[0].roi,b);assert.equal(read(3)[0].fixed,1);
    assert.equal(waterTools.saveArea(db,{frame:3,kind:'Tränker',roi:c,version:1}),2);
    waterTools.initialize(db);
    assert.deepEqual(read(1)[0].roi,c);assert.deepEqual(read(2)[0].roi,c);
    assert.equal(read(4)[0].fixed,0);assert.deepEqual(read(4)[0].roi,a);
    assert.deepEqual(read(5),[]);
    assert.throws(()=>waterTools.saveArea(db,{frame:2,kind:'Tränker',roi:b,version:1}),/geändert/);
    const list=waterTools.learning(db,999,false).images;
    assert.deepEqual(list.find(im=>im.id===3).areas,read(3));
});

test('Einzelvorschau, Beschreibung und Stallnummer gehören zur selben versionierten Sichtung',t=>{
    const db=fixture(t), key=randomUUID();
    db.prepare("INSERT INTO stall_attempt(received,status,digest,width,height) VALUES('2026-12-09','Bild','foto',640,360)").run();
    const box=[.1,.2,.3,.8];
    db.prepare("INSERT INTO stall_detection(frame,slot,box,score,appearance) VALUES(1,1,?,.82,'Ausschnittmitte hell.')").run(JSON.stringify(box));
    const input={frame:1,slot:1,version:0,newAnimalKey:key,description:'Helle Stirn',horns:'',verdict:'Schaf',feed:'Unklar'};
    const version=review(db,input);
    assert.equal(review(db,input),version);
    const id=frame(db,1).reviews[0].animal;
    assert.equal(portraits(db,id)[0].description,input.description);
    assert.deepEqual(portraits(db,id)[0].box,box);
    assert.throws(()=>review(db,{...input,newAnimalKey:randomUUID()}),/inzwischen/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM stall_animal').get().n,1);
    const manual={...input,slot:2,newAnimalKey:randomUUID(),body_box:[.4,.1,.9,.7]};
    review(db,manual);
    assert.deepEqual(portraits(db,frame(db,1).reviews[1].animal)[0].box,manual.body_box);
    review(db,{...input,version,newAnimalKey:null,animal:null,verdict:'Fehlalarm',description:''});
    assert.deepEqual(portraits(db,id),[]);
});

test('Papierkorb erhält Ohrmarke, Abstammung und Bilder, sperrt neue Zuordnungen und veraltete Änderungen',async t=>{
    const {default:identity}=await import('../nodes/sheep-identity.cjs');
    const db=fixture(t);
    const mother=profile('Wolke',{tag:'AT 77',feed_hours:6});
    const id=animal(db,mother);
    const lamb=profile('Lamm',{mother_id:id});
    const child=animal(db,lamb);
    db.exec("INSERT INTO stall_attempt(received,status,digest,width,height) VALUES('2026-01-01','Bild','ref',640,360)");
    const ref={animal:id,roi:[.1,.1,.4,.5]};
    identity.attach(db,1,ref);
    const remove={public_id:mother.public_id,version:1,action:'delete'};
    assert.throws(()=>changeAnimalStatus(db,{...remove,action:'other'}),/Ungültige/);
    const revision=()=>db.prepare('SELECT revision FROM stall_version').get().revision;
    const before=revision();
    assert.equal(changeAnimalStatus(db,remove),id);
    assert.equal(changeAnimalStatus(db,remove),id);
    assert.equal(revision(),before+1);
    initialize(db);
    const state=overview(db,999);
    assert.deepEqual(state.training.roster,[child]);
    assert.deepEqual(state.animals.map(a=>a.id),[child]);
    assert.equal(state.trash[0].id,id);
    assert.equal(lambChecks(db).length,0);
    assert.equal(frame(db,1).reviews[0].animal,id);
    assert.throws(()=>identity.attach(db,1,ref),/aktive/);
    assert.throws(()=>review(db,{frame:1,slot:2,version:0,feed:'Unklar',verdict:'Schaf',animal:id,horns:''}),/nicht gefunden/);
    assert.throws(()=>animal(db,{...mother,version:1}),/Papierkorb/);
    assert.throws(()=>animal(db,profile('Doppelt',{tag:'at77'})),/Papierkorb/);
    assert.throws(()=>animal(db,profile('Weiteres Lamm',{mother_id:id})),/Muttertier/);
    animal(db,{...lamb,version:1,name:'Pünktchen'});
    assert.throws(()=>changeAnimalStatus(db,{...remove,action:'restore'}),/inzwischen/);
    const restore={...remove,version:2,action:'restore'};
    assert.equal(changeAnimalStatus(db,restore),id);
    assert.equal(changeAnimalStatus(db,restore),id);
    assert.throws(()=>changeAnimalStatus(db,remove),/inzwischen/);
    assert.deepEqual(overview(db,999).training.roster,[id,child]);
    assert.equal(overview(db,999).animals[1].mother_id,id);
    assert.equal(identity.training(db).pictured,1);
    assert.equal(lambChecks(db).length,1);
    assert.deepEqual(db.prepare('SELECT deleted_at FROM stall_animal_history WHERE animal=? ORDER BY version').all(id)
        .map(row=>Boolean(row.deleted_at)),[false,true,false]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

const countPeriod={from:'2026-02-01T00:00:00.000Z',to:'2026-02-06T00:00:00.000Z'};

test('Autozählung trennt leere Bilder, fehlende Analyse und aktive Karten vom Herdenstand',t=>{
    const db=fixture(t);
    const removed=profile('Im Papierkorb');
    animal(db,removed);
    animal(db,profile('Aktiv'));
    changeAnimalStatus(db,{public_id:removed.public_id,version:1,action:'delete'});
    const insert=db.prepare('INSERT INTO stall_attempt(source,received,status,digest,detected) VALUES(?,?,?,?,?)');
    insert.run('Vergleichsfoto','2026-02-05','Bild','ref',1);
    insert.run('Lernbild','2026-02-05','Bild','training',2);
    insert.run('Reolink','2026-02-04','Analyse ausstehend','open',null);
    const empty=autoCount(db,countPeriod);
    assert.equal(empty.registered,1);
    assert.equal(empty.frames,0);
    assert.equal(empty.picture,null);
    insert.run('Reolink','2026-02-03','Ausgewertet','empty',0);
    const result=autoCount(db,countPeriod);
    assert.equal(result.frames,1);
    assert.equal(result.estimatedCount,null);
    assert.equal(result.latest.count,null);
    assert.equal(summary(db).count,null);
});

test('Autozählung berücksichtigt nur die letzte Korrektur je Bildnummer',t=>{
    const db=fixture(t);
    const insert=db.prepare("INSERT INTO stall_attempt(source,received,observed,status,digest,detected) VALUES('Videobild',?,?,'Ausgewertet',?,?)");
    insert.run('2026-02-03','2026-02-02','new',3);
    insert.run('2026-02-04','2026-02-01','late',0);
    const hit=db.prepare("INSERT INTO stall_detection(frame,slot,score,box) VALUES(1,?,.7,?)");
    for(const slot of [1,2,3])hit.run(slot,JSON.stringify([slot*.2,.6,slot*.2+.18,.9]));
    const sighting={frame:1,slot:1,version:0,feed:'Unklar',horns:'',verdict:'Schaf'};
    const version=review(db,sighting);
    review(db,{...sighting,version,verdict:'Fehlalarm'});
    review(db,{...sighting,slot:2});
    const box=[.1,.1,.4,.5];
    review(db,{...sighting,slot:4,body_box:box});
    const before=db.prepare('SELECT revision FROM stall_version').get().revision;
    const {picture,estimatedCount}=autoCount(db,countPeriod);
    assert.equal(estimatedCount,3);
    assert.equal(picture.id,1);
    assert.equal(picture.count,3);
    assert.equal(picture.confirmed,2);
    assert.deepEqual(picture.boxes.map(b=>b.slot),[1,2,3]);
    assert.ok(picture.boxes.some(b=>JSON.stringify(b.box)===JSON.stringify(box)));
    assert.equal(db.prepare('SELECT revision FROM stall_version').get().revision,before);
    assert.equal(summary(db).count,null);
});

test('Intervall schätzt gleichzeitige Belegung und addiert keine wiederkehrenden Tiere',t=>{
    const db=fixture(t);
    const one=animal(db,profile('Eins')),two=animal(db,profile('Zwei'));
    const insert=db.prepare("INSERT INTO stall_attempt(source,observed,received,status,digest,detected) VALUES('Videobild',?,?,'Ausgewertet',?,?)");
    const hit=db.prepare("INSERT INTO stall_detection(frame,slot,score,box) VALUES(?,?,.8,?)");
    const from='2026-02-03T10:00:00.000Z', to='2026-02-03T11:00:00.000Z';
    insert.run(from,to,'early',3);
    insert.run(null,'2026-02-03T10:59:59.999Z','late',2);
    insert.run(to,to,'next',8);
    insert.run('2026-02-03T09:59:59.999Z',from,'old',9);
    for(const [id,count] of [[1,3],[2,2]])for(let slot=1;slot<=count;slot++)hit.run(id,slot,JSON.stringify([slot*.2,.1,slot*.2+.18,.4]));
    const r={frame:1,slot:1,version:0,feed:'Unklar',horns:'',verdict:'Schaf',animal:one};
    review(db,r);
    review(db,{...r,frame:2});
    review(db,{...r,frame:2,slot:2,animal:two});
    const result=autoCount(db,{from,to});
    assert.deepEqual(autoCount(db,{},Date.parse(to)),result);
    assert.equal(result.frames,2);
    assert.equal(result.estimatedCount,3);
    assert.equal(result.latest.count,2);
    assert.equal('total' in result,false);
    assert.equal(result.distinctAnimals,2);
    assert.deepEqual(result.animalIds,[one,two]);
    assert.equal(result.picture.id,1);
    assert.equal(result.picture.count,3);
    assert.equal(autoCount(db,{minutes:'10'},Date.parse(to)).estimatedCount,2);
});

test('Autozählung lehnt fehlende, widersprüchliche und ungültige Intervallgrenzen ab',t=>{
    const db=fixture(t);
    const {from,to}=countPeriod;
    for(const query of [{from},{from,to:from},{from:to,to:from},{from:'x',to},{minutes:'0'},
        {minutes:['30','60']},{minutes:'-5'},{minutes:'60',from,to}])
        assert.throws(()=>autoCount(db,query),/Zeitraums|Intervall/);
});

test('Mehrere Bildvarianten zählen denselben Körper einmal und beachten Fehlalarme',async()=>{
    const {countBoxes}=await import('../nodes/sheep-occupancy.cjs');
    const box=[.1,.1,.3,.4],other=[.5,.4,.7,.8],weak=[.8,.1,.9,.3];
    const data={detections:[{slot:1,score:.78,box:JSON.stringify(box)}],reviews:[]};
    const views=[[[.75,box],[.42,other],[.25,weak]],[[.8,[.12,.1,.32,.4]],[.44,other]]];
    assert.equal(countBoxes(data,views).boxes.length,2);
    data.reviews.push({slot:1,verdict:'Fehlalarm'});
    assert.deepEqual(countBoxes(data,views).boxes.map(hit=>hit.box),[other]);
    data.reviews.push({slot:2,verdict:'Schaf',animal:3,body_box:JSON.stringify(other)});
    assert.equal(countBoxes(data,views).boxes.length,1);
    assert.equal(countBoxes(data,views).confirmed,1);
});

test('Zeitliche Stützung zählt Wiederholungen nicht doppelt und lässt isolierte schwache Treffer weg',async()=>{
    const {estimate}=await import('../nodes/sheep-occupancy.cjs');
    const sample=(id,time,strong,weak)=>({id,time,observed:new Date(time).toISOString(),raw:strong+weak,
        unmarked:0,confirmed:0,boxes:Array.from({length:strong+weak},(_,i)=>({box:[0,0,.1,.1],strong:i<strong}))});
    const frames=[sample(4,50000,2,8),sample(3,40000,4,1),sample(2,20000,4,0),sample(1,10000,4,0)];
    assert.equal(estimate(frames.slice(0,1)).picture.count,2);
    assert.equal(estimate(frames.slice(1)).picture.count,5);
    assert.equal(estimate([sample(9,60000,12,0),...frames.slice(1)]).picture.count,5);
    assert.equal(estimate([{...sample(9,60000,12,0),confirmed:10},...frames.slice(1)]).picture.count,12);
    assert.equal(estimate(frames.slice(1)).picture.supported,true);
    assert.equal(estimate([sample(1,0,0,3)]).picture,null);
    assert.equal(estimate([sample(2,3600000,4,1),sample(1,0,4,0)]).picture.count,4);
});

test('Lokale Hintergrundauswertung wiederholt sich ohne erneute Bildanalyse und erkennt Korrekturen',async t=>{
    const {openCache,updateCounts}=await import('../nodes/sheep-occupancy.cjs');
    const {mkdtempSync,rmSync}=await import('node:fs');
    const {tmpdir}=await import('node:os');
    const dir=mkdtempSync(tmpdir()+'/stall-count-');
    const db=fixture(t),cache=openCache(dir);
    t.after(()=>{cache.close();rmSync(dir,{recursive:true,force:true});});
    const stamp=new Date(Date.now()-10000).toISOString();
    db.prepare("INSERT INTO stall_attempt(received,status,digest,detected) VALUES(?,'Bild','test',1)").run(stamp);
    db.exec("INSERT INTO stall_detection(frame,slot,score,box) VALUES(1,1,.75,'[0,0,0.5,0.5]')");
    cache.prepare('INSERT INTO views_v1 VALUES(?,?)').run('test',JSON.stringify([[[.9,[0,0,.5,.5]],[.75,[.6,.6,1,1]]]]));
    assert.equal(updateCounts(db,cache),1);
    assert.equal(updateCounts(db,cache),0);
    const get=()=>autoCount(db,{},Date.now(),cache);
    assert.equal(get().estimatedCount,2);
    assert.ok(get().running);
    const stored=JSON.parse(cache.prepare('SELECT result FROM count_status').get().result);
    assert.equal(stored.estimatedCount,2);
    review(db,{frame:1,slot:1,version:0,feed:'Unklar',horns:'',verdict:'Fehlalarm'});
    assert.equal(get().enhanced,0);
    assert.equal(updateCounts(db,cache),1);
    assert.equal(get().estimatedCount,1);
    assert.equal(summary(db).count,null);
});
