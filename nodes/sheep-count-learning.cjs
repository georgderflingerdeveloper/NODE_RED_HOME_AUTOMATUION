'use strict';

const {InputError,RetryConflict}=require('./sheep-ledger.cjs');
const calendar=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Vienna'});
const day=time=>calendar.format(new Date(time));
const baseline={method:'direct'};

function initialize(db){
    db.exec(`CREATE TABLE IF NOT EXISTS stall_count_reference(
        id INTEGER PRIMARY KEY, start TEXT NOT NULL, stop TEXT NOT NULL,
        actual INTEGER CHECK(actual BETWEEN 0 AND 1000), prediction INTEGER,
        features TEXT NOT NULL, created TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS stall_count_period ON stall_count_reference(start,stop,id);
        CREATE TRIGGER IF NOT EXISTS stall_count_changed AFTER INSERT ON stall_count_reference
          BEGIN UPDATE stall_version SET revision=revision+1; END;`);
}

function references(db){
    return db.prepare(`SELECT id AS version,start AS "from",stop AS "to",actual,prediction,features
        FROM stall_count_reference WHERE id IN
        (SELECT max(id) FROM stall_count_reference GROUP BY start,stop) AND actual IS NOT NULL
        ORDER BY stop DESC`).all();
}

// A video burst is one observation of occupancy. Its frames must never become
// independent training labels. Preserve what the camera knew before correction.
function describe(frames,picture,from,to){
    const hits=frames.map(f=>f.raw).sort((a,b)=>a-b);
    return {visible:picture?.count ?? null,confirmed:picture?.confirmed ?? 0,supported:picture?.supported ?? false,
        typical:hits[Math.floor(hits.length*.5)] ?? 0,frames:hits.length,
        duration:(Date.parse(to)-Date.parse(from))/60000};
}

function save(db,input,measure){
    const {from,to,actual,version}=input;
    const valid=s=>typeof s==='string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
    if(!valid(from) || !valid(to) || from>=to || Date.parse(to)>Date.now() ||
        Date.parse(to)-Date.parse(from)>86400000)
        throw new InputError('Bitte einen abgeschlossenen Zeitraum von höchstens 24 Stunden wählen.');
    if(!Number.isSafeInteger(version) || version<0 ||
        (actual!==null && (!Number.isInteger(actual) || actual<0 || actual>1000)))
        throw new InputError('Bitte die tatsächliche Anzahl als ganze Zahl von 0 bis 1000 eingeben.');
    const prior=db.prepare('SELECT * FROM stall_count_reference WHERE start=? AND stop=? ORDER BY id DESC LIMIT 1').get(from,to);
    if(prior?.actual===actual)return prior.id;
    if((prior?.id ?? 0)!==version)throw new RetryConflict('Kontrollzählung wurde geändert. Bitte neu laden.');
    if(!prior && actual===null)throw new InputError('Keine Kontrollzählung vorhanden.');
    if(actual!==null && references(db).some(r=>r.version!==version && r.from<to && r.to>from))
        throw new InputError('Der Zeitraum überschneidet sich mit einer Kontrollzählung. Bitte diese bearbeiten oder einen anderen Zeitraum wählen.');
    let features=prior?.features,prediction=prior?.prediction;
    if(!prior){
        const result=measure({from,to});
        if(!result.frames || result.enhanced!==result.frames)
            throw new InputError('Bitte die vollständige Auswertung der Stallbilder abwarten.');
        features=JSON.stringify(result.features);
        prediction=result.estimatedCount;
    }
    return db.prepare(`INSERT INTO stall_count_reference(start,stop,actual,prediction,features,created)
        VALUES(?,?,?,?,?,?)`).run(from,to,actual,prediction,features,new Date().toISOString()).lastInsertRowid;
}

function median(values){
    const ordered=values.sort((a,b)=>a-b),mid=Math.floor(ordered.length/2);
    return (ordered[mid]+ordered[ordered.length-1-mid])/2;
}

// Restrict extrapolation to similar supported observations. Unseen animals
// cannot be located in the photograph, so the boxes always remain unchanged.
function predict(model,x){
    const n=x.visible;
    if(model.method==='direct' || !n || !x.supported || x.duration>1440)return n;
    const distance=y=>Math.abs(Math.log2(n/y.visible))+
        .4*Math.abs(Math.log2(x.duration/y.duration))+
        .25*Math.abs(Math.log2(x.frames/y.frames))+
        Math.abs(x.typical/n-y.typical/y.visible);
    const neighbors=model.examples.map(y=>({y,d:distance(y)}))
        .filter(row=>row.d<=1.5).sort((a,b)=>a.d-b.d).slice(0,9);
    if(neighbors.length<3 || new Set(neighbors.map(row=>row.y.day)).size<2)return n;
    const candidates=neighbors.map(({y})=>model.method==='ratio' ?
        n*y.actual/y.visible : n+y.actual-y.visible);
    // Limit the influence of a bad reference even in very small samples.
    return Math.max(x.confirmed || 0,Math.ceil(n*.75),Math.min(n*2,Math.round(median(candidates))));
}

function score(model,rows){
    const errors=rows.map(row=>Math.abs(predict(model,row)-row.actual));
    return {total:errors.length,exact:errors.filter(e=>e===0).length,
        mae:errors.reduce((sum,e)=>sum+e,0)/errors.length,worst:Math.max(...errors)};
}

function evaluate(rows,today){
    const samples=rows.map(r=>({...JSON.parse(r.features),actual:r.actual,
        day:day(Date.parse(r.to)-1),startDay:day(r.from)}))
        .filter(x=>x.day<today && x.visible && x.supported).sort((a,b)=>b.day.localeCompare(a.day));
    const days=[...new Set(samples.map(x=>x.day))];
    const report={day:today,usable:samples.length,days:days.length,model:baseline};
    if(days.length<3 || samples.length<5)return report;
    // Keep entire newer days out of fitting, including intervals spanning midnight.
    const holdoutDays=Math.max(samples[0].day===samples[1].day?1:2,Math.ceil(days.length*.25));
    const cutoff=days[holdoutDays-1];
    const test=samples.filter(x=>x.startDay>=cutoff);
    const train=samples.filter(x=>x.day<cutoff);
    if(test.length<2 || train.length<3 || new Set(train.map(x=>x.day)).size<2)return report;
    const candidates=['offset','ratio'].map(method=>({method,examples:train}));
    const best=candidates.map(model=>({model,fit:score(model,train)}))
        .sort((a,b)=>a.fit.mae-b.fit.mae || b.fit.exact-a.fit.exact)[0];
    const direct=score(baseline,test),trial=score(best.model,test);
    const improved=trial.mae<direct.mae && trial.exact>=direct.exact && trial.worst<=direct.worst;
    return {...report,cutoff,training:train.length,direct,trial,model:improved?best.model:baseline};
}

function latest(cache,revision){
    const row=cache?.prepare('SELECT revision,report FROM count_learning ORDER BY day DESC LIMIT 1').get();
    if(!row || (revision!==undefined && row.revision!==revision))return {model:baseline};
    return JSON.parse(row.report);
}

// One-to-one matching in adjacent frames measures repeatability, never occupancy.
function matchCount(left,right,overlap){
    const pairs=[];
    for(const a of left)for(const b of right){
        const similarity=overlap(a.box,b.box);
        if(similarity>=.3)pairs.push({a,b,similarity});
    }
    const used=new Set();
    for(const {a,b} of pairs.sort((a,b)=>b.similarity-a.similarity)){
        if(used.has(a) || used.has(b))continue;
        used.add(a);used.add(b);
    }
    return used.size/2;
}

function videoCheck(db,cache,now,overlap){
    const rows=db.prepare(`SELECT s.clip,s.offset_ms,a.digest,coalesce(a.observed,a.received) AS stamp
        FROM stall_clip_sample s JOIN stall_attempt a ON a.id=s.frame
        WHERE coalesce(a.observed,a.received)>=? AND a.source='Videobild'
        ORDER BY s.clip,s.offset_ms`);
    const lookup=cache.prepare('SELECT result FROM counts_v1 WHERE digest=?');
    const today=day(now);
    let previous,pairs=0,matched=0,hits=0;
    for(const row of rows.iterate(new Date(now-15*86400000).toISOString())){
        if(day(row.stamp)>=today)continue;
        const entry=lookup.get(row.digest);
        if(!entry)continue;
        const boxes=JSON.parse(entry.result).boxes;
        const gap=row.offset_ms-previous?.offset_ms;
        if(row.clip===previous?.clip && row.digest!==previous.digest && gap>=1000 && gap<=10000 &&
            (boxes.length || previous.boxes.length)){
            matched+=matchCount(previous.boxes,boxes,overlap);
            hits+=previous.boxes.length+boxes.length;
            pairs++;
        }
        previous={...row,boxes};
    }
    return {pairs,repeatability:hits?Math.round(200*matched/hits):null};
}

function refresh(db,cache,now,overlap){
    const today=day(now);
    const revision=db.prepare('SELECT coalesce(max(id),0) AS id FROM stall_count_reference').get().id;
    const current=cache.prepare('SELECT revision FROM count_learning WHERE day=?').get(today);
    if(current?.revision===revision)return;
    const report=evaluate(references(db),today);
    report.video=current ? latest(cache).video : videoCheck(db,cache,now,overlap);
    cache.prepare('INSERT OR REPLACE INTO count_learning VALUES(?,?,?)').run(today,revision,JSON.stringify(report));
}

function comparison(db,cache,features,from,to){
    const revision=db.prepare('SELECT coalesce(max(id),0) AS id FROM stall_count_reference').get().id;
    const {model,...learning}=latest(cache,revision);
    const rows=references(db);
    const controls=rows.map(({features,...row})=>row);
    const prior=db.prepare('SELECT id,actual FROM stall_count_reference WHERE start=? AND stop=? ORDER BY id DESC LIMIT 1').get(from,to);
    const measured=controls.filter(r=>r.prediction!==null);
    const deviations=measured.map(r=>Math.abs(r.prediction-r.actual));
    return {features,referenceVersion:prior?.id ?? 0,actual:prior?.actual ?? null,
        estimatedCount:predict(model,features),controls,learning:{...learning,method:model.method,
            measured:measured.length,exact:deviations.filter(d=>d===0).length,
            mae:measured.length?deviations.reduce((s,d)=>s+d,0)/measured.length:null}};
}

module.exports={matchCount,initialize,save,describe,refresh,comparison,evaluate,predict};
