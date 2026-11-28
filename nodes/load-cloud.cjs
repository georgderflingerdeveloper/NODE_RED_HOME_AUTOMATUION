'use strict';
const ledger = require('./load-ledger.cjs');
const {meter, quality, median, hour} = require('./load-profile.cjs');
const margin = 100000;

function windows(db, run) {
    const {start, end} = run;
    if (run.interference) throw Error('Eine andere Last wurde während der Aufnahme markiert.');
    if (end <= start || end - start > 48 * hour) throw Error('Das Messfenster muss innerhalb von 48 Stunden liegen.');
    const rows = meter(db, start - margin, end + margin);
    return [[start - margin, start], [start, end], [end, end + margin]].map(([a, b]) => {
        const samples = rows.filter(p => p.t >= a && p.t < b);
        if (!quality(samples, a, b) || samples.some(p => !p.v.every(Number.isFinite)))
            throw Error('Zusammenhängende Smartmeterwerte auf L1, L2 und L3 fehlen. Bitte Messung wiederholen.');
        return samples;
    });
}

// Lange Programme übertragen wir in Zeitabschnitten mit Mittelwert, Minimum und Maximum je Phase.
function summarize(samples, start) {
    const size = Math.ceil(samples.length / 96);
    const blocks = [];
    for (let i = 0; i < samples.length; i += size) {
        const batch = samples.slice(i, i + size);
        const phases = [0,1,2].map(k => {
            const values = batch.map(p => p.v[k]);
            return [Math.round(values.reduce((a,b) => a+b, 0)/values.length), Math.round(Math.min(...values)), Math.round(Math.max(...values))];
        });
        blocks.push([Math.round((batch[0].t-start)/1000), ...phases]);
    }
    return blocks;
}

function analyzeLocal([before,on,after], kind) {
    const phases=[];
    for(let phase=0;phase<3;phase++){
        const values=rows=>rows.map(p=>p.v[phase]);
        const pre=values(before),post=values(after),active=values(on);
        const a=median(pre),b=median(post);
        const noise=Math.max(2,Math.abs(a-b),...pre.map(v=>Math.abs(v-a)),...post.map(v=>Math.abs(v-b)));
        const deltas=active.map(v=>v-(a+b)/2).sort((x,y)=>x-y);
        const peak=deltas[Math.floor(.90*(deltas.length-1))];
        if(peak<=Math.max(kind==='cycle'?100:6,noise*5))continue;
        if(kind!=='cycle'){
            const center=median(deltas);
            if(center<noise*4 || median(deltas.map(v=>Math.abs(v-center)))>center*.25)
                return {clear:false,phases:[],summary:'Die Last war während der geführten Messung nicht stabil.'};
        }
        phases.push(phase+1);
    }
    const clear=phases.length>0;
    return {clear,phases,summary:clear?'Last über der Grundlast auf '+phases.map(p=>'L'+p).join(' + ')+'. Vorlauf und Nachlauf geprüft.':'Keine Laständerung ausreichend von der Grundlast unterscheidbar.'};
}

function estimate(run, [pre,on,post], phases) {
    const values = on.map(() => 0);
    for (const phase of phases) {
        const k = phase-1, a = median(pre.map(p => p.v[k])), b = median(post.map(p => p.v[k]));
        const noise = Math.max(2, Math.abs(a-b), ...pre.map(p=>Math.abs(p.v[k]-a)), ...post.map(p=>Math.abs(p.v[k]-b)));
        const delta = on.map(p => p.v[k] - a - (b-a)*(p.t-run.start)/(run.end-run.start));
        const sorted = [...delta].sort((x,y)=>x-y);
        if (sorted[Math.floor(sorted.length*.9)] <= noise*3)
            return {issue:'Die Laständerung hebt sich zu wenig von der schwankenden Grundlast ab.'};
        delta.forEach((v,i) => { values[i] += v; });
    }
    const bins = Array(16).fill(0), width = (run.end-run.start)/bins.length;
    const segments = on.map((p,i) => ({start:i?p.t:run.start,end:on[i+1]?.t??run.end,watts:Math.max(0,values[i])}));
    let wh = 0;
    for (const s of segments) {
        wh += s.watts*(s.end-s.start)/hour;
        for (let k=0;k<bins.length;k++)
            bins[k] += s.watts*Math.max(0,Math.min(s.end,run.start+(k+1)*width)-Math.max(s.start,run.start+k*width))/width;
    }
    return {segments,bins,phase:phases.length===1?phases[0]:null,wh,watts:wh*hour/(run.end-run.start)};
}

function worker(db, {archive,transaction,analyze,log=()=>{}}) {
    const controller = new AbortController();
    let busy = false;
    db.prepare("UPDATE load_cloud SET status='waiting' WHERE status='running'").run();
    const next = db.prepare(`SELECT r.*,d.kind FROM load_cloud c JOIN load_run r ON c.run=r.id JOIN load_device d ON d.id=r.device
        WHERE c.status='waiting' AND r.state IN ('review','observed','saved','learned','confirmed') AND r.end<=? AND r.auto_light=0 ORDER BY r.end LIMIT 1`);
    const finish = db.prepare('UPDATE load_cloud SET status=?,detail=?,phases=?,watts=?,wh=?,finished=? WHERE run=?');
    async function tick(now=Date.now()) {
        if (busy || controller.signal.aborted) return;
        const run = next.get(now-margin);
        if (!run) return;
        busy = true;
        const job=ledger.job(db,'Lernlauf auswerten','Grundlast, Messfenster und Nachlauf prüfen.',{run:run.id,from:run.start,to:run.end,status:'läuft'});
        try {
            db.prepare("UPDATE load_cloud SET status='running' WHERE run=?").run(run.id);
            let sample;
            try { sample=windows(db,run); }
            catch (e) { transaction(db,()=>{finish.run('unclear',e.message,null,null,null,now,run.id);ledger.finish(db,job,'unklar',e.message);}); return; }
            let answer;
            if(analyze){
                const [before,on,after]=sample.map(rows=>summarize(rows,run.start));
                answer=await analyze({kind:run.kind,durationSeconds:(run.end-run.start)/1000,before,on,after},controller.signal);
            }else answer=analyzeLocal(sample,run.kind);
            if (controller.signal.aborted) return;
            const phases = [...new Set(answer.phases)].sort();
            const result = answer.clear ? estimate(run,sample,phases) : {};
            const clear = answer.clear && !result.issue;
            transaction(db, () => {
                const detail = [answer.summary,result.issue].filter(Boolean).join(' ');
                ledger.finish(db,job,clear?'fertig':'unklar',detail);
                finish.run(clear?'done':'unclear', detail, JSON.stringify(phases), clear?result.watts:null, clear?result.wh:null, Date.now(), run.id);
                if (!clear || run.state!=='review') return;
                archive(db,run.id,result);
                db.prepare("UPDATE load_run SET state='learned',source='Lokale Musteranalyse' WHERE id=?").run(run.id);
                if (run.kind!=='cycle') {
                    const rating=db.prepare("INSERT INTO load_rating(device,at,watts,source) VALUES(?,?,?,'Lokale Musteranalyse')").run(run.device,Date.now(),result.watts);
                    db.prepare('INSERT INTO load_rating_origin(rating,run) VALUES(?,?)').run(rating.lastInsertRowid,run.id);
                }
            });
        } catch (error) {
            if (!controller.signal.aborted) transaction(db,()=>{finish.run('failed',error.message,null,null,null,Date.now(),run.id);ledger.finish(db,job,'Fehler',error.message);});
        } finally { busy=false; }
    }
    const timer = setInterval(()=>tick().catch(e=>log(e.message)),15000);
    timer.unref();
    return {tick,close(){controller.abort();clearInterval(timer);}};
}
module.exports={worker,analyzeLocal,windows,summarize,estimate,margin};
