import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {openLedger,summary} from '../nodes/sheep-ledger.cjs';
import {initialize,saveCount} from '../nodes/sheep-stall.cjs';
import {openCache,updateCounts,autoCount} from '../nodes/sheep-occupancy.cjs';
import {evaluate,predict,matchCount} from '../nodes/sheep-count-learning.cjs';

const period={from:'2026-03-01T10:00:00.000Z',to:'2026-03-01T11:00:00.000Z'};
function fixture(t){
    const dir=mkdtempSync(tmpdir()+'/count-training-');
    const db=openLedger(':memory:'),cache=openCache(dir);
    t.after(()=>{db.close();cache.close();rmSync(dir,{recursive:true,force:true});});
    initialize(db);
    for(const minute of [10,15]){
        const digest='test'+minute;
        db.prepare("INSERT INTO stall_attempt(received,status,digest,detected) VALUES(?,'Bild',?,1)")
            .run('2026-03-01T10:'+minute+':00.000Z',digest);
        cache.prepare('INSERT INTO views_v1 VALUES(?,?)').run(digest,JSON.stringify([[[.9,[0,0,.5,.5]]]]));
    }
    const save=fields=>saveCount(db,{...period,version:0,actual:3,...fields},cache);
    return {db,cache,save,get:()=>autoCount(db,period,Date.now(),cache)};
}

test('Kontrollen bleiben getrennt von Kamera und Herdenbuch, sind korrigierbar und revisionssicher',t=>{
    const {db,cache,save,get}=fixture(t);
    assert.throws(()=>save(),/Auswertung/);
    updateCounts(db,cache);
    const before=db.prepare('SELECT revision FROM stall_version').get().revision;
    const version=save();
    assert.equal(save(),version);
    assert.equal(get().actual,3);
    assert.equal(get().estimatedCount,1);
    assert.equal(get().learning.mae,2);
    assert.equal(db.prepare('SELECT revision FROM stall_version').get().revision,before+1);
    assert.throws(()=>save({actual:4}),/geändert/);
    assert.throws(()=>save({from:'2026-03-01T10:01:00.000Z'}),/überschneidet/);
    const zero=save({version,actual:0});
    assert.equal(get().actual,0);
    assert.equal(get().controls.length,1);
    assert.equal(get().controls[0].prediction,1);
    save({version:zero,actual:null});
    assert.equal(get().controls.length,0);
    assert.equal(get().learning.mae,null);
    assert.equal(get().actual,null);
    assert.equal(summary(db).count,null);
});

test('Keine ungültigen oder zukünftigen Prüfintervalle und keine erfundenen Leerstände',t=>{
    const {save}=fixture(t);
    for(const actual of [-1,.5,undefined,'5',1001])assert.throws(()=>save({actual}),/ganze Zahl/);
    for(const fields of [{to:period.from},{to:'2039-10-10T08:00:00.000Z'},{from:'2026-02-01T11:00:00.000Z'},{from:'x'}])
        assert.throws(()=>save(fields),/Zeitraum/);
    assert.throws(()=>save({from:'2026-03-01T10:50:00.000Z'}),/Auswertung/);
});

test('Der Minutenlauf lernt einmal pro Wiener Tag und berücksichtigt nachträgliche Änderungen',t=>{
    const {db,cache,save,get}=fixture(t);
    const run=time=>updateCounts(db,cache,Date.parse(time));
    run('2026-03-01T21:59:00Z');
    save();
    run('2026-03-01T22:00:00Z');
    assert.equal(get().learning.usable,0);
    const changes=()=>cache.prepare('SELECT total_changes() AS n').get().n;
    const previous=changes();
    run('2026-03-01T22:01:00Z');
    assert.equal(changes()-previous,1); // only the minute heartbeat
    run('2026-03-01T23:00:00Z');
    assert.equal(get().learning.usable,1);
    assert.equal(get().learning.day,'2026-03-02');
    assert.equal(cache.prepare('SELECT count(*) AS n FROM count_learning').get().n,2);
    save({actual:null,version:1});
    run('2026-03-01T23:01:00Z');
    assert.equal(get().learning.usable,0);
});

function control(day,visible,actual,hour=10){
    const date='2026-03-0'+day+'T';
    return {from:date+hour+':00:00.000Z',to:date+hour+':45:00.000Z',actual,
        features:JSON.stringify({visible,frames:8,typical:visible-1,supported:true,duration:45})};
}
const train=[control(1,12,24),control(2,13,26),control(3,14,28)];
const query=JSON.parse(train[1].features);

test('Spätere Prüftage bleiben vollständig aus dem Training, gleiche Sichtungen werden nie summiert',()=>{
    const report=evaluate([...train,control(4,13,26),control(5,15,30),control(6,15,0)],'2026-03-06');
    assert.equal(report.usable,5);
    assert.equal(report.training,3);
    assert.equal(report.model.method,'ratio');
    assert.equal(report.trial.exact,2);
    assert.equal(report.trial.mae,0);
    assert.equal(report.model.examples.length,3);
    assert.equal(predict(report.model,query),26);
    assert.equal(predict(report.model,{...query,supported:false}),13);
    assert.equal(predict(report.model,{...query,visible:1}),1);
    assert.equal(predict(report.model,{...query,visible:null}),null);
    assert.equal(predict(report.model,{...query,duration:10080}),13);
});

test('Kleine Datenbasis, schlechte Prüftage und Kontrollen am selben Tag ändern die Zählung nicht',()=>{
    assert.equal(evaluate(train,'2026-03-07').model.method,'direct');
    const rejected=evaluate([...train,control(4,13,13),control(5,15,15)],'2026-03-06');
    assert.ok(rejected.trial.mae>rejected.direct.mae);
    assert.equal(rejected.model.method,'direct');
    const sameDay=[10,11,12,13,14].map(hour=>control(1,13,25,hour));
    assert.equal(evaluate(sameDay,'2026-03-06').model.method,'direct');
});

test('Eine neue Videomarkierung kann nur einmal als wiedergefunden gelten',()=>{
    const left=[{box:1},{box:1}],right=[{box:1},{box:2}];
    assert.equal(matchCount(left,right,(a,b)=>a===b?1:0),1);
});

test('Schwache Treffer benötigen eine eigene Position und eine zweite Aufnahme im selben Clip',async()=>{
    const {recoverBodies,countBoxes}=await import('../nodes/sheep-occupancy.cjs');
    const box=[.1,.1,.3,.3],candidate={box,score:.37};
    const frame=(time,clip=7)=>({time,clip,raw:0,boxes:[],digest:String(time),pending:[candidate,candidate]});
    const first=frame(0),second=frame(1200);
    recoverBodies([first,second]);
    assert.deepEqual(first.boxes,[{box,strong:false,temporal:true}]);
    assert.equal(second.raw,1);
    for(const other of [frame(300),frame(6000),frame(1500,8),{...frame(1000),digest:'0'},
        {...frame(1000),pending:[]},{...frame(1000),unmarked:1}]){
        const sample=frame(0);
        recoverBodies([sample,other]);
        assert.equal(sample.raw,0);
    }
    const views=[[],[],[],[],[],[],[[.5,box]],[[.4,box]]];
    const data={detections:[{slot:1,score:.25,box:JSON.stringify(box)}],reviews:[{slot:1,verdict:'Fehlalarm'}]};
    assert.deepEqual(countBoxes(data,views).pending,[]);
});

test('Ein starker HD-Höchststand braucht zwei zeitlich getrennte kleinere Vorschaubilder',async()=>{
    const {estimate}=await import('../nodes/sheep-occupancy.cjs');
    const sample=(time,n,width=640)=>({id:time,time,width,height:width*9/16,raw:n,unmarked:0,confirmed:0,
        boxes:Array.from({length:n},()=>({box:[0,0,.1,.1],strong:true}))});
    const top=sample(100000,20,3840);
    const near=sample(90000,15);
    assert.equal(estimate([top,near,sample(85000,15)]).picture.count,15);
    assert.equal(estimate([top,near,sample(10000,15)]).picture.count,20);
    assert.equal(estimate([top,near,sample(10000,15)]).picture.previewSupport,true);
    assert.equal(estimate([top,near,sample(10000,14)]).picture.count,15);
});

test('Nachsuche zählt nur eine unabhängige Position, sperrt Fehlalarme und markiert zusätzliche Treffer',async()=>{
    const {countBoxes,recoverBodies,estimate}=await import('../nodes/sheep-occupancy.cjs');
    const box=[.1,.2,.3,.4],hit=[.46,box],pair=[[hit,hit],[hit]];
    const frame=(time,extra,views=[],reviews=[])=>{
        const result=countBoxes({detections:[],reviews},views,extra);
        return {...result,id:time,clip:7,raw:result.boxes.length,time,digest:String(time)};
    };
    const a=frame(2000,pair),b=frame(1000,pair);
    recoverBodies([a,b]);
    assert.equal(a.raw,1);
    assert.deepEqual(estimate([a,b]).picture.boxes,[{slot:1,box,temporal:true,search:true}]);
    const strong=[[[.83,box]]],single=[[[.62,box]],[]];
    const c=frame(2000,single);
    recoverBodies([c,frame(1000, single)]);
    assert.equal(c.raw,0);
    recoverBodies([c,frame(1000, null,strong)]);
    assert.equal(c.raw,1);
    const rejected=frame(2000,pair,[],[{slot:1,body_box:JSON.stringify(box),verdict:'Fehlalarm'}]);
    recoverBodies([rejected,frame(1000,pair)]);
    assert.equal(rejected.raw,0);
    const known=frame(2000,pair,strong);
    recoverBodies([known,frame(1000,pair)]);
    assert.equal(known.raw,1);
    assert.equal(known.pending.length,0);
});

test('Vertiefte Suche darf erst nach zwei unabhängigen Aufnahmen mit der vollen Anzahl ruhen',async()=>{
    const {repeatedPeak}=await import('../nodes/sheep-occupancy.cjs');
    const best={id:1,digest:'a',clip:5,time:0,raw:25};
    const picture={id:1,count:25,supported:true};
    const other={clip:7,digest:'b',time:60000,raw:25};
    assert.ok(repeatedPeak([best,other],picture));
    for(const same of [{clip:5},{time:59000},{digest:'a'},{raw:24}]){
        assert.equal(repeatedPeak([best,{...other,...same}],picture),false);
    }
    assert.equal(repeatedPeak([best,other],{...picture,supported:false}),false);
});

test('Nachsuche trennt Kontrollzeitraum, veraltete Bilder und den dynamischen Herdenstand',async t=>{
    const {searchStatus}=await import('../nodes/sheep-occupancy.cjs');
    const {db,cache,save}=fixture(t);
    const now=Date.parse(period.to);
    db.exec("INSERT INTO entry(day,request,kind,amount,subject,note) VALUES('2026-03-01','test','census',25,'','')");
    updateCounts(db,cache,now);
    save({actual:5});
    cache.prepare('INSERT INTO search_run VALUES(1,?,?,2,0)').run(now/1000,now/1000+300);
    updateCounts(db,cache,now);
    const status=searchStatus(cache,25,now);
    assert.equal(status.control.gap,4);
    assert.equal(status.recent.gap,24);
    assert.equal(status.scanned,2);
    assert.equal(status.stale,true);
    assert.equal(status.running,true);
    assert.equal(searchStatus(cache,25,now+180000).running,false);
    assert.equal(searchStatus(cache,26,now),null);
    db.exec("INSERT INTO entry(day,request,kind,amount,subject,note) VALUES('2026-03-01','new','arrival',1,'','')");
    updateCounts(db,cache,now+7200000);
    const changed=searchStatus(cache,26,now+7200000);
    assert.equal(changed.recent.gap,null);
    assert.equal(changed.control.gap,4);
    assert.equal(changed.running,false);
});
