'use strict';

const {createHash}=require('node:crypto');
const {InputError}=require('./sheep-ledger.cjs');
const {measure,distance}=require('./sheep-levels.cjs');
const calendar=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Vienna'});
const hour=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Vienna',hour:'2-digit',hourCycle:'h23'});
const fields={Futterkrippe:'feed','Tränker':'water'};
const minute=60000;

// Determine each midnight separately. Vienna's clock changes after midnight.
function midnight(utcDate){
    const evening=utcDate-3*60*minute;
    return evening+(24-Number(hour.format(evening)))*60*minute;
}

function dayBounds(day){
    if(typeof day!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(day))throw new InputError('Bitte ein gültiges Datum wählen.');
    const date=Date.parse(day+'T00:00:00Z');
    if(!Number.isFinite(date) || new Date(date).toISOString().slice(0,10)!==day)
        throw new InputError('Bitte ein gültiges Datum wählen.');
    return [midnight(date),midnight(date+86400000)].map(ms=>new Date(ms).toISOString());
}

// Only the historical display may use a structural hint. Neither a similar
// reflection nor a hay texture is a training label or an alarm observation.
function trend(kind,shape,sample,examples){
    if(!sample?.length)return;
    const matches=examples.map(e=>({level:e.level,error:distance(sample,e.sample)}));
    if(kind==='Tränker'){
        if(matches.some(m=>m.level!=='Voll'))return;
        if(matches.filter(m=>m.error<=4).length>=2)return 'Voll';
        return;
    }
    if(!shape || !matches.some(m=>m.level==='Voll') || !matches.some(m=>m.level==='Leer'))return;
    // At this fixed rack a dense, irregular texture over the top rail is
    // typical of fresh hay. In bright light the bare bars also have strong
    // edges, but those run predominantly in the same direction.
    if(shape.edges>.75 && shape.strong>.40 && shape.bars<.23)return 'Voll';
    if(shape.edges<.105 && shape.strong<.001 && shape.bars>.17 &&
        matches.some(m=>m.level==='Leer' && m.error<=4))return 'Leer';
}

function periods(points,field){
    const result=[];
    const gap=(field==='water'?20:30)*minute;
    let last;
    for(const point of points){
        const item=point[field];
        if(!item || (item.level==='Unklar' && !item.hint)){
            last=null;
            continue;
        }
        const level=item.hint || item.level;
        if(!last || level!==last.level || last.source!==item.source ||
            Date.parse(point.seen)-Date.parse(last.to)>gap){
            last={level,source:item.source,from:point.seen,to:point.seen,frames:0};
            result.push(last);
        }
        last.to=point.seen;
        last.frames++;
    }
    return result;
}

// A burst lasting seconds is a single point on the slider. Retain every
// manual correction, and prefer a frame with both usable crops.
function representatives(rows){
    let start,group=[];
    const points=[];
    function flush(){
        const marked=group.filter(row=>row.marked);
        if(marked.length)points.push(...marked);
        else if(group.length)points.push(group.reduce((best,row)=>row.rank>=best.rank?row:best));
        group=[];
    }
    for(const row of rows){
        const time=Date.parse(row.seen);
        if(time-start>30000)flush();
        if(!group.length)start=time;
        group.push(row);
    }
    flush();
    return points;
}

function daily(db,cache,{day,known,morning}={},now=Date.now()){
    const today=calendar.format(now);
    day??=today;
    const [start,to]=dayBounds(day);
    // 05:00 and the following midnight always share an offset in Vienna.
    const early=new Date(Date.parse(to)-19*60*minute).toISOString();
    const from=morning==='1' && Date.parse(early)<=now ? early : start;
    if(day>today)throw new InputError('Für diesen Tag gibt es noch keine Aufnahmen.');
    const rows=db.prepare(`SELECT id,digest,width,height,detected,observed AS seen
        FROM stall_attempt WHERE source IN ('Reolink','Videobild') AND digest IS NOT NULL
        AND width>=1920 AND height>=1080 AND observed>=? AND observed<? AND observed<=?
        ORDER BY observed,id`).all(from,to,new Date(now).toISOString());
    const result={day,today,from,to,total:rows.length,tracks:[],points:[],pending:0,damaged:0};
    if(!rows.length)return result;
    const ready=cache?.prepare("SELECT 1 FROM sqlite_master WHERE name='level_crops_v1'").get();
    const meta=ready && cache.prepare(`SELECT areas,structure,feed IS NOT NULL AS feed,water IS NOT NULL AS water
        FROM level_crops_v1 WHERE digest=?`);
    const areas=db.prepare('SELECT kind,roi,width,height FROM stall_hd_area ORDER BY kind').all();
    const matches=new Map();
    const tracks=new Map(areas.map(({kind})=>[kind,{kind,field:fields[kind]}]));
    for(const row of rows){
        const crop=meta?.get(row.digest);
        if(crop && !matches.has(crop.areas)){
            const saved=JSON.parse(crop.areas);
            matches.set(crop.areas,areas.every(({kind,roi,width,height})=>
                saved.some(([k,r,w,h])=>k===kind && r===roi && w===width && h===height)));
        }
        row.rank=0;
        if(row.detected===null)result.damaged++;
        else if(!crop || !matches.get(crop.areas))result.pending++;
        else if(!crop.feed && !crop.water)result.damaged++;
        else row.crop=crop;
    }
    measure(db,cache,rows,null,(row,area,reading,manual,sample,examples,learning)=>{
        const {kind}=area,track=tracks.get(kind),field=track.field;
        track.missing=learning.missing;
        if(!row.crop?.[field])return;
        const item=row[field]={level:reading.level,source:manual?'Markierung':'Bildvergleich'};
        if(manual)row.marked=true;
        if(reading.level==='Unklar'){
            item.source='Unklar';
            item.reason=reading.reason;
            const hint=reading.hint?.level || trend(kind,JSON.parse(row.crop.structure),sample,examples);
            if(hint){
                item.hint=hint;
                item.source=kind==='Tränker' && learning.missing.length?'Ähnlichkeit':'Schätzung';
            }
        }
        row.rank+=3+Number(item.level!=='Unklar');
    });
    const points=representatives(rows);
    result.tracks=[...tracks.values()].map(track=>({...track,periods:periods(points,track.field)}));
    const visible=points.filter(row=>row.rank);
    result.points=visible.map(({id,seen,feed,water})=>({id,seen,feed,water}));
    // Thirty-second checks normally need no JPEG transfer. The key also
    // changes when the user corrects a region or another frame wins a burst.
    result.key=createHash('sha256').update(JSON.stringify([areas,visible.map(p=>[p.id,p.digest])])).digest('hex');
    if(known!==result.key && visible.length){
        const read=cache.prepare('SELECT feed,water FROM level_crops_v1 WHERE digest=? AND areas=?');
        result.images={};
        for(const row of visible){
            const pair=read.get(row.digest,row.crop.areas);
            const images=result.images[row.id]={};
            for(const {field} of result.tracks){
                if(row[field] && pair?.[field])images[field]='data:image/jpeg;base64,'+Buffer.from(pair[field]).toString('base64');
            }
        }
    }
    return result;
}

module.exports={daily,periods,trend,dayBounds};
