'use strict';

const {DatabaseSync}=require('node:sqlite');
const path=require('node:path');
const learning=require('./sheep-count-learning.cjs');
const {InputError,summary}=require('./sheep-ledger.cjs');

function overlap(a,b) {
    const w=Math.min(a[2],b[2])-Math.max(a[0],b[0]);
    const h=Math.min(a[3],b[3])-Math.max(a[1],b[1]);
    if(w<=0 || h<=0)return 0;
    const areaA=(a[2]-a[0])*(a[3]-a[1]);
    const areaB=(b[2]-b[0])*(b[3]-b[1]);
    const iou=w*h/(areaA+areaB-w*h);
    // A zoomed view can show just the head of an already counted sheep.
    return w*h>=.86*Math.min(areaA,areaB) ? Math.max(iou,.45) : iou;
}

function frameReader(db) {
    const detections=db.prepare('SELECT slot,score,box FROM stall_detection WHERE frame=? ORDER BY slot');
    const reviews=db.prepare(`SELECT slot,verdict,animal,body_box,roi FROM stall_review
        WHERE id IN (SELECT max(id) FROM stall_review WHERE frame=? GROUP BY slot)`);
    return id=>({detections:detections.all(id),reviews:reviews.all(id)});
}

function countBoxes({detections,reviews},views,searchViews) {
    const originals=new Map(detections.map(d=>[d.slot,JSON.parse(d.box)]));
    const excluded=[],animals=new Set(),boxes=[];
    let confirmed=0;
    for(const review of reviews) {
        const original=originals.get(review.slot);
        const box=JSON.parse(review.body_box || 'null') || original || JSON.parse(review.roi || 'null');
        if(original)excluded.push(original);
        if(box)excluded.push(box);
        originals.delete(review.slot);
        if(review.verdict!=='Schaf' || (review.animal && animals.has(review.animal)))continue;
        if(review.animal)animals.add(review.animal);
        confirmed++;
        if(box)boxes.push({box,strong:true});
    }

    const candidates=[];
    for(const d of detections) {
        if(originals.has(d.slot))candidates.push({score:d.score,box:originals.get(d.slot),view:0});
    }
    views.slice(0,6).forEach((hits,index)=>{
        for(const [score,box] of hits)candidates.push({score,box,view:index+1});
    });
    candidates.sort((a,b)=>b.score-a.score);
    const groups=[];
    for(const hit of candidates) {
        if(excluded.some(box=>overlap(box,hit.box)>=.40))continue;
        let match=null,best=.39;
        for(const group of groups){
            const similarity=overlap(group.box,hit.box);
            if(similarity>best){best=similarity;match=group;}
        }
        // Each transformation gets at most one vote for the same animal.
        if(match)match.votes.add(hit.view);
        else groups.push({box:hit.box,score:hit.score,votes:new Set([hit.view])});
    }
    const unmarked=confirmed-boxes.length;
    const weak=[];
    for(const {box,score,votes} of groups) {
        const strong=score>=.68 || (votes.size>=3 && score>=.35);
        if(strong || !views.length || (votes.size>=2 && score>=.26) || (votes.size>=3 && score>=.20))
            boxes.push({box,strong});
        else if(score>=.24)weak.push({box,score});
    }
    const pending=weak.filter(hit=>!boxes.some(body=>overlap(body.box,hit.box)>.2));
    if(views.length>6)pending.push(...shadowCandidates(views.slice(6),boxes,excluded));
    if(searchViews && !unmarked)pending.push(...searchCandidates(searchViews,boxes,excluded));
    return {boxes,unmarked,confirmed,animalIds:[...animals],pending};
}

// Only a separate, repeated position can count. A single exposure needs
// a strong body in another frame. Paired exposures can support one another.
function searchCandidates([light,mirror],boxes,excluded){
    const occupied=boxes.map(hit=>hit.box).concat(excluded);
    const clear=box=>!occupied.some(other=>overlap(other,box)>.15);
    const hits=[];
    for(const [score,box] of light){
        if(!clear(box))continue;
        const match=mirror.find(([other,region])=>Math.min(score,other)>=.4 &&
            overlap(box,region)>=.60 && clear(region));
        if(match)hits.push({box,score:Math.min(score,match[0]),search:true});
    }
    for(const [score,box] of [...light,...mirror]){
        if(score>=.5 && clear(box) && !hits.some(hit=>overlap(hit.box,box)>.15))
            hits.push({box,score,search:true,single:true});
    }
    return hits;
}

// Look for a distinct, repeated body at a location the normal passes missed.
// An extra box can overlap a neighbour only if the contrast pass detected both.
function shadowCandidates(views,boxes,excluded){
    const pending=[];
    for(const view of views){
        for(const [score,box] of view){
            if(score<.24 || excluded.some(region=>overlap(region,box)>.2))continue;
            const conflicts=boxes.filter(b=>overlap(b.box,box)>.2);
            if(conflicts.some(body=>overlap(body.box,box)>.55))continue;
            const supportOnly=conflicts.some(body=>score<.34 || overlap(body.box,box)>.49 ||
                !view.some(([s,b])=>s>=.4 && b!==box && overlap(b,body.box)>.70));
            pending.push({box,score,supportOnly});
        }
    }
    return pending;
}

function recoverBodies(frames) {
    // All support comes from the same short clip. Never copy a position into
    // a frame which has no local detection or a conflicting manual review.
    const additions=new Map();
    for(const [index,frame] of frames.entries()){
        if(!frame.clip || !frame.pending?.length || frame.unmarked)continue;
        const matches=[];
        for(const direction of [-1,1]){
            for(let i=index+direction;frames[i];i+=direction){
                const other=frames[i],gap=Math.abs(other.time-frame.time);
                if(gap>5000)break;
                if(gap<900 || other.clip!==frame.clip || other.digest===frame.digest || other.unmarked)continue;
                for(const hit of frame.pending){
                    if(hit.supportOnly)continue;
                    if(hit.single){
                        if(other.boxes.some(b=>b.strong && overlap(hit.box,b.box)>=.65))matches.push(hit);
                        continue;
                    }
                    const valid=candidate=>overlap(hit.box,candidate.box)>=.6 &&
                        (candidate.strong || Math.max(hit.score,candidate.score)>=.32);
                    // An extra search must not promote a single weak detection.
                    if(other.boxes.some(valid) || other.pending?.some(candidate=>
                        !candidate.single && Boolean(hit.search)===Boolean(candidate.search) && valid(candidate)))matches.push(hit);
                }
            }
        }
        const accepted=[];
        for(const hit of matches.sort((a,b)=>b.score-a.score)){
            if(!accepted.some(b=>overlap(b.box,hit.box)>.2))accepted.push(hit);
        }
        if(accepted.length)additions.set(frame,accepted);
    }
    for(const [frame,hits] of additions){
        for(const hit of hits)frame.boxes.push({box:hit.box,strong:false,temporal:true,...(hit.search?{search:true}:{})});
        frame.raw+=hits.length;
    }
}

function countInterval(query, endTime) {
    const {from,to,minutes}=query;
    if (from!==undefined || to!==undefined) {
        const valid=value=>typeof value==='string' && Number.isFinite(Date.parse(value)) &&
            new Date(value).toISOString()===value;
        if (minutes!==undefined || !valid(from) || !valid(to) || from>=to)
            throw new InputError('Bitte Beginn und Ende des Zeitraums prüfen.');
        return {from,to};
    }
    const duration=minutes ?? '60';
    if (typeof duration!=='string' || !/^[1-9]\d{0,6}$/.test(duration))
        throw new InputError('Bitte ein gültiges Intervall in Minuten wählen.');
    return {from:new Date(endTime-Number(duration)*60000).toISOString(),to:new Date(endTime).toISOString()};
}

function nearbySupport(frames,index) {
    // Look both ways in the time-ordered sequence. Ignore near-identical timestamps.
    const frame=frames[index],minimum=Math.ceil(frame.raw*.8);
    // Small previews lose detail at the far wall. For a strong HD peak,
    // require two comparable previews at least a minute apart.
    const strongHD=frame.width>=1920 && frame.height>=1080 &&
        frame.boxes.filter(b=>b.strong).length>=frame.raw*.85;
    let first=Infinity,last=-Infinity;
    for(const direction of [-1,1]){
        for(let i=index+direction;frames[i];i+=direction){
            const distance=Math.abs(frame.time-frames[i].time);
            if(distance>30*60000)break;
            if(distance<1000)continue;
            if(frames[i].raw>=minimum)return 'repeated';
            if(strongHD && frames[i].width<1920 && frames[i].raw>=frame.raw*.75){
                first=Math.min(first,frames[i].time);
                last=Math.max(last,frames[i].time);
                if(last-first>=60000)return 'previews';
            }
        }
    }
    return false;
}

function estimate(frames) {
    // Count simultaneous animals only. Do not combine positions or IDs across timestamps.
    const minimum=frames.reduce((n,f)=>Math.max(n,f.confirmed),0);
    let best=null,latest=null;
    for(const [index,frame] of frames.entries()) {
        const support=frame.raw>0 && nearbySupport(frames,index);
        const supported=Boolean(support);
        const boxes=supported ? frame.boxes : frame.boxes.filter(hit=>hit.strong);
        const count=boxes.length+frame.unmarked;
        if(!index)latest={time:frame.observed || frame.received,count:count || null,supported};
        if(!count || count<minimum)continue;
        // Prefer a repeated level to an isolated high count. On ties keep the more recent image.
        if(best && best.supported && !supported)continue;
        if(best && best.supported===supported && best.count>=count)continue;
        best={id:frame.id,observed:frame.observed,received:frame.received,count,supported,previewSupport:support==='previews',
            confirmed:frame.confirmed,unmarked:frame.unmarked,
            fragments:frame.fragments || [],weak:boxes.filter(hit=>!hit.strong && !hit.headOnly).length,
            temporal:boxes.filter(hit=>hit.temporal).length,
            searched:boxes.filter(hit=>hit.search).length,
            hornPairs:boxes.filter(hit=>hit.horns).length,additionalHeads:boxes.filter(hit=>hit.headOnly).length,
            boxes:boxes.map(({box,headOnly,temporal,search},i)=>({slot:i+1,box,
                ...(headOnly?{headOnly}:{}),...(temporal?{temporal}:{}),...(search?{search}:{})}))};
    }
    return {picture:best,latest};
}

function suppressFragments(frames){
    // A weak head-sized crop at the edge of a stable body can otherwise count twice.
    const size=([l,t,r,b])=>(r-l)*(b-t);
    const clips=new Map();
    for(const frame of frames){
        if(!frame.clip)continue;
        if(!clips.has(frame.clip))clips.set(frame.clip,[]);
        clips.get(frame.clip).push(frame);
    }
    for(const group of clips.values())for(const frame of group){
        const nearby=group.filter(f=>f!==frame &&
            Math.abs(f.time-frame.time)<=5000 && Math.abs(f.time-frame.time)>=900);
        if(!nearby.length)continue;
        frame.fragments=[];
        frame.boxes=frame.boxes.filter(hit=>{
            if(hit.strong)return true;
            const [x,y,r,b]=hit.box;
            const small=size(hit.box);
            const matching=frame.boxes.find(body=>{
                if(!body.strong || small>.25*size(body.box))return false;
                const [l,t,u,v]=body.box;
                const shared=Math.max(0,Math.min(u,r)-Math.max(l,x))*Math.max(0,Math.min(v,b)-Math.max(t,y));
                return shared>=.60*small && nearby.some(f=>f.boxes.some(h=>h.strong && overlap(h.box,body.box)>.60));
            });
            if(!matching || nearby.some(f=>f.boxes.some(h=>overlap(h.box,hit.box)>.50)))return true;
            frame.fragments.push(hit.box);
            frame.raw--;
            return false;
        });
    }
}

function addHornEvidence(frames) {
    for(const frame of frames){
        if(!frame.heads?.length)continue;
        frame.separate=[];
        for(const head of frame.heads){
            const near=([x,y,r,b])=>{
                const cx=(head[0]+head[2])/2, cy=(head[1]+head[3])/2;
                const margin=(head[2]-head[0])*.25;
                return cx>=x-margin && cx<=r+margin && cy>=y-margin && cy<=b+margin;
            };
            const body=frame.boxes.find(hit=>near(hit.box));
            if(body)body.horns=true;
            else if(!frame.unmarked && !frame.excluded.some(near))frame.separate.push(head);
        }
    }
    // A separate horn pair only counts when visible apart from all bodies twice in one clip.
    for(const [index,frame] of frames.entries()){
        if(!frame.clip || !frame.separate?.length)continue;
        const neighbors=[];
        for(const direction of [-1,1]){
            for(let i=index+direction; frames[i]; i+=direction){
                const other=frames[i],dt=Math.abs(frame.time-other.time);
                if(dt>5000)break;
                if(dt>=900 && frame.clip===other.clip && other.separate)neighbors.push(...other.separate);
            }
        }
        for(const box of frame.separate){
            if(!neighbors.some(other=>overlap(box,other)>=.55))continue;
            if(frame.boxes.some(hit=>overlap(hit.box,box)>.15))continue;
            frame.boxes.push({box,strong:false,horns:true,headOnly:true});
            frame.raw++;
        }
    }
}

function readFrames(db,cache,from,to,hd=false,limit=Infinity){
    const images=db.prepare(`SELECT a.id,a.observed,a.received,a.digest,a.width,a.height,
        (SELECT min(clip) FROM stall_clip_sample WHERE frame=a.id) AS clip,
        coalesce((SELECT max(id) FROM stall_review WHERE frame=a.id),0) AS revision
        FROM stall_attempt a INDEXED BY stall_count_time
        WHERE a.source IN ('Reolink','Videobild') AND a.digest IS NOT NULL AND a.detected IS NOT NULL
          ${hd?'AND a.width>=1920 AND a.height>=1080':''}
          AND coalesce(a.observed,a.received)>=? AND coalesce(a.observed,a.received)<?
        ORDER BY coalesce(a.observed,a.received) DESC,a.id DESC`);
    const lookup=cache?.prepare('SELECT result FROM counts_v1 WHERE digest=? AND revision=?');
    const storedViews=cache?.prepare('SELECT v.views,s.views AS extra FROM views_v1 v LEFT JOIN search_views s USING(digest) WHERE v.digest=?');
    const details=cache?.prepare('SELECT heads'+(hd?',sharpness':'')+' FROM details_v1 WHERE digest=?');
    const readFrame=frameReader(db);
    const frames=[],animals=new Set();
    let enhanced=0,highResolution=0;
    for(const row of images.iterate(from,to)){
        if(frames.length>=limit)break;
        if(row.width>=1920 && row.height>=1080)highResolution++;
        const cached=lookup?.get(row.digest,row.revision);
        if(cached)enhanced++;
        // Keep detail detections available between a correction and the next timer run.
        const views=!cached && row.revision && storedViews?.get(row.digest);
        const result=cached ? JSON.parse(cached.result) : countBoxes(readFrame(row.id),
            views ? JSON.parse(views.views) : [],views?.extra && JSON.parse(views.extra));
        for(const id of result.animalIds)animals.add(id);
        const extra=row.width>=1920 && row.height>=1080 && details?.get(row.digest);
        if(extra){
            row.heads=JSON.parse(extra.heads);
            if(hd)row.sharpness=JSON.parse(extra.sharpness);
            row.excluded=[];
            if(row.revision){
                const {detections,reviews}=readFrame(row.id);
                row.excluded=reviews.flatMap(r=>[r.body_box,r.roi].filter(Boolean).map(v=>JSON.parse(v)));
                for(const d of detections)if(reviews.some(r=>r.slot===d.slot))row.excluded.push(JSON.parse(d.box));
            }
        }
        frames.push({...row,...result,time:Date.parse(row.observed || row.received),
            raw:result.boxes.length+result.unmarked});
    }
    suppressFragments(frames.filter(f=>f.clip && f.width>=1920));
    recoverBodies(frames);
    addHornEvidence(frames);
    return {frames,enhanced,highResolution,animals};
}

// A second independent recording is required before reducing the search
// effort. Adjacent frames or a similar (but lower) peak are not sufficient.
function repeatedPeak(frames,picture){
    if(!picture?.supported)return false;
    const best=frames.find(f=>f.id===picture.id);
    return frames.some(other=>other.raw===picture.count && other.digest!==best.digest &&
        (!best.clip || other.clip!==best.clip) && Math.abs(other.time-best.time)>=60000);
}

function searchEvidence(frames){
    const found=frames.find(f=>f.boxes.some(b=>b.search));
    if(!found)return null;
    return {id:found.id,time:found.observed || found.received,
        boxes:found.boxes.filter(b=>b.search).map(b=>b.box)};
}

function autoCount(db,query={},endTime=Date.now(),cache=null) {
    const {from,to}=countInterval(query,endTime);
    const registered=db.prepare('SELECT count(*) AS total FROM stall_animal WHERE deleted_at IS NULL').get().total;
    const {frames,enhanced,highResolution,animals}=readFrames(db,cache,from,to);
    const {picture,latest}=estimate(frames);
    if(picture){
        const {areas,labels}=require('./sheep-water.cjs');
        picture.areas=areas(db,picture.id);
        picture.labels=labels(db,picture.id);
        picture.initial=db.prepare('SELECT detected FROM stall_attempt WHERE id=?').get(picture.id).detected;
    }
    const lastRun=cache?.prepare('SELECT checked FROM count_status WHERE id=1').get()?.checked || null;
    const age=Date.now()-Date.parse(lastRun);
    const running=age>=0 && age<180000;
    return {from,to,registered,frames:frames.length,enhanced,highResolution,lastRun,running,
        repeatedPeak:repeatedPeak(frames,picture),searchEvidence:searchEvidence(frames),
        animalIds:[...animals].sort((a,b)=>a-b),distinctAnimals:animals.size,
        ...learning.comparison(db,cache,learning.describe(frames,picture,from,to),from,to),picture,latest};
}

function openCache(directory){
    const cache=new DatabaseSync(path.join(directory,'zaehlung.sqlite'));
    cache.exec(`PRAGMA busy_timeout=3000;
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS details_v1(digest TEXT PRIMARY KEY,heads TEXT,sharpness TEXT,areas TEXT,samples TEXT);
        CREATE TABLE IF NOT EXISTS views_v1(digest TEXT PRIMARY KEY,views TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS counts_v1(digest TEXT PRIMARY KEY,revision INTEGER NOT NULL,result TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS count_learning(day TEXT PRIMARY KEY,revision INTEGER NOT NULL,report TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS search_views(digest TEXT PRIMARY KEY,checked INTEGER NOT NULL,views TEXT);
        CREATE INDEX IF NOT EXISTS search_checked ON search_views(checked);
        CREATE TABLE IF NOT EXISTS search_run(id INTEGER PRIMARY KEY CHECK(id=1),checked INTEGER NOT NULL,
            due INTEGER NOT NULL,scanned INTEGER NOT NULL,failed INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS count_status(id INTEGER PRIMARY KEY CHECK(id=1),checked TEXT NOT NULL,result TEXT NOT NULL)`);
    return cache;
}

function searchPeriod(target,from,to,picture){
    const count=picture?.count ?? null;
    return {target,from,to,count,gap:count===null || target===null?null:target-count,
        supported:picture?.supported ?? false,added:picture?.searched || 0,
        imageTime:picture?.observed || picture?.received || null};
}

function searchReport(db,cache,report,now){
    const target=summary(db).count;
    const recent=searchPeriod(target,report.from,report.to,report.picture);
    recent.repeated=recent.gap===0 && report.repeatedPeak &&
        report.latest.count===target && now-Date.parse(recent.imageTime)<=1200000;
    // Re-evaluate only the latest field count, never substitute that historical
    // maximum for the current hour or for the original training prediction.
    const reference=report.controls[0];
    let control=null;
    if(reference){
        const {from,to,actual}=reference;
        const {frames}=readFrames(db,cache,from,to);
        control=searchPeriod(actual,from,to,estimate(frames).picture);
    }
    const last=cache.prepare('SELECT * FROM search_run WHERE id=1').get();
    const inspected=cache.prepare('SELECT count(*) AS n FROM search_views WHERE checked>=? AND views IS NOT NULL')
        .get(now/1000-86400).n;
    const iso=seconds=>new Date(seconds*1000).toISOString();
    return {recent,control,evidence:report.searchEvidence,latest:report.latest?.time || null,frames:report.frames,inspected,
        checked:last?iso(last.checked):null,due:last?iso(last.due):null,
        scanned:last?.scanned || 0,failed:last?.failed || 0};
}

function searchStatus(cache,target,now=Date.now()){
    const row=cache?.prepare('SELECT checked,result FROM count_status WHERE id=1').get();
    if(!row)return null;
    const {search}=JSON.parse(row.result);
    if(!search || search.recent.target!==target)return null;
    const age=now-Date.parse(row.checked);
    const running=age>=0 && age<180000 && (!search.due || now-Date.parse(search.due)<180000);
    return {...search,running,stale:!search.latest || now-Date.parse(search.latest)>1200000};
}

function updateCounts(db,cache,now=Date.now()) {
    // The timer can run while Node-RED is still migrating the ledger.
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stall_count_reference'").get())return 0;
    const extra=cache.prepare('SELECT views FROM search_views WHERE digest=?');
    const read=cache.prepare(`SELECT v.views FROM views_v1 v LEFT JOIN counts_v1 c USING(digest)
        WHERE v.digest=? AND (c.revision IS NULL OR c.revision<>?)`);
    const readFrame=frameReader(db);
    const write=cache.prepare('INSERT OR REPLACE INTO counts_v1 VALUES(?,?,?)');
    const images=db.prepare(`SELECT a.id,a.digest,coalesce((SELECT max(id) FROM stall_review WHERE frame=a.id),0) AS revision
        FROM stall_attempt a WHERE source IN ('Reolink','Videobild') AND digest IS NOT NULL AND detected IS NOT NULL`);
    let changed=0;
    cache.exec('BEGIN IMMEDIATE');
    try{
        // Old cached boxes lack the weaker proposals needed for temporal matching.
        // Rebuild just the derived counts, preserving all expensive model passes.
        if(cache.prepare('PRAGMA user_version').get().user_version===0)
            cache.exec('DELETE FROM counts_v1; PRAGMA user_version=1');
        for(const row of images.iterate()){
            const item=read.get(row.digest,row.revision);
            if(!item)continue;
            const additional=extra.get(row.digest)?.views;
            const result=countBoxes(readFrame(row.id),JSON.parse(item.views),additional && JSON.parse(additional));
            write.run(row.digest,row.revision,JSON.stringify(result));
            changed++;
        }
        learning.refresh(db,cache,now,overlap);
        const report=autoCount(db,{},now,cache);
        report.search=searchReport(db,cache,report,now);
        cache.prepare('INSERT OR REPLACE INTO count_status VALUES(1,?,?)').run(report.to,JSON.stringify(report));
        cache.exec('COMMIT');
        return changed;
    } catch(error) {
        cache.exec('ROLLBACK');
        throw error;
    }
}

if(require.main===module) {
    const directory=process.argv[2];
    const db=new DatabaseSync(path.join(directory,'herdenbuch.sqlite'),{readOnly:true});
    const cache=openCache(directory);
    try {console.log('Stallzählung aktualisiert, neue oder korrigierte Bilder:',updateCounts(db,cache));}
    finally {cache.close();db.close();}
}

module.exports={repeatedPeak,searchStatus,recoverBodies,suppressFragments,readFrames,addHornEvidence,openCache,updateCounts,autoCount,countBoxes,estimate};
