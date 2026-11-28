'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const exec = promisify(execFile);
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

async function analyzeCloud(input, signal) {
    const binDir = path.join(os.homedir(), '.local/bin');
    let quota;
    try {
        const check = await exec(process.env.GEORG_CODEX_QUOTA_CHECK || path.join(binDir,'georg-codex-kontingent'), [], {timeout:18000, signal});
        quota = check.stdout.trim();
        if (!quota) throw Error();
    } catch {
        throw Error('Cloud pausiert. Bitte Codex-Kontingent prüfen und die Auswertung danach erneut starten.');
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'georg-load-'));
    try {
        const output = path.join(dir, 'answer.json'), schema = path.join(dir,'schema.json');
        await fs.writeFile(schema, JSON.stringify({type:'object',additionalProperties:false,required:['clear','phases','summary'],
            properties:{clear:{type:'boolean'},phases:{type:'array',items:{type:'integer',enum:[1,2,3]}},summary:{type:'string'}}}));
        const prompt = 'Der Home-PC hat unmittelbar vor diesem automatischen GPT-Aufruf das gemeinsame Kontingent ' +
            'mit georg-codex-kontingent geprüft. Ergebnis: ' + quota + '\n' +
            'Arbeite ausschließlich mit den folgenden Daten. Prüfe diese isolierte Schaltmessung auf ein erkennbares Lastmuster. Bezug positiv in Watt. ' +
            'before, on, after sind Messblöcke [Sekunden ab Einschalten, L1, L2, L3], pro Phase [Mittel,Min,Max]. ' +
            'Ordne ausschließlich Phasen mit passendem Verbrauch während des markierten Intervalls und plausibler Rückkehr zur Grundlast zu. ' +
            'Bei Störungen, schwachem Signal oder konkurrierender plausibler Erklärung clear=false. Eine Gruppe kann mehrere Phasen belegen. ' +
            'Beschreibe das beobachtete Muster und Unsicherheiten kurz auf Deutsch. Keine Geräteidentität erraten.\n' + JSON.stringify(input);
        const args = ['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only',
            '--disable','apps','--disable','plugins','--disable','shell_tool','--disable','unified_exec',
            '-c','web_search="disabled"','-c','approval_policy="never"','-c','model_reasoning_effort="low"',
            '--output-schema',schema,'-o',output,'-'];
        const task = exec(process.env.GEORG_CODEX_BIN || path.join(binDir,'codex'), args,
            {cwd:dir, signal, timeout:120000, maxBuffer:512*1024});
        task.child.stdin.on('error', () => {});
        task.child.stdin.end(prompt);
        await task;
        const answer = JSON.parse(await fs.readFile(output,'utf8'));
        if (typeof answer.clear !== 'boolean' || !Array.isArray(answer.phases) ||
            !answer.phases.every(p => [1,2,3].includes(p)) || (answer.clear && !answer.phases.length) ||
            typeof answer.summary !== 'string' || !answer.summary.trim() || answer.summary.length > 2500)
            throw Error();
        return answer;
    } catch {
        throw Error('Keine gültige Cloud-Antwort erhalten. Die Messung kann erneut ausgewertet werden.');
    } finally { await fs.rm(dir, {recursive:true, force:true}); }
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

function worker(db, {archive,transaction,analyze=analyzeCloud,log=()=>{}}) {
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
        try {
            db.prepare("UPDATE load_cloud SET status='running' WHERE run=?").run(run.id);
            let sample;
            try { sample=windows(db,run); }
            catch (e) { finish.run('unclear',e.message,null,null,null,now,run.id); return; }
            const [before,on,after] = sample.map(rows=>summarize(rows,run.start));
            const answer = await analyze({kind:run.kind,durationSeconds:(run.end-run.start)/1000,before,on,after},controller.signal);
            if (controller.signal.aborted) return;
            const phases = [...new Set(answer.phases)].sort();
            const result = answer.clear ? estimate(run,sample,phases) : {};
            const clear = answer.clear && !result.issue;
            transaction(db, () => {
                const detail = [answer.summary,result.issue].filter(Boolean).join(' ');
                finish.run(clear?'done':'unclear', detail, JSON.stringify(phases), clear?result.watts:null, clear?result.wh:null, Date.now(), run.id);
                if (!clear || run.state!=='review') return;
                archive(db,run.id,result);
                db.prepare("UPDATE load_run SET state='learned',source='Cloud-Musteranalyse' WHERE id=?").run(run.id);
                if (run.kind!=='cycle') {
                    const rating=db.prepare("INSERT INTO load_rating(device,at,watts,source) VALUES(?,?,?,'Cloud-Musteranalyse')").run(run.device,Date.now(),result.watts);
                    db.prepare('INSERT INTO load_rating_origin(rating,run) VALUES(?,?)').run(rating.lastInsertRowid,run.id);
                }
            });
        } catch (error) {
            if (!controller.signal.aborted) finish.run('failed',error.message,null,null,null,Date.now(),run.id);
        } finally { busy=false; }
    }
    const timer = setInterval(()=>tick().catch(e=>log(e.message)),15000);
    timer.unref();
    return {tick,close(){controller.abort();clearInterval(timer);}};
}
module.exports={worker,analyzeCloud,windows,summarize,estimate,margin};
