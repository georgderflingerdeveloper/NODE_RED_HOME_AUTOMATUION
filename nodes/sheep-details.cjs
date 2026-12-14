'use strict';

const {InputError,RetryConflict}=require('./sheep-ledger.cjs');
const {readFrames}=require('./sheep-occupancy.cjs');
const names=require('./sheep-names.cjs');
const stall=require('./sheep-stall.cjs');

const area=([l,t,r,b])=>(r-l)*(b-t);
function intersection(a,b){
    return Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*
        Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
}
function iou(a,b){
    const shared=intersection(a,b);
    return shared/(area(a)+area(b)-shared);
}

function quality(frame,box,others){
    const [l,t,r,b]=box;
    const clipped=l<.005 || t<.005 || r>.995 || b>.995;
    const blocked=others.reduce((sum,other)=>sum+intersection(box,other)/area(box),0);
    let edges=0,n=0;
    for(const row of frame.sharpness?.slice(Math.floor(t*18),Math.ceil(b*18)) || []){
        for(const value of row.slice(Math.floor(l*32),Math.ceil(r*32))){edges+=value;n++;}
    }
    const pixels=area(box)*frame.width*frame.height;
    const score=Math.log2(Math.max(1,pixels)) + Math.min(20,edges/(n || 1))*.15 -
        (clipped?2:0) - 4*Math.min(blocked,1);
    return {score,clipped,overlap:blocked>.15};
}

// Only unambiguous one-to-one correspondences within a short burst are grouped.
function groupPictures(frames){
    const tracks=[];
    for(const frame of frames){
        const shots=frame.boxes.map(({box,horns,headOnly},index)=>{
            const others=frame.boxes.filter((_,i)=>i!==index).map(hit=>hit.box);
            const review=frame.reviews.find(r=>r.box && iou(r.box,box)>.95);
            return {frame:frame.id,width:frame.width,height:frame.height,box,revision:frame.revision,
                animal:review?.animal || null,observed:frame.observed,received:frame.received,seen:frame.observed || frame.received,horns,headOnly,
                ...quality(frame,box,others)};
        });
        const matches=shots.map(shot=>tracks.filter(track=>{
            const last=track.at(-1);
            return Math.abs(Date.parse(last.seen)-Date.parse(shot.seen))<=5000 &&
                iou(shot.box,last.box)>=.58 && !track.some(s=>s.animal && shot.animal && s.animal!==shot.animal);
        }));
        shots.forEach((shot,i)=>{
            const [track]=matches[i];
            if(track && matches[i].length===1 && matches.filter(list=>list.includes(track)).length===1)
                track.push(shot);
            else tracks.push([shot]);
        });
    }
    // A sharp edge belonging to a neighbour must not win over a separate portrait.
    const separate=shot=>!shot.overlap && !shot.clipped && !shot.headOnly;
    return tracks.map(shots=>{
        shots.sort((a,b)=>Number(separate(b))-Number(separate(a)) || b.score-a.score);
        return {animal:shots.find(s=>s.animal)?.animal || null,separate:separate(shots[0]),shots};
    }).sort((a,b)=>a.shots[0].box[0]-b.shots[0].box[0]);
}

function gallery(db,cache,key){
    const series=db.prepare(`SELECT coalesce((SELECT min(clip) FROM stall_clip_sample WHERE frame=a.id),-a.id) AS series,
        max(coalesce(observed,received)) AS seen,min(coalesce(observed,received)) AS first,count(*) AS total
        FROM stall_attempt a WHERE width>=1920 AND height>=1080 AND source IN ('Reolink','Videobild')
        AND digest IS NOT NULL AND detected IS NOT NULL GROUP BY series ORDER BY seen DESC`).all();
    const current=key===undefined ? series[0] : series.find(r=>r.series===Number(key));
    if(!current)return {series,groups:[]};
    const end=new Date(Date.parse(current.seen)+1).toISOString();
    const frames=readFrames(db,cache,current.first,end,true).frames.filter(f=>(f.clip ?? -f.id)===current.series);
    for(const frame of frames){
        const picture=stall.frame(db,frame.id);
        frame.reviews=picture.reviews.map(r=>({...r,box:r.body_box || picture.detections.find(d=>d.slot===r.slot)?.box || r.roi}));
    }
    return {series,selected:current.series,groups:names.attachExamples(db,groupPictures(frames))};
}

// Attach names only to the boxes being displayed. A missed or rejected detection
// must not gain a label by proximity to a confirmed animal.
function pictureLabels(db,cache,image,boxes){
    const labels=image.labels;
    const pending=boxes.filter(hit=>!labels.some(label=>iou(label.box,hit.box)>.95));
    if(!pending.length)return labels;
    const {id,width,height}=db.prepare('SELECT id,width,height FROM stall_attempt WHERE id=?').get(image.id);
    let groups=[];
    if(width>=1920 && height>=1080){
        const clip=db.prepare('SELECT min(clip) AS clip FROM stall_clip_sample WHERE frame=?').get(id).clip;
        groups=gallery(db,cache,clip ?? -id).groups;
    }
    const used=new Set();
    const remaining=[];
    for(const hit of pending){
        const candidates=groups.filter(g=>g.example && !used.has(g));
        const matchAbove=threshold=>candidates.filter(g=>
            g.shots.some(s=>s.frame===id && iou(s.box,hit.box)>threshold));
        const exact=matchAbove(.95);
        const matches=exact.length?exact:matchAbove(.55);
        if(matches.length===1){
            const [group]=matches;
            used.add(group);
            labels.push({...hit,example:group.example});
        }else{
            remaining.push({shots:[{frame:id,box:hit.box}],hit});
        }
    }
    if(remaining.length){
        names.attachExamples(db,remaining,labels.map(l=>l.example?.name).filter(Boolean));
        for(const group of remaining)labels.push({...group.hit,example:group.example});
    }
    return labels;
}

function frameWithNames(db,cache,id){
    const picture=stall.frame(db,id);
    const slots=new Map(picture.detections.map(d=>[d.slot,d.box]));
    for(const review of picture.reviews){
        if(review.verdict!=='Schaf' || review.animal)slots.delete(review.slot);
        else slots.set(review.slot,review.body_box || slots.get(review.slot) || review.roi);
    }
    pictureLabels(db,cache,picture,[...slots].filter(([,box])=>box).map(([slot,box])=>({slot,box})));
    return picture;
}

function countWithNames(db,cache,query){
    const result=stall.autoCount(db,query,Date.now(),cache);
    if(result.picture)pictureLabels(db,cache,result.picture,result.picture.boxes);
    return result;
}

function assign(db,cache,input){
    return stall.transaction(db,()=>{
        const {frame,revision,box,series,animal,version,name,number,public_id}=input;
        const group=gallery(db,cache,series).groups.find(g=>g.shots.some(s=>s.frame===frame &&
            s.revision===revision && JSON.stringify(s.box)===JSON.stringify(box)));
        if(!group)throw new RetryConflict('Ausschnitt geändert. Bitte Bilder neu laden.');
        if(group.animal && group.animal!==animal)throw new RetryConflict('Zuordnung bitte zuerst in der Sichtung korrigieren.');
        const prior=animal && db.prepare('SELECT * FROM stall_animal WHERE id=? AND deleted_at IS NULL').get(animal);
        if(animal && (!prior || prior.version!==version))throw new RetryConflict('Tierkarte geändert. Bitte neu laden.');
        const id=stall.animal(db,{...(prior || {public_id,version:0,horns:'',tag:'',born:''}),
            name:name || prior?.name || group.example?.name,number});
        const picture=stall.frame(db,frame);
        const existing=picture.reviews.find(r=>iou(r.body_box || picture.detections.find(d=>d.slot===r.slot)?.box || r.roi || [0,0,0,0],box)>.95);
        const hit=picture.detections.filter(d=>!picture.reviews.some(r=>r.slot===d.slot))
            .sort((a,b)=>iou(b.box,box)-iou(a.box,box))[0];
        const slot=existing?.slot ?? (hit && iou(hit.box,box)>.4 ? hit.slot :
            1+Math.max(0,...picture.detections.map(d=>d.slot),...picture.reviews.map(r=>r.slot)));
        stall.review(db,{feed:'Unklar',horns:'',...existing,frame,slot,version:existing?.id || 0,
            verdict:'Schaf',animal:id,body_box:box});
        return id;
    });
}

function profiles(db,cache){
    const sharp=cache?.prepare('SELECT sharpness FROM details_v1 WHERE digest=?');
    const seen=new Map(),best=new Map();
    const rows=db.prepare(`SELECT r.animal,r.frame,a.digest,a.width,a.height,a.observed,a.received,coalesce(a.observed,a.received) AS seen,
        coalesce(r.body_box,d.box,r.roi) AS box FROM stall_review r
        JOIN stall_animal t ON t.id=r.animal AND t.deleted_at IS NULL JOIN stall_attempt a ON a.id=r.frame
        LEFT JOIN stall_detection d ON d.frame=r.frame AND d.slot=r.slot
        WHERE r.verdict='Schaf' AND a.digest IS NOT NULL AND a.width>0 AND a.height>0
        AND r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)
        ORDER BY seen DESC`);
    for(const {digest,box:encoded,...row} of rows.iterate()){
        if(!encoded)continue;
        const previous=best.get(row.animal);
        const hd=row.width>=1920 && row.height>=1080;
        if(previous?.hd && !hd)continue;
        if(!seen.has(digest))seen.set(digest,JSON.parse(sharp?.get(digest)?.sharpness || 'null'));
        const box=JSON.parse(encoded);
        const {score}=quality({...row,sharpness:seen.get(digest)},box,[]);
        if(!previous || (hd && !previous.hd) || score>previous.score)
            best.set(row.animal,{...row,box,score,hd});
    }
    return [...best.values()];
}
// Take suggestions from one exposure only. The same sheep can reappear in
// hundreds of recordings, and an unconfirmed crop has no lasting identity.
function herd(db,cache,total){
    const portraits=new Map(profiles(db,cache).map(p=>[p.animal,p]));
    const animals=db.prepare('SELECT id,name,number,tag,born FROM stall_animal WHERE deleted_at IS NULL ORDER BY id')
        .all().map(a=>({...a,photo:portraits.get(a.id)}));
    const open=Math.max(0,(total ?? 0)-animals.length);
    const result={animals,open,suggestions:[]};
    if(!open)return result;
    const {frames}=readFrames(db,cache,'','9999',true,160);
    let preferred,highest=-1;
    for(const frame of frames){
        const bodies=frame.boxes.filter(b=>!b.headOnly);
        const available=bodies.length-frame.animalIds.length;
        if(available<=0)continue;
        // Prefer coverage first, then the number of well-supported portraits.
        const score=Math.min(open,available)*1000+bodies.filter(b=>b.strong).length;
        if(score>highest){preferred=frame;highest=score;}
    }
    if(!preferred)return result;
    const series=preferred.clip ?? -preferred.id;
    const {groups}=gallery(db,cache,series);
    const suggestions=[];
    for(const group of groups){
        if(group.animal)continue;
        const photo=group.shots.find(s=>s.frame===preferred.id && !s.headOnly);
        if(photo)suggestions.push({photo,example:group.example,series});
    }
    const clean=p=>Number(!p.overlap && !p.clipped);
    suggestions.sort((a,b)=>clean(b.photo)-clean(a.photo) || b.photo.score-a.photo.score);
    result.suggestions=suggestions.slice(0,open);
    return result;
}

module.exports={herd,frameWithNames,countWithNames,gallery,assign,profiles,quality,groupPictures};
