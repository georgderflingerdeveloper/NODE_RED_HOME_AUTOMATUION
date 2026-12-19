'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {execFile} = require('node:child_process');
const os = require('node:os');
const {DatabaseSync} = require('node:sqlite');
const stall = require('./sheep-stall.cjs');
const {openCache,searchStatus}=require('./sheep-occupancy.cjs');
const water = require('./sheep-water.cjs');
const identity=require('./sheep-identity.cjs');
const details=require('./sheep-details.cjs');
const levels=require('./sheep-levels.cjs');
const historyLevels=require('./sheep-level-history.cjs');
const {createLive}=require('./sheep-live.cjs');
const pollMinutes = 10;
const {openLedger, save, summary, history, observations, InputError, RetryConflict} = require('./sheep-ledger.cjs');

module.exports = RED => {
    const base = '/home-automation/schafzucht';
    const directory = path.join(RED.settings.userDir,'schafzucht');
    let active, imageArchive, countCache, cameraReady = false, importPending = false;
    const python = path.join(os.homedir(),'.local/share/georg-stallkamera/venv/bin/python');
    let live;
    function lastWifiProbe() {
        try {
            const file=path.join(os.homedir(),'.local/state/georg-stallkamera/zugangspruefung.json');
            const probe=JSON.parse(fs.readFileSync(file,'utf8'));
            return typeof probe.status==='string' && Number.isFinite(Date.parse(probe.zeit))
                ? {time:probe.zeit,status:probe.status} : null;
        } catch {return null;}
    }
    const worker = path.join(__dirname,'sheep-camera.py');
    function route(handler) {
        return (req,res) => {
            res.set('Cache-Control','no-store');
            if (!active) return res.status(503).json({error:'Herdenbuch ist noch nicht verfügbar.'});
            try { handler(req,res,active); }
            catch (error) {
                if (error instanceof InputError) return res.status(error instanceof RetryConflict ? 409 : 400).json({error:error.message});
                RED.log.error('Schafzucht: '+error.message);
                res.status(500).json({error:'Das Herdenbuch konnte nicht verarbeitet werden.'});
            }
        };
    }

    function animalBackup(db) {
        const version = db.prepare(`SELECT (SELECT identity FROM ledger) AS identity,
            coalesce(sum(version),0) AS versions, max(updated) AS updated FROM stall_animal`).get();
        const folder = path.join(directory,'sicherung','Tierkartei');
        function status(name) {
            try {
                const receipt = JSON.parse(fs.readFileSync(path.join(folder,name+'.json'),'utf8'));
                if (receipt.identity===version.identity && Number.isFinite(Date.parse(receipt.checked)) &&
                    (name!=='lokal' || fs.existsSync(path.join(folder,path.basename(receipt.file))))) {
                    return {checked:receipt.checked, current:receipt.versions===version.versions && receipt.updated===version.updated};
                }
            } catch (error) {
                if (error.code!=='ENOENT') RED.log.warn('Tierkartei: Sicherungsstand nicht lesbar.');
            }
            return {checked:null,current:false};
        }
        return {local:status('lokal'),drive:status('drive')};
    }

    RED.httpNode.get(base,route((req,res,db) => {
        const state = summary(db);
        let receipt;
        try { receipt = JSON.parse(fs.readFileSync(path.join(directory,'drive.json'),'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') RED.log.warn('Schafzucht: Drive-Quittung nicht lesbar.'); }
        const sameLedger = receipt?.identity === db.prepare('SELECT identity FROM ledger').get().identity;
        state.backup = {checked:sameLedger ? receipt.checked : null, current:sameLedger && receipt.revision === state.revision && receipt.schema === 14 && receipt.stall === db.prepare('SELECT revision FROM stall_version').get().revision};
        state.animalBackup = animalBackup(db);
        state.registered = db.prepare('SELECT count(*) AS total FROM stall_animal WHERE deleted_at IS NULL').get().total;
        if(req.query.gallery==='1'){
            state.herd=details.herd(db,countCache,state.count);
            state.search=searchStatus(countCache,state.count);
        }
        res.json(state);
    }));
    RED.httpNode.get(base+'/verlauf',route((req,res,db) => res.json(history(db,Number(req.query.page || 0),req.query.kind || ''))));
    RED.httpNode.get(base+'/beobachtungen',route((req,res,db) => res.json(observations(db,req.query.subject || '',Number(req.query.page || 0)))));
    RED.httpNode.get(base+'/foto/:id',route((req,res,db) => {
        const photo = db.prepare('SELECT mime,bytes FROM photo WHERE entry_id=?').get(req.params.id);
        if (!photo) return res.sendStatus(404);
        res.set('X-Content-Type-Options','nosniff').type(photo.mime).send(Buffer.from(photo.bytes));
    }));
    function sameOrigin(req,res,next) {
        const origin = req.headers.origin;
        if (!req.is('application/json') || (origin && !['https://'+req.get('host'),'http://'+req.get('host')].includes(origin)))
            return res.status(403).json({error:'Bitte über das Schafzucht-Menü speichern.'});
        next();
    }
    function post(endpoint, handler, limit) {
        RED.httpNode.post(base+endpoint,sameOrigin,require('express').json({limit}),route((req,res,db) =>
            res.json({id:handler(db,req.body || {})})));
    }
    post('/eintrag', save, '14mb');
    post('/stall/bestand',identity.confirmRoster,'4kb');
    RED.httpNode.get(base+'/stall/vergleichsfotos',route((req,res,db)=>{
        const id=Number(req.query.animal);
        if(!Number.isSafeInteger(id) || id<1)throw new InputError('Bitte ein Tier auswählen.');
        res.json(db.prepare('SELECT p.frame,p.animal,r.roi,a.received FROM stall_identity_photo p JOIN stall_attempt a ON a.id=p.frame JOIN stall_review r ON r.id=p.review WHERE p.animal=? ORDER BY p.frame DESC').all(id)
            .map(row=>({...row,roi:JSON.parse(row.roi)})));
    }));
    post('/stall/bildbereich',water.saveArea,'4kb');
    post('/stall/wasserreferenz',water.reference,'4kb');
    post('/stall/beispielname',require('./sheep-names.cjs').rename,'2kb');
    post('/stall/einzelbild',(db,input)=>details.assign(db,countCache,input),'4kb');
    post('/stall/fuellstand',(db,input)=>stall.transaction(db,()=>levels.mark(db,input)),'4kb');
    RED.httpNode.get(base+'/stall/einzelbilder',route((req,res,db)=>res.json({
        ...details.gallery(db,countCache,req.query.series),profiles:details.profiles(db,countCache)
    })));
    RED.httpNode.get(base+'/stall/versorgung',route((req,res,db)=>res.json({
        ...levels.monitor(db,countCache),
        hdPollMinutes:cameraReady && process.env.GEORG_STALL_REOLINK_HUB==='1' ? pollMinutes : null
    })));
    RED.httpNode.get(base+'/stall/tagesverlauf',route((req,res,db)=>{
        res.json(historyLevels.daily(db,countCache,req.query));
    }));
    RED.httpNode.get(base+'/stall/fuellstand',route((req,res,db)=>res.json(levels.overview(db,countCache,req.query.frame))));
    const popups = require('./dashboard-popups.cjs').popupSettings(RED.settings?.userDir);
    RED.httpNode.get(base+'/stall/meldungen',route((req,res,db)=>{
        res.set('Cache-Control','no-store').set('X-GH-Popups',String(popups.enabled()));
        res.json(popups.enabled() ? levels.overview(db,countCache).alerts : []);
    }));
    post('/stall/tier', stall.animal, '12kb');
    post('/stall/tier/status', stall.changeAnimalStatus, '4kb');
    post('/stall/kontrollzaehlung',(db,input)=>stall.saveCount(db,input,countCache),'4kb');
    post('/stall/sichtung', stall.review, '12kb');
    let readingTag = false;
    RED.httpNode.post(base+'/stall/ohrmarke', (req,res,next) => {
        const origin = req.get('origin');
        if (origin && !['https://'+req.get('host'),'http://'+req.get('host')].includes(origin))
            return res.sendStatus(403);
        if (!req.is('image/jpeg')) return res.status(415).json({error:'Bitte ein Foto auswählen.'});
        next();
    }, require('express').raw({type:'image/jpeg',limit:'8mb'}), (req,res) => {
        res.set('Cache-Control','no-store');
        if (readingTag) return res.status(429).json({error:'Ein Foto wird gerade gelesen. Bitte gleich erneut versuchen.'});
        readingTag = true;
        const child = execFile(python,[path.join(__dirname,'sheep_tag.py')],{
            timeout:22000, env:{...process.env,OMP_THREAD_LIMIT:'1'}
        },(error,stdout) => {
            readingTag = false;
            if (!error) {
                try {
                    const result = JSON.parse(stdout);
                    return res.status(result.error ? 400 : 200).json(result);
                } catch {}
            }
            res.status(503).json({error:'Die Texterkennung ist momentan nicht verfügbar.'});
        });
        child.stdin.on('error',()=>{});
        child.stdin.end(req.body);
    });
    function mediaImport(endpoint,mime,limit,mode) {
        RED.httpNode.post(base+endpoint,(req,res,next)=>{
            const origin=req.get('origin');
            if (!req.is(...[].concat(mime)) || !req.get('x-stall-observed') ||
                (origin && !['https://'+req.get('host'),'http://'+req.get('host')].includes(origin)))
                return res.status(403).json({error:'Bitte über das Stallmenü hochladen.'});
            next();
        },require('express').raw({type:mime,limit}),(req,res)=>{
            const observed = req.get('x-stall-observed'), instant = Date.parse(observed);
            if (!Number.isFinite(instant) || new Date(instant).toISOString()!==observed || instant>Date.now()+60000)
                return res.status(400).json({error:'Bitte die tatsächliche Aufnahmezeit bis jetzt angeben.'});
            if (!active || importPending) return res.status(503).json({error:'Bildauswertung beschäftigt. Bitte erneut versuchen.'});
            let reference;
            if(mode==='identity'){
                try{reference=JSON.parse(req.get('x-stall-reference'));if(!reference || typeof reference!=='object')throw Error();}
                catch{return res.status(400).json({error:'Bitte das Einzelfoto über „Schafe erkennen“ auswählen.'});}
            }
            importPending=true;
            const args=[worker,directory,observed];
            if (mode) args.push(mode);
            const child=execFile(python,args,{timeout:90000},(error,stdout)=>{
                importPending=false;
                if (!error) {
                    try {
                        const result=JSON.parse(stdout);
                        if(reference && result.id){
                            if(!active)return res.status(503).json({error:'Datenbank wird neu geöffnet. Bitte erneut speichern.'});
                            try{
                                const digest=require('node:crypto').createHash('sha256').update(req.body).digest('hex');
                                const jpeg=active.prepare('SELECT digest FROM stall_attempt WHERE id=?').get(result.id);
                                let original=null;
                                if(jpeg.digest!==digest){
                                    imageArchive.prepare('INSERT OR IGNORE INTO identity_original VALUES(?,?)').run(digest,req.body);
                                    original={digest,format:req.body[0]===0x89?'png':'jpg'};
                                }
                                return res.json(identity.attach(active,result.id,reference,original));
                            }
                            catch(err){if(err instanceof InputError)return res.status(err instanceof RetryConflict?409:400).json({error:err.message});throw err;}
                        }
                        return res.status(result.id?200:400).json(result);
                    } catch {}
                }
                res.status(503).json({error:'Datei konnte nicht ausgewertet werden.'});
            });
            child.stdin.on('error',()=>{});
            child.stdin.end(req.body);
        });
    }
    mediaImport('/stall/handybild','image/jpeg','8mb');
    mediaImport('/stall/handyvideo','video/mp4','32mb','video');
    mediaImport('/stall/vergleichsfoto',['image/jpeg','image/png'],'8mb','identity');
    mediaImport('/stall/lernbild',['image/jpeg','image/png'],'8mb','learning');
    RED.httpNode.get(base+'/stall/live',route((req,res,db)=>{
        if(!live)return res.sendStatus(503);
        if(!req.get('Accept')?.includes('text/event-stream') || (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site')!=='same-origin'))
            return res.sendStatus(403);
        live.subscribe(res,()=>{
            const photo=levels.latestCamera(db,countCache,new Date().toISOString());
            if(photo)return {id:photo.id,seen:photo.seen,receivedOnly:photo.receivedOnly};
        });
    }));
    RED.httpNode.get(base+'/stall/autozaehlung',route((req,res,db)=>res.json(details.countWithNames(db,countCache,req.query))));
    RED.httpNode.get(base+'/stall/lernen',route((req,res,db)=>res.json(
        water.learning(db,Number(req.query.before ?? Number.MAX_SAFE_INTEGER),req.query.references==='1'))));
    RED.httpNode.get(base+'/stall',route((req,res,db) => res.json({
        ...stall.overview(db,Number(req.query.before ?? Number.MAX_SAFE_INTEGER)), configured:cameraReady, wifi:lastWifiProbe(), hubClient:process.env.GEORG_STALL_REOLINK_HUB==='1', pollMinutes
    })));
    RED.httpNode.get(base+'/stall/wasser',route((req,res,db)=>res.json({...water.overview(db),...(identity.training(db).learning?{supply:{warning:false,learning:true}}:{})})));
    RED.httpNode.get(base+'/stall/tier/:id/sichtungen',route((req,res,db)=>res.json(stall.portraits(db,req.params.id))));
    RED.httpNode.get(base+'/stall/tier/:id/futter',route((req,res,db)=>res.json(stall.feeding(db,req.params.id))));
    RED.httpNode.get(base+'/stall/aufnahme/:id',route((req,res,db)=>res.json(details.frameWithNames(db,countCache,req.params.id))));
    RED.httpNode.get(base+'/stall/video/:id',route((req,res,db)=>{
        const row=db.prepare('SELECT digest,format FROM stall_clip WHERE id=?').get(req.params.id);
        if (!row) return res.sendStatus(404);
        const size=imageArchive.prepare('SELECT length(bytes) AS total FROM clip WHERE digest=?').get(row.digest)?.total;
        if (!size) return res.sendStatus(404);
        const etag='"'+row.digest+'"';
        res.set({'X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes','ETag':etag})
            .attachment('Stallaufnahme-'+req.params.id+'.'+row.format).type(row.format==='mp4'?'video/mp4':'video/x-flv');
        let start=0,end=size-1;
        const range=req.get('range');
        if (range && (!req.get('if-range') || req.get('if-range')===etag)) {
            const match=/^bytes=(\d*)-(\d*)$/.exec(range);
            if (match && (match[1] || match[2])) {
                start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
                end=match[1] && match[2]?Math.min(size-1,Number(match[2])):size-1;
                if (start>end || start>=size) return res.status(416).set('Content-Range','bytes */'+size).end();
                res.status(206).set('Content-Range',`bytes ${start}-${end}/${size}`);
            }
        }
        const count=end-start+1;
        res.set('Content-Length',String(count));
        if (req.method==='HEAD') return res.end();
        const clip=imageArchive.prepare('SELECT substr(bytes,?,?) AS bytes FROM clip WHERE digest=?').get(start+1,count,row.digest);
        res.end(Buffer.from(clip.bytes));
    }));
    RED.httpNode.get(base+'/stall/bild/:id',route((req,res,db)=>{
        const row = db.prepare('SELECT digest FROM stall_attempt WHERE id=?').get(req.params.id);
        if (!row?.digest) return res.sendStatus(404);
        const etag='"'+row.digest+(req.query.size==='preview'?'-preview':'')+'"';
        res.set({'Cache-Control':'private, max-age=0, must-revalidate','ETag':etag});
        if (req.fresh) return res.status(304).end();
        const thumb=req.query.size==='preview' && imageArchive.prepare('SELECT jpeg FROM image_preview WHERE digest=?').get(row.digest);
        const image=thumb || imageArchive.prepare('SELECT jpeg FROM image WHERE digest=?').get(row.digest);
        if (!image) return res.sendStatus(404);
        res.set('X-Content-Type-Options','nosniff').type('image/jpeg').send(Buffer.from(image.jpeg));
    }));

    function SheepLedger(config) {
        RED.nodes.createNode(this,config);
        fs.mkdirSync(directory,{recursive:true, mode:0o700});
        const db = openLedger(path.join(directory,'herdenbuch.sqlite'));
        stall.initialize(db);
        const images = new DatabaseSync(path.join(directory,'stallbilder.sqlite'));
        images.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS image(digest TEXT PRIMARY KEY, jpeg BLOB NOT NULL)');
        images.exec('CREATE TABLE IF NOT EXISTS image_preview(digest TEXT PRIMARY KEY, jpeg BLOB NOT NULL)');
        images.exec('CREATE TABLE IF NOT EXISTS identity_original(digest TEXT PRIMARY KEY, bytes BLOB NOT NULL)');
        let cache;
        try { cache=openCache(directory); }
        catch { RED.log.warn('Stallzählung: Zusätzliche Bildauswertung nicht verfügbar.'); }
        countCache=cache;
        this.stallAlerts=()=>levels.overview(db,cache).alerts;
        active = db;
        imageArchive = images;
        const credentials = this.credentials || {};
        const hubClient=process.env.GEORG_STALL_REOLINK_HUB==='1';
        const stream=hubClient ? createLive(python) : null;
        live=stream;
        cameraReady = hubClient || Boolean(config.cameraOrigin && credentials.user && credentials.password);
        // A service restart uses the same saved credentials. Preserve the UID login cooldown.
        const flowName=RED.settings.flowFile || 'flows.json';
        const credentialFile=path.resolve(RED.settings.userDir,flowName.replace(/\.json$/,'')+'_cred.json');
        const configuredAt=fs.statSync(credentialFile,{throwIfNoEntry:false})?.mtime || new Date();
        const camera = hubClient ? {hubClient:true,pollMinutes} : {configuredAt:configuredAt.toISOString(),origin:config.cameraOrigin, channel:config.channel ?? 0, switchWifi:config.switchWifi === true, ...credentials};
        let child, timer, closed = false;
        const interval = pollMinutes * 60 * 1000;
        function schedulePoll(retry=false) {
            const untilNext=interval-Date.now()%interval;
            if (!closed && cameraReady) timer=setTimeout(poll,retry?Math.min(120000,untilNext):untilNext);
        }
        function poll() {
            if (closed || !cameraReady || child) return;
            stream?.setArchive(true);
            child = execFile(python,[worker,directory],{timeout:camera.hubClient || camera.uid ? 530000 : (camera.switchWifi ? 280000 : 240000)}, (error,stdout) => {
                    child=null;
                    if (closed) return;
                    stream?.setArchive(false);
                    if (error) db.prepare('INSERT INTO stall_attempt(received,status,reason) VALUES(?,?,?)')
                        .run(new Date().toISOString(),'Abruf fehlgeschlagen','Zeitlimit oder lokaler Kameradienst fehlgeschlagen.');
                    let complete=false;
                    if(hubClient && !error){
                        try{complete=JSON.parse(stdout).mediaComplete===true;}catch{}
                    }
                    schedulePoll(hubClient && !complete);
                });
            child.stdin.on('error',()=>{}); // An already terminated worker cannot read its configuration.
            child.stdin.end(JSON.stringify(camera));
        }
        if(hubClient)timer=setTimeout(poll,5000);else schedulePoll();
        this.status({fill:'green', shape:'dot', text:'Herdenbuch bereit'});
        this.on('close',() => {
            closed=true;
            clearTimeout(timer);
            if (child) child.kill();
            stream?.close();
            if (active === db) {active = null; cameraReady = false;live=null;}
            db.close();
            images.close();
            cache?.close();
        });
    }
    RED.nodes.registerType('home-automation-sheep', SheepLedger,{credentials:{uid:{type:'text'},user:{type:'text'},password:{type:'password'}}});
};
