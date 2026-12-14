import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openLedger} from '../nodes/sheep-ledger.cjs';
import stall from '../nodes/sheep-stall.cjs';
import water from '../nodes/sheep-water.cjs';
import levels from '../nodes/sheep-levels.cjs';
import names from '../nodes/sheep-names.cjs';
import details from '../nodes/sheep-details.cjs';
import {addHornEvidence,suppressFragments} from '../nodes/sheep-occupancy.cjs';

function fixture(t){
    const db=openLedger(':memory:');
    t.after(()=>db.close());
    stall.initialize(db);
    db.exec(`INSERT INTO stall_attempt(received,status,digest,width,height,detected)
        VALUES('2026-01-01T10:00:00.000Z','Bild','a',3840,2160,1),('2026-01-01T10:00:01.000Z','Bild','b',3840,2160,1);
        INSERT INTO stall_detection(frame,slot,box,score) VALUES(1,1,'[0.1,0.2,0.4,0.6]',.9)`);
    return db;
}

test('Tiernummer, Vorschlag, bearbeiteter Name und Bildzuordnung sind atomar und versioniert',t=>{
    const db=fixture(t),number='00171';
    const {groups}=details.gallery(db,null,-1);
    const input={...groups[0].shots[0],series:-1,number,name:'',public_id:randomUUID()};
    const id=details.assign(db,null,input);
    const [label]=stall.frame(db,1).labels;
    assert.equal(label.number,number);
    assert.ok(label.name.length>3);
    assert.equal(details.profiles(db,null)[0].animal,id);
    assert.throws(()=>details.assign(db,null,{...input,public_id:randomUUID(),number:'002'}),/geändert/);
    const [animal]=stall.overview(db,999).animals;
    stall.animal(db,{...animal,name:'Flocke'});
    assert.equal(stall.frame(db,1).labels[0].name,'Flocke');
    assert.throws(()=>stall.animal(db,{...animal,public_id:randomUUID(),version:0}),/Tiernummer/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM stall_animal').get().n,1);
    assert.equal(db.prepare('SELECT number FROM stall_animal_history WHERE version=2').get().number,number);
});

test('Scharfe Einzelbilder werden bevorzugt, gleichzeitige Treffer bleiben getrennt',()=>{
    const sample=(id,score)=>({id,observed:new Date(id*1000).toISOString(),width:3840,height:2160,
        sharpness:Array.from({length:18},()=>Array(32).fill(score)),reviews:[],
        boxes:[{box:[.1,.2,.4,.6]},{box:[.6,.2,.9,.6]}]});
    const groups=details.groupPictures([sample(1,3),sample(2,15)]);
    assert.equal(groups.length,2);
    assert.equal(groups[0].shots.length,2);
    assert.equal(groups[0].shots[0].frame,2);
});

test('Ein freies Einzelbild gewinnt vor einer schärferen Aufnahme mit Überlagerung',()=>{
    const sample=(id,boxes)=>({id,observed:new Date(id*1000).toISOString(),width:3840,height:2160,
        sharpness:Array.from({length:18},()=>Array(32).fill(id===1?2:20)),reviews:[],
        boxes:boxes.map(box=>({box}))});
    const lamb=[.1,.2,.4,.6],neighbour=[.34,.2,.65,.6];
    const [first,second]=details.groupPictures([sample(1,[lamb]),sample(2,[lamb,neighbour])]);
    assert.equal(first.separate,true);
    assert.deepEqual(first.shots.map(s=>s.frame),[1,2]);
    assert.equal(second.separate,false);
    assert.equal(second.shots.length,1);
});

test('HD-Porträts haben je Tier Vorrang, auch vor einem größeren SD-Ausschnitt. Zuordnungen bleiben getrennt',t=>{
    const db=fixture(t);
    const add=name=>stall.animal(db,{name,public_id:randomUUID(),tag:'',horns:'',born:'',version:0});
    const lamb=add('Schnee'),other=add('Wiese');
    db.exec("UPDATE stall_attempt SET width=640,height=360 WHERE id=2");
    const assign=(frame,slot,animal,body_box)=>stall.review(db,{frame,slot,animal,body_box,
        feed:'Unklar',horns:'',verdict:'Schaf',version:0});
    const version=assign(1,1,lamb,[.2,.2,.25,.25]);
    assign(2,1,lamb,[.1,.1,.79,.9]);
    assign(2,2,other,[.8,.4,.92,.6]);
    const profiles=()=>new Map(details.profiles(db,null).map(p=>[p.animal,p.frame]));
    assert.equal(profiles().get(lamb),1);
    assert.equal(profiles().get(other),2);
    stall.review(db,{frame:1,slot:1,version,feed:'Unklar',horns:'',verdict:'Fehlalarm'});
    assert.equal(profiles().get(lamb),2);
});

test('Hornpaar zählt nur bei Wiederholung ohne Körper oder Ausschluss in derselben Serie',()=>{
    const head=[.1,.2,.2,.3],body=[0,0,.4,.5];
    const sample=(time,clip=1)=>({time,clip,heads:[head],excluded:[],raw:0,boxes:[]});
    const first=sample(0),second=sample(1100);
    addHornEvidence([first,second]);
    assert.equal(first.raw,1);
    assert.equal(first.boxes[0].headOnly,true);
    for(const other of [sample(500),sample(1100,2),{...sample(1100),boxes:[{box:body}]},{...sample(1100),excluded:[head]}]){
        const test=sample(0);
        addHornEvidence([test,other]);
        assert.equal(test.raw,0);
    }
});

test('Ein einmaliger schwacher Teiltreffer wird nur an einem wiederholten Körper unterdrückt',()=>{
    const body={box:[0,0,.5,.5],strong:true};
    const frame={time:0,clip:4,boxes:[body,{box:[.42,.3,.54,.42],strong:false}],raw:2};
    suppressFragments([frame]);
    assert.equal(frame.raw,2);
    suppressFragments([frame,{time:1100,clip:4,boxes:[body],raw:1}]);
    assert.equal(frame.raw,1);
    assert.equal(frame.fragments.length,1);
});

test('Futterkrippe bleibt fest, Markierung ist korrigierbar und hängt am Ausschnitt',t=>{
    const db=fixture(t);
    const roi=[.3,.1,.6,.35],kind='Futterkrippe';
    water.saveArea(db,{kind,frame:1,roi,version:0});
    assert.deepEqual(water.areas(db,2)[0].roi,roi);
    const input={frame:2,kind,areaVersion:1,level:'Leer',version:0};
    const v=levels.mark(db,input);
    assert.equal(levels.mark(db,input),v);
    assert.throws(()=>levels.mark(db,{...input,level:'Voll'}),/geändert/);
    levels.mark(db,{...input,level:'Voll',version:v});
    assert.equal(levels.overview(db,null,2).picture.levels[0].level,'Voll');
    water.saveArea(db,{kind,frame:2,roi:[.3,.2,.6,.4],version:1});
    assert.equal(levels.overview(db,null,2).picture.levels[0].level,'Unklar');
    assert.throws(()=>levels.mark(db,input),/geändert/);
});

test('Füllstände brauchen trennbare Vergleichsbilder, Wasser und Futter bleiben getrennt',()=>{
    const levelsToCheck=['Leer','Teilweise gefüllt','Voll'];
    const examples=levelsToCheck.map((level,i)=>({level,sample:[30*i,30*i]}));
    const classify=sample=>levels.classify(sample,examples,levelsToCheck).level;
    assert.equal(classify([1,1]),'Leer');
    assert.equal(classify([61,61]),'Voll');
    assert.equal(classify([15,15]),'Unklar');
    assert.equal(classify([32,32]),'Teilweise gefüllt');
    assert.equal(levels.classify([0,0],examples.slice(0,1),levelsToCheck).level,'Unklar');
    assert.ok(levels.covered([.1,.2,.3,.4],[{box:[0,0,.25,.5]}]));
});

test('Manuelle Lernbilder trennen Krippe und Tränker, Halbvoll ist optional und nur menschliche Korrekturen zählen',t=>{
    const db=fixture(t),cache=new DatabaseSync(':memory:');
    t.after(()=>cache.close());
    const feed='Futterkrippe',waterKind='Tränker';
    const areas=[[feed,[.1,.1,.4,.3]],[waterKind,[.7,.6,.8,.8]]];
    for(const [kind,roi] of areas)water.saveArea(db,{kind,frame:1,roi,version:0});
    const positions=JSON.stringify(areas.map(([k,r])=>[k,JSON.stringify(r),3840,2160]));
    cache.exec(`CREATE TABLE details_v1(digest TEXT PRIMARY KEY,areas TEXT,samples TEXT);
        CREATE TABLE counts_v1(digest TEXT PRIMARY KEY,result TEXT)`);
    const add=db.prepare(`INSERT INTO stall_attempt(received,status,digest,width,height,detected)
        VALUES('2026-01-01T10:01:00.000Z','Bild',?,3840,2160,0)`);
    for(const [digest,value] of [['a',0],['b',40],['c',2],['d',39],['e',20],['f',21],['g',40]]){
        if(!['a','b'].includes(digest))add.run(digest);
        const samples=Object.fromEntries(areas.map(([kind])=>[kind,[value,value]]));
        cache.prepare('INSERT INTO details_v1 VALUES(?,?,?)').run(digest,positions,JSON.stringify(samples));
        const boxes=digest==='g'?[{box:areas[1][1]}]:[];
        cache.prepare('INSERT INTO counts_v1 VALUES(?,?)').run(digest,JSON.stringify({boxes}));
    }
    const view=(frame,kind)=>levels.overview(db,cache,frame).picture.levels.find(l=>l.kind===kind);
    const mark=(frame,kind,level,version=0)=>levels.mark(db,{frame,kind,areaVersion:1,level,version});
    const first=mark(1,feed,'Leer');
    assert.equal(mark(1,feed,'Leer'),first);
    assert.deepEqual(view(3,feed).learning.missing,['Voll']);
    assert.equal(view(3,feed).level,'Unklar');
    const full=mark(2,feed,'Voll');
    mark(1,waterKind,'Voll');
    mark(2,waterKind,'Leer');
    assert.deepEqual(view(3,feed).learning.levels.map(c=>c.used),[1,0,1]);
    assert.equal(view(3,feed).level,'Leer');
    assert.equal(view(3,waterKind).level,'Voll');
    assert.equal(view(4,feed).reference,2);
    assert.equal(view(4,feed).version,0);
    assert.equal(view(4,waterKind).level,'Leer');
    assert.equal(view(7,waterKind).level,'Unklar');
    assert.equal(view(6,feed).level,'Unklar');
    assert.equal(db.prepare('SELECT count(*) n FROM stall_level_mark').get().n,4);
    mark(5,feed,'Halbvoll');
    assert.equal(view(6,feed).level,'Halbvoll');
    const edit=mark(2,feed,'Leer',full);
    assert.deepEqual(view(4,feed).learning.levels.map(c=>c.saved),[2,1,0]);
    mark(2,feed,'Unklar',edit);
    assert.equal(view(4,feed).level,'Unklar');
    assert.deepEqual(view(4,feed).learning.references.map(ref=>ref.frame),[5,1]);
    assert.equal(view(2,feed).level,'Unklar');
    assert.equal(view(4,waterKind).level,'Leer');
    water.saveArea(db,{kind:feed,frame:2,roi:[.3,.3,.5,.5],version:1});
    assert.deepEqual(view(3,feed).learning.levels.map(c=>c.saved),[0,0,0]);
    assert.deepEqual(view(3,waterKind).learning.levels.map(c=>c.saved),[1,0,1]);
});

test('Gespeicherte Markierungen bleiben ohne fertige Bildmerkmale erhalten und sind noch keine Vergleiche',t=>{
    const db=fixture(t),kind='Tränker';
    water.saveArea(db,{kind,frame:1,roi:[.1,.2,.4,.6],version:0});
    for(const [frame,level] of [[1,'Leer'],[2,'Voll']])
        levels.mark(db,{frame,kind,areaVersion:1,level,version:0});
    levels.initialize(db);
    const {learning}=levels.monitor(db,null).picture.levels[0];
    assert.deepEqual(learning.levels.map(c=>[c.saved,c.used]),[[1,0],[0,0],[1,0]]);
    assert.deepEqual(learning.missing,['Leer','Voll']);
    assert.deepEqual(learning.references,[]);
});

test('Wasser sofort, fehlender Nachweis ab 20 Minuten, Krippe nach zehn Stunden mit begrenzten Lücken',()=>{
    const now=Date.now(),stamp=m=>new Date(now-m*60000).toISOString();
    const wet={observed:stamp(0),level:'Wasser sichtbar'};
    const rows=[0,120,240,360,480,600].map(m=>({seen:stamp(m),levels:[{kind:'Futterkrippe',level:'Leer'}]}));
    assert.deepEqual(levels.alerts(rows.slice(0,-1),wet,now),[]);
    assert.equal(levels.alerts(rows,wet,now)[0].key,'feed-empty');
    assert.deepEqual(levels.alerts(rows.filter((_,i)=>i!==2),wet,now),[]);
    rows[3].levels[0].level='Unklar';
    assert.deepEqual(levels.alerts(rows,wet,now),[]);
    assert.equal(levels.alerts([],{...wet,level:'Niedrig oder leer'},now)[0].key,'water-low');
    assert.equal(levels.alerts([],{...wet,observed:stamp(20)},now)[0].key,'water-check');
    assert.deepEqual(levels.alerts([],{...wet,observed:stamp(19)},now),[]);
});

test('Fünf HD-Bilder pro Termin erhalten die zehnstündige Futterwarnung über die Bildauswahl hinaus',t=>{
    const db=fixture(t);
    const now=Date.parse('2026-01-02T10:00:04.000Z');
    const roi=[.3,.1,.6,.35],kind='Futterkrippe';
    water.saveArea(db,{kind,frame:1,roi,version:0});
    const insert=db.prepare(`INSERT INTO stall_attempt(received,observed,status,digest,width,height,detected,source)
        VALUES(?,?,'Bild',?,3840,2160,1,'Videobild')`);
    const mark=db.prepare('INSERT INTO stall_level_mark(frame,kind,roi,level,created) VALUES(?,?,?,?,?)');
    let interruption;
    for(let slot=0;slot<=60;slot++){
        for(let second=0;second<5;second++){
            const time=new Date(now-slot*600000-second*1000).toISOString();
            const {lastInsertRowid}=insert.run(time,time,time);
            mark.run(lastInsertRowid,kind,JSON.stringify(roi),'Leer',time);
            if(slot===45 && second===2)interruption=lastInsertRowid;
        }
    }
    const state=levels.overview(db,null,undefined,now);
    assert.equal(state.images.length,160);
    assert.ok(state.alerts.some(a=>a.key==='feed-empty'));
    const older=levels.overview(db,null,interruption,now);
    assert.equal(older.picture.id,interruption);
    assert.deepEqual(older.alerts,state.alerts);
    mark.run(interruption,kind,JSON.stringify(roi),'Unklar',new Date(now).toISOString());
    assert.ok(!levels.monitor(db,null,now).alerts.some(a=>a.key==='feed-empty'));
});

test('Umbenannte Vorschläge gelten in Galerie, Einzelbild und Zählung, ohne den Bestand zu verändern',t=>{
    const db=fixture(t);
    const [group]=details.gallery(db,null,-1).groups;
    const {example}=group;
    assert.ok(example.name);
    assert.deepEqual(details.frameWithNames(db,null,1).labels[0].example,example);
    const edit={...example,name:'Schneekeks'};
    assert.equal(names.rename(db,edit),1);
    assert.throws(()=>names.rename(db,edit),/geändert/);
    const [reloaded]=details.gallery(db,null,-1).groups;
    assert.equal(reloaded.example.name,'Schneekeks');
    assert.equal(reloaded.example.version,1);
    const count=details.countWithNames(db,null,{from:'2026-01-01T09:59:00.000Z',to:'2026-01-01T10:00:01.000Z'});
    assert.deepEqual(count.picture.labels[0].example,reloaded.example);
    assert.equal(count.registered,0);
    const id=details.assign(db,null,{...reloaded.shots[0],series:-1,public_id:randomUUID()});
    const [confirmed]=details.frameWithNames(db,null,1).labels;
    assert.equal(confirmed.id,id);
    assert.equal(confirmed.number,'');
    assert.equal(confirmed.name,'Schneekeks');
    assert.equal(confirmed.example,undefined);
});

test('Vorschläge werden verworfenen Treffern entzogen',t=>{
    const db=fixture(t);
    stall.review(db,{frame:1,slot:1,version:0,feed:'Unklar',horns:'',verdict:'Fehlalarm'});
    assert.deepEqual(details.frameWithNames(db,null,1).labels,[]);
    assert.deepEqual(details.gallery(db,null,-1).groups,[]);
});

test('HD-Füllstände gehören zur Aufnahmezeit, auch bei späterem Empfang und neueren Vorschaubildern',t=>{
    const db=fixture(t);
    const seen='2026-01-01T09:30:15.000Z';
    db.prepare('UPDATE stall_attempt SET observed=? WHERE id=1').run(seen);
    db.exec("UPDATE stall_attempt SET width=640,height=360,observed='2026-01-01T10:00:00.000Z' WHERE id=2");
    const mark=(kind,level,version=0)=>levels.mark(db,{frame:1,kind,areaVersion:1,version,level});
    for(const kind of ['Tränker','Futterkrippe'])water.saveArea(db,{kind,frame:1,roi:[.3,.1,.6,.35],version:0});
    const wet=mark('Tränker','Wasser sichtbar');
    mark('Futterkrippe','Halbvoll');
    const now=Date.parse(seen)+30*60000;
    const state=levels.monitor(db,null,now);
    assert.equal(state.picture.seen,seen);
    assert.equal(state.recent.id,2);
    assert.equal(state.recent.levels.length,2);
    assert.ok(state.recent.levels.every(item=>item.frame===2 && item.level==='Unklar' && item.seen===state.recent.seen));
    const [feed,drink]=state.picture.levels;
    assert.equal(feed.level,'Halbvoll');
    assert.equal(feed.stale,false);
    assert.equal(drink.level,'Wasser sichtbar');
    assert.equal(drink.stale,true);
    assert.equal(drink.seen,seen);
    assert.equal(state.alerts[0].observed,seen);
    assert.match(state.alerts[0].text,/10:30:15/);
    assert.ok(levels.monitor(db,null,now+120*60000).picture.levels[0].stale);
    const low=mark('Tränker','Leer',wet);
    assert.equal(levels.monitor(db,null,now).alerts[0].key,'water-low');
    mark('Tränker','Voll',low);
    assert.deepEqual(levels.monitor(db,null,Date.parse(seen)+1000).alerts,[]);
    db.exec('UPDATE stall_attempt SET observed=NULL WHERE id=1');
    const unknown=levels.monitor(db,null,now);
    assert.equal(unknown.alerts[0].key,'water-check');
    assert.ok(unknown.picture.levels.every(item=>item.receivedOnly && item.stale));
});

test('Drei präzise Füllstufen bleiben von qualitativen Altmarkierungen getrennt',()=>{
    const exact=['Leer','Halbvoll','Voll'];
    const legacy=['Wasser sichtbar','Niedrig oder leer'];
    const refs=states=>states.map(level=>({level}));
    assert.deepEqual(levels.comparisonLevels('Tränker',refs(legacy)),legacy);
    for(const kind of ['Tränker','Futterkrippe'])
        assert.deepEqual(levels.comparisonLevels(kind,refs([...exact,...legacy,'Teilweise gefüllt'])),exact);
});

test('Umbenennung eines Bildvorschlags lässt benachbarte Vorschläge stabil',t=>{
    const db=fixture(t);
    const generate=()=>names.attachExamples(db,Array.from({length:28},(_,i)=>({
        shots:[{frame:1,box:[i/30,0,(i+1)/30,1]}]
    }))).map(g=>g.example);
    const before=generate();
    assert.equal(new Set(before.map(e=>e.name)).size,before.length);
    names.rename(db,{...before[0],name:'Sommersonne'});
    assert.deepEqual(generate().slice(1),before.slice(1));
});

test('Herdengalerie nimmt aktive Karten und höchstens eine Aufnahme für alle offenen Plätze',t=>{
    const db=fixture(t);
    const add=name=>stall.animal(db,{name,public_id:randomUUID(),tag:'',horns:'',born:'',version:0});
    const first=add('Alma');
    add('Lotte');
    const insert=db.prepare('INSERT INTO stall_detection(frame,slot,box,score) VALUES(?,?,?,.9)');
    for(let i=0;i<24;i++){
        const x=i%6/6,y=Math.floor(i/6)/4;
        insert.run(2,i+1,JSON.stringify([x,y,x+.12,y+.15]));
    }
    const input={frame:2,slot:1,version:0,feed:'Unklar',horns:'',verdict:'Schaf',animal:first};
    stall.review(db,input);
    const before=db.prepare('SELECT revision FROM stall_version').get().revision;
    const {animals,open,suggestions}=details.herd(db,null,25);
    assert.equal(open,23);
    assert.equal(animals.length+suggestions.length,25);
    assert.equal(animals[0].photo.frame,2);
    assert.equal(animals[1].photo,undefined);
    assert.ok(suggestions.every(s=>s.photo.frame===2 && !s.photo.animal));
    assert.equal(new Set(suggestions.map(s=>s.example.token)).size,23);
    assert.equal(details.herd(db,null,null).suggestions.length,0);
    assert.equal(details.herd(db,null,1).animals.length,2);
    assert.equal(db.prepare('SELECT revision FROM stall_version').get().revision,before);
    stall.review(db,{...input,slot:2,animal:null,verdict:'Fehlalarm'});
    assert.equal(details.herd(db,null,25).suggestions.length,22);
    const animal=stall.overview(db,999).animals[0];
    stall.changeAnimalStatus(db,{...animal,action:'delete'});
    assert.deepEqual(details.herd(db,null,25).animals.map(a=>a.name),['Lotte']);
});

test('Nur drei getrennte, bestätigte Verläufe ergeben einen Median bis leer',()=>{
    const marks=new Map();
    const seen=m=>new Date(Date.UTC(2026,1,1,0,m)).toISOString();
    const add=(m,level)=>marks.set(m,{level,seen:seen(m),active:level!=='Unklar',receivedOnly:0});
    add(0,'Voll');add(5,'Unklar');add(10,'Leer');
    add(20,'Voll');add(45,'Leer');
    add(60,'Voll');add(65,'Voll');add(70,'Leer');
    add(80,'Voll');add(95,'Leer');
    add(100,'Voll');add(120,'Leer');
    const predict=m=>levels.emptyForecast('Tränker',marks,'Voll',seen(m));
    assert.deepEqual(predict(110),{cycles:2});
    assert.deepEqual(predict(140),{cycles:3,minutes:15,until:seen(155)});
    marks.get(120).receivedOnly=1;
    assert.deepEqual(predict(140),{cycles:2});
    assert.equal(levels.emptyForecast('Futterkrippe',marks,'Unklar',seen(140)),null);
});

test('Bildprognose schließt das ausgewählte Lernbild aus und trennt Tendenzen von Warnungen',t=>{
    const db=fixture(t),cache=new DatabaseSync(':memory:');
    t.after(()=>cache.close());
    const kind='Futterkrippe',roi=[.1,.1,.4,.3];
    water.saveArea(db,{kind,frame:1,roi,version:0});
    const positions=JSON.stringify([[kind,JSON.stringify(roi),3840,2160]]);
    cache.exec('CREATE TABLE details_v1(digest TEXT PRIMARY KEY,areas TEXT,samples TEXT); CREATE TABLE counts_v1(digest TEXT PRIMARY KEY,result TEXT)');
    for(const [digest,n] of [['a',0],['b',18],['c',6]]){
        cache.prepare('INSERT INTO details_v1 VALUES(?,?,?)').run(digest,positions,JSON.stringify({[kind]:[n,n]}));
        cache.prepare('INSERT INTO counts_v1 VALUES(?,?)').run(digest,'{"boxes":[]}');
    }
    db.exec("INSERT INTO stall_attempt(received,status,digest,width,height,detected) VALUES('2026-01-01T10:01:00.000Z','Bild','c',3840,2160,0)");
    const mark=(frame,level)=>levels.mark(db,{frame,kind,areaVersion:1,level,version:0});
    mark(1,'Leer');mark(2,'Voll');
    const view=frame=>levels.overview(db,cache,frame).picture.levels[0];
    assert.equal(view(2).level,'Voll');
    assert.equal(view(2).forecast.level,'Unklar');
    assert.equal(view(3).level,'Unklar');
    assert.equal(view(3).forecast.hint.level,'Leer');
    mark(3,'Unklar');
    assert.equal(view(3).forecast.hint,undefined);
    assert.equal(db.prepare('SELECT count(*) n FROM stall_level_mark').get().n,3);
});
