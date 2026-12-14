'use strict';

const {InputError,RetryConflict}=require('./sheep-ledger.cjs');
const minute=60000;
const exact=['Leer','Halbvoll','Voll'];
const endpoints=['Leer','Voll'];
const examplesPerLevel=8;
const broadWater=['Wasser sichtbar','Niedrig oder leer'];
const choices={'Tränker':[...exact,...broadWater],'Futterkrippe':[...exact,'Teilweise gefüllt']};
const maxAge={'Tränker':20,'Futterkrippe':150};
const emptyFeedMinutes=600;
const imageLimit=160;

// Keep qualitative labels intact. A visible water surface does not tell us the height.
function comparisonLevels(kind,examples){
    const available=new Set(examples.map(e=>e.level));
    if(exact.every(level=>available.has(level)))return exact;
    if(kind==='Futterkrippe' && available.has('Teilweise gefüllt') && !available.has('Halbvoll'))
        return ['Leer','Teilweise gefüllt','Voll'];
    if(endpoints.every(level=>available.has(level)))return endpoints;
    if(kind==='Tränker' && broadWater.every(level=>available.has(level)))return broadWater;
    return endpoints;
}
const clock=new Intl.DateTimeFormat('de-AT',{dateStyle:'medium',timeStyle:'medium',timeZone:'Europe/Vienna'});
function timedMessage(key,text,stamp){
    return {key,observed:stamp || null,text:text+(stamp?' Bild vom '+clock.format(new Date(stamp))+' Uhr (Wien).':'')};
}

function initialize(db){
    db.exec(`CREATE TABLE IF NOT EXISTS stall_feed_position(
        id INTEGER PRIMARY KEY CHECK(id=1),frame INTEGER REFERENCES stall_attempt(id),
        width INTEGER,height INTEGER,roi TEXT,version INTEGER);
        INSERT OR IGNORE INTO stall_feed_position SELECT 1,a.id,a.width,a.height,m.roi,m.version
            FROM stall_area m JOIN stall_attempt a ON a.id=m.frame WHERE m.kind='Futterkrippe'
            AND a.source IN ('Reolink','Videobild') AND a.width>0 AND a.height>0 ORDER BY a.id DESC LIMIT 1;
        CREATE VIEW IF NOT EXISTS stall_hd_area AS
            SELECT 'Tränker' AS kind,roi,width,height,version FROM stall_trough_position
            UNION ALL SELECT 'Futterkrippe',roi,width,height,version FROM stall_feed_position;
        CREATE TABLE IF NOT EXISTS stall_level_mark(
            id INTEGER PRIMARY KEY,frame INTEGER NOT NULL REFERENCES stall_attempt(id),
            kind TEXT NOT NULL,roi TEXT NOT NULL,level TEXT NOT NULL,created TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS stall_marks ON stall_level_mark(kind,roi,frame,id);
        -- Only human labels enter the training set. A correction supersedes the
        -- previous version even when the new label withdraws the example.
        CREATE VIEW IF NOT EXISTS stall_level_learning AS
            SELECT m.id,m.frame,m.kind,m.roi,m.level,m.created,m.level<>'Unklar' AS active,
                   a.digest,coalesce(a.observed,a.received) AS seen,a.observed IS NULL AS receivedOnly
            FROM stall_level_mark m JOIN stall_attempt a ON a.id=m.frame
            JOIN stall_hd_area p ON p.kind=m.kind AND p.roi=m.roi
            WHERE a.source IN ('Reolink','Videobild') AND a.digest IS NOT NULL AND a.detected IS NOT NULL
              AND a.width>=1920 AND a.height>=1080 AND a.width*p.height=a.height*p.width
              AND m.id=(SELECT max(id) FROM stall_level_mark
                  WHERE kind=m.kind AND roi=m.roi AND frame=m.frame);
        CREATE TRIGGER IF NOT EXISTS stall_mark_change AFTER INSERT ON stall_level_mark
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_feed_add AFTER INSERT ON stall_feed_position
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_feed_edit AFTER UPDATE ON stall_feed_position
          BEGIN UPDATE stall_version SET revision=revision+1; END;`);
}

function mark(db,{frame,kind,level,version,areaVersion}){
    if(!Object.hasOwn(choices,kind) || ![...choices[kind],'Unklar'].includes(level) || !Number.isSafeInteger(frame))
        throw new InputError('Bitte Bild und Füllstand prüfen.');
    const area=db.prepare(`SELECT p.* FROM stall_hd_area p JOIN stall_attempt a ON a.id=?
        WHERE p.kind=? AND a.width>=1920 AND a.height>=1080 AND a.width*p.height=a.height*p.width
        AND a.source IN ('Reolink','Videobild') AND a.detected IS NOT NULL AND a.digest IS NOT NULL`).get(frame,kind);
    if(!area || area.version!==areaVersion)throw new RetryConflict('Bildbereich geändert. Bitte neu laden.');
    const prior=db.prepare('SELECT id,level FROM stall_level_mark WHERE frame=? AND kind=? AND roi=? ORDER BY id DESC LIMIT 1')
        .get(frame,kind,area.roi);
    if(prior?.level===level)return prior.id;
    if((prior?.id || 0)!==version)throw new RetryConflict('Füllstand bereits geändert. Bitte neu laden.');
    return Number(db.prepare('INSERT INTO stall_level_mark(frame,kind,roi,level,created) VALUES(?,?,?,?,?)')
        .run(frame,kind,area.roi,level,new Date().toISOString()).lastInsertRowid);
}

function distance(a,b){
    if(!a?.length || a.length!==b?.length)return Infinity;
    let sum=0;
    for(let i=0;i<a.length;i++)sum+=Math.abs(a[i]-b[i]);
    return sum/a.length;
}

function classify(sample,examples,levels){
    const unknown=reason=>({level:'Unklar',reason});
    if(!sample)return unknown('Bildbereich fehlt oder ist zu klein.');
    const ranked=levels.map(level=>{
        const values=examples.filter(e=>e.level===level).map(e=>({...e,error:distance(sample,e.sample)}));
        return values.sort((a,b)=>a.error-b.error)[0];
    });
    if(ranked.some(v=>!v))return unknown('Vergleichsbilder fehlen für '+levels.filter((_,i)=>!ranked[i]).join(', ')+'.');
    const [best,other]=ranked.sort((a,b)=>a.error-b.error);
    // Without a half-full reference, accept only close matches to an endpoint.
    const binary=levels.length===2 && levels.includes('Leer') && levels.includes('Voll');
    const separation=distance(best.sample,other.sample);
    const maxFraction=binary ? 0.25 : 0.4;
    if(!Number.isFinite(separation) || best.error>(binary?8:12) ||
        other.error-best.error<7 || best.error>maxFraction*separation){
        const result=unknown('Bildvergleich nicht eindeutig.');
        // Show a tentative trend separately. It never counts as alarm evidence.
        if(Number.isFinite(separation) && best.error<=7 && other.error-best.error>=5)
            result.hint={level:best.level,reference:best.frame};
        return result;
    }
    return {level:best.level,reason:'Bildvergleich mit Lernbild '+best.frame+'.',reference:best.frame};
}

function covered([l,t,r,b],boxes){
    return boxes.some(({box:[x,y,u,v]})=>Math.max(0,Math.min(u,r)-Math.max(x,l))*
        Math.max(0,Math.min(v,b)-Math.max(y,t))>.08*(r-l)*(b-t));
}

function trainingSet(kind,latest,readSample){
    const counts=new Map(choices[kind].map(level=>[level,{level,saved:0,used:0}]));
    const examples=[];
    for(const mark of latest.values()){
        if(!mark.active)continue;
        const group=counts.get(mark.level);
        if(!group)continue;
        group.saved++;
        if(group.used>=examplesPerLevel)continue;
        const sample=readSample(mark.digest);
        if(!sample?.length)continue;
        examples.push({...mark,sample});
        group.used++;
    }
    const compare=comparisonLevels(kind,examples);
    const missing=compare.filter(level=>!counts.get(level).used);
    const status=missing.length
        ? 'Noch ein Lernbild für '+missing.map(level=>'„'+level+'“').join(' und ')+' nötig.'
        : compare===endpoints ? 'Vergleich für Leer und Voll aktiv. Halbvoll kann ergänzt werden.'
        : 'Bildvergleich aktiv · '+compare.join(', ')+'.';
    const levels=[...counts.values()].filter(c=>exact.includes(c.level) || c.saved);
    const references=examples.map(({frame,level,seen,receivedOnly})=>({frame,level,seen,receivedOnly}));
    return {examples,compare,learning:{levels,references,missing,status,limit:examplesPerLevel}};
}

// One starting point per emptying cycle. Only manual, timed observations of
// the same region may teach a duration. Unknown periods and refills break it.
function emptyForecast(kind,marks,level,seen){
    if(!['Voll','Halbvoll'].includes(level))return null;
    const history=[...marks.values()].filter(m=>!m.receivedOnly && m.seen<seen)
        .sort((a,b)=>a.seen.localeCompare(b.seen));
    const durations=[];
    let start=null,last=null,previous;
    for(const mark of history){
        const time=Date.parse(mark.seen);
        if(!mark.active || !exact.includes(mark.level) || time-last>maxAge[kind]*minute ||
            exact.indexOf(mark.level)>exact.indexOf(previous))start=null;
        if(mark.level===level)start??=time;
        if(start!==null && mark.level==='Leer'){
            if(time>start)durations.push(time-start);
            start=null;
        }
        last=time;
        previous=mark.level;
    }
    const cycles=durations.length;
    if(cycles<3)return {cycles};
    durations.sort((a,b)=>a-b);
    const median=(durations[Math.floor(cycles/2)]+durations[Math.floor((cycles-1)/2)])/2;
    return {cycles,minutes:Math.round(median/minute),until:new Date(Date.parse(seen)+median).toISOString()};
}

function imageForecast(row,manual,data,box,kind,examples,sample){
    // A reference must never predict itself, even under a different frame ID.
    if(manual && !manual.active)return {level:'Unklar',reason:'Für dieses Bild zurückgenommen.'};
    if(row.detected===null || !data?.boxes)return {level:'Unklar',reason:'Bildauswertung ausstehend.'};
    if(covered(box,data.boxes))return {level:'Unklar',reason:'Bereich möglicherweise verdeckt.'};
    const training=examples.filter(e=>e.digest!==row.digest);
    const stages=comparisonLevels(kind,training);
    return classify(sample(data),training,stages);
}

function measure(db,cache,rows,requested,observe){
    const areas=db.prepare('SELECT * FROM stall_hd_area ORDER BY kind').all();
    const read=cache?.prepare('SELECT areas,samples,result FROM details_v1 LEFT JOIN counts_v1 USING(digest) WHERE digest=?');
    const samples=new Map();
    function lookup(digest){
        if(!samples.has(digest)){
            const data=read?.get(digest);
            samples.set(digest,data && {areas:JSON.parse(data.areas),values:JSON.parse(data.samples),
                boxes:data.result && JSON.parse(data.result).boxes});
        }
        return samples.get(digest);
    }
    const marks=db.prepare('SELECT * FROM stall_level_learning WHERE kind=? ORDER BY id DESC');
    for(const area of areas){
        const {kind,roi,version}=area,box=JSON.parse(roi),levels=choices[kind];
        const latest=new Map(marks.all(kind).map(m=>[m.frame,m]));
        const sample=data=>data?.areas.some(([k,r])=>k===kind && r===roi) && data.values[kind];
        const {examples,compare,learning}=trainingSet(kind,latest,digest=>sample(lookup(digest)));
        const target=requested ? Number(requested) : rows.find(r=>r.detected!==null)?.id;
        let selectedForecast;
        for(const row of rows){
            if(row.width*area.height!==row.height*area.width)continue;
            const manual=latest.get(row.id);
            let result,visibleSample;
            if(manual){
                const reason=!manual.active ? 'Manuell als unklar markiert. Kein Lernbild.'
                    : examples.some(e=>e.frame===row.id) ? 'Manuell bestätigt und als Lernbild ausgewählt.'
                    : 'Manuell bestätigt. Derzeit kein aktives Vergleichsbild.';
                result={level:manual.level,reason};
            }else{
                const data=lookup(row.digest);
                if(row.detected===null || !data?.boxes)result={level:'Unklar',reason:'Bild nicht auswertbar oder Auswertung ausstehend.'};
                else if(covered(box,data.boxes))result={level:'Unklar',reason:'Möglicherweise verdeckt.'};
                else {
                    visibleSample=sample(data);
                    result=classify(visibleSample,examples,compare);
                }
            }
            if(observe){
                observe(row,area,result,manual,visibleSample,examples,learning);
                continue;
            }
            const item={kind,box,learning,areaVersion:version,version:manual?.id || 0,options:[...levels,'Unklar'],...result};
            row.levels.push(item);
            if(row.id===target){
                const prediction=manual ? imageForecast(row,manual,lookup(row.digest),box,kind,examples,sample) : result;
                selectedForecast=item.forecast={...prediction};
                if(row.observed)item.empty=emptyForecast(kind,latest,item.level,row.observed);
            }else if(selectedForecast && !manual && row.observed && (result.reference || result.hint)){
                selectedForecast.previous={frame:row.id,seen:row.observed,level:result.hint?.level || result.level,
                    tentative:Boolean(result.hint),reference:result.hint?.reference || result.reference};
                selectedForecast=null;
            }
        }
    }
    return rows;
}

// Only consecutive observations count, including every sample within a clip.
function alerts(rows,water,now=Date.now()){
    const messages=[];
    const state=(row,kind)=>row.levels.find(l=>l.kind===kind)?.level;
    const hd=rows.find(row=>!row.receivedOnly && Date.parse(row.seen)<=now && choices['Tränker'].includes(state(row,'Tränker')));
    const evidence=hd && {observed:hd.seen,level:state(hd,'Tränker')};
    const last=[evidence,water].filter(v=>v && v.level!=='Unklar' && Date.parse(v.observed)<=now)
        .sort((a,b)=>Date.parse(b.observed)-Date.parse(a.observed))[0];
    if(last?.level==='Niedrig oder leer' || last?.level==='Leer')
        messages.push(timedMessage('water-low','Selbsttränker niedrig oder leer gemeldet. Bitte sofort vor Ort prüfen.',last.observed));
    else if(!last || now-Date.parse(last.observed)>=maxAge['Tränker']*minute)
        messages.push(timedMessage('water-check','Wasserstand und Nachfluss vor Ort prüfen. Keine sichere aktuelle Bildbeurteilung.',last?.observed));
    let previous=now,start=null,end=null;
    for(const row of rows){
        const time=Date.parse(row.seen);
        if(row.receivedOnly || !Number.isFinite(time) || time>now || (end===null && now-time>=maxAge['Futterkrippe']*minute) ||
            previous-time>maxAge['Futterkrippe']*minute || state(row,'Futterkrippe')!=='Leer')break;
        end??=time;start=previous=time;
    }
    if(start!==null && end-start>=emptyFeedMinutes*minute)
        messages.push(timedMessage('feed-empty','Futterkrippe seit mindestens 10 Stunden wiederholt leer erkannt. Bitte prüfen.',new Date(end).toISOString()));
    return messages;
}

function overview(db,cache,requested,now=Date.now()){
    const query=`SELECT id,width,height,detected,digest,observed,received,observed IS NULL AS receivedOnly,coalesce(observed,received) AS seen
        FROM stall_attempt WHERE width>=1920 AND height>=1080 AND digest IS NOT NULL
        AND source IN ('Reolink','Videobild')`;
    const checkedAt=new Date(now).toISOString();
    const read=(condition,...params)=>measure(db,cache,db.prepare(query+condition)
        .all(...params).map(row=>({...row,levels:[]})),requested);
    const rows=read(' AND seen<=? ORDER BY seen DESC,id DESC LIMIT ?',checkedAt,imageLimit);
    // Five frames every ten minutes can fill the image picker in under six hours.
    // Only read older evidence if the empty streak can still reach the warning threshold.
    let evidence=rows;
    if(rows.length===imageLimit){
        const latest=Date.parse(rows[0].seen),oldest=rows.at(-1);
        const threshold=latest-emptyFeedMinutes*minute;
        if(now-latest<maxAge.Futterkrippe*minute && Date.parse(oldest.seen)>threshold &&
            rows.every(row=>!row.receivedOnly && row.levels.some(l=>l.kind==='Futterkrippe' && l.level==='Leer'))){
            const since=new Date(threshold-maxAge.Futterkrippe*minute).toISOString();
            evidence=rows.concat(read(' AND seen>=? AND (seen,id)<(?,?) ORDER BY seen DESC,id DESC',
                since,oldest.seen,oldest.id));
        }
    }
    const water=db.prepare(`SELECT observed,level FROM (
        SELECT observed,level FROM stall_water_result WHERE level<>'Unklar'
        UNION ALL SELECT a.observed,r.level FROM stall_water_reference r JOIN stall_attempt a ON a.id=r.frame
        WHERE a.source IN ('Reolink','Videobild') AND r.id=(SELECT max(id) FROM stall_water_reference WHERE frame=r.frame))
        WHERE observed<=? ORDER BY observed DESC LIMIT 1`).get(checkedAt);
    const usable=rows.filter(r=>r.detected!==null);
    let selected=requested ? usable.find(r=>r.id===Number(requested)) : usable[0];
    // A reference can outlive the 160-frame picker. Opening it for correction
    // must not add old observations to the current alert history.
    if(!selected && Number.isSafeInteger(Number(requested)) && Number(requested)>0){
        [selected]=read(' AND id=? AND detected IS NOT NULL AND seen<=?',Number(requested),checkedAt);
        if(selected)usable.push(selected);
    }
    const picture=selected && view(selected,selected.levels,now);
    if(picture)picture.labels=require('./sheep-water.cjs').labels(db,picture.id);
    return {picture,checkedAt,
        images:usable.map(({id,seen,receivedOnly})=>({id,seen,receivedOnly})),alerts:alerts(evidence,water,now)};
}

function view(row,levels,now){
    const {id,width,height,seen,observed,received,receivedOnly}=row;
    const age=now-Date.parse(seen);
    return {id,width,height,seen,observed,received,receivedOnly,levels:levels.map(item=>({
        ...item,frame:id,seen,receivedOnly,maxAgeMinutes:maxAge[item.kind],
        stale:Boolean(receivedOnly) || !(age>=0 && age<maxAge[item.kind]*minute)
    }))};
}

// A partial download can decode into a green or white rectangle. Keep
// its record in the evidence and picker, but never prefer it as a still.
function latestCamera(db,cache,checkedAt,hd=false){
    const ready=cache?.prepare("SELECT 1 FROM sqlite_master WHERE name='level_crops_v1'").get();
    const broken=ready && cache.prepare('SELECT 1 FROM level_crops_v1 WHERE digest=? AND feed IS NULL AND water IS NULL');
    const limit=hd?' AND width>=1920 AND height>=1080':'';
    const rows=db.prepare(`SELECT id,width,height,observed,received,digest,observed IS NULL AS receivedOnly,
        coalesce(observed,received) AS seen FROM stall_attempt INDEXED BY stall_count_time
        WHERE source IN ('Reolink','Videobild') AND digest IS NOT NULL AND detected IS NOT NULL
        AND width>0 AND height>0 AND coalesce(observed,received)<=?`+limit+' ORDER BY seen DESC,id DESC');
    for(const row of rows.iterate(checkedAt)){
        if(!broken?.get(row.digest))return row;
    }
}

function monitor(db,cache,now=Date.now()){
    const time=new Date(now).toISOString();
    const newest=latestCamera(db,cache,time);
    const hd=newest?.width>=1920 && newest.height>=1080 ? newest : latestCamera(db,cache,time,true);
    const report=overview(db,cache,hd?.id,now);
    const {alerts,checkedAt}=report,picture=hd?report.picture:null;
    let recent=null;
    if(newest && (!picture || newest.seen>picture.seen)){
        const areas=db.prepare('SELECT kind,roi FROM stall_hd_area WHERE width*?=height*? ORDER BY kind')
            .all(newest.height,newest.width);
        // Never attach an old HD verdict to a new lower-resolution photo.
        recent=view(newest,areas.map(a=>({kind:a.kind,box:JSON.parse(a.roi),level:'Unklar'})),now);
    }
    return {picture,recent,alerts,checkedAt};
}
module.exports={latestCamera,measure,distance,emptyForecast,initialize,mark,overview,monitor,alerts,classify,covered,comparisonLevels};
