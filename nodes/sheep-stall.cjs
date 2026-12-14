'use strict';

const {InputError, RetryConflict} = require('./sheep-ledger.cjs');
const learning=require('./sheep-count-learning.cjs');
const {autoCount}=require('./sheep-occupancy.cjs');
const water = require('./sheep-water.cjs');
const names=require('./sheep-names.cjs');
const identity=require('./sheep-identity.cjs');
const feedStates = ['Unklar', 'Am Futterplatz', 'Futteraufnahme sichtbar', 'Futter angeboten, frisst nicht', 'Vom Futterplatz verdrängt', 'Anderswo sichtbar'];
const now = () => new Date().toISOString();
const conflict = message => { throw new RetryConflict(message); };

function initialize(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS stall_version (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
        INSERT OR IGNORE INTO stall_version VALUES(1,0);
        CREATE TABLE IF NOT EXISTS stall_animal (
            id INTEGER PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, tag TEXT NOT NULL,
            horns TEXT NOT NULL, mother_id INTEGER REFERENCES stall_animal(id), born TEXT NOT NULL,
            version INTEGER NOT NULL, updated TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS stall_animal_history (
            animal INTEGER NOT NULL REFERENCES stall_animal(id), version INTEGER NOT NULL, changed TEXT NOT NULL,
            name TEXT NOT NULL, tag TEXT NOT NULL, horns TEXT NOT NULL, born TEXT NOT NULL, mother_id INTEGER,
            PRIMARY KEY(animal,version)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS stall_ear_tag ON stall_animal(tag) WHERE tag<>'';
        CREATE TABLE IF NOT EXISTS stall_attempt (
            id INTEGER PRIMARY KEY, received TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'Reolink',
            observed TEXT, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
            digest TEXT, width INTEGER, height INTEGER, model TEXT, detected INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS stall_image ON stall_attempt(digest) WHERE digest IS NOT NULL;
        CREATE TABLE IF NOT EXISTS stall_clip (
            id INTEGER PRIMARY KEY, recording TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
            started TEXT NOT NULL, digest TEXT NOT NULL, format TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS stall_clip_sample (
            clip INTEGER NOT NULL REFERENCES stall_clip(id), offset_ms INTEGER NOT NULL,
            frame INTEGER NOT NULL REFERENCES stall_attempt(id), PRIMARY KEY(clip,offset_ms)
        );
        CREATE INDEX IF NOT EXISTS stall_sample_frame ON stall_clip_sample(frame);
        CREATE TRIGGER IF NOT EXISTS stall_clip_added AFTER INSERT ON stall_clip
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_sample_added AFTER INSERT ON stall_clip_sample
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TABLE IF NOT EXISTS stall_detection (
            frame INTEGER REFERENCES stall_attempt(id), slot INTEGER, score REAL NOT NULL, box TEXT NOT NULL,
            reference INTEGER REFERENCES stall_review(id), matches INTEGER,
            PRIMARY KEY(frame,slot)
        );
        CREATE TABLE IF NOT EXISTS stall_review (
            id INTEGER PRIMARY KEY, frame INTEGER NOT NULL REFERENCES stall_attempt(id), slot INTEGER NOT NULL,
            animal INTEGER REFERENCES stall_animal(id), feed TEXT NOT NULL, horns TEXT NOT NULL,
            verdict TEXT NOT NULL, roi TEXT, created TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS stall_review_animal ON stall_review(animal,frame,slot);
        CREATE INDEX IF NOT EXISTS stall_attempt_time ON stall_attempt(received);
        CREATE INDEX IF NOT EXISTS stall_count_time ON stall_attempt(coalesce(observed,received) DESC,id DESC)
            WHERE source IN ('Reolink','Videobild') AND digest IS NOT NULL AND detected IS NOT NULL;
        CREATE INDEX IF NOT EXISTS stall_review_slot ON stall_review(frame,slot,id);
        CREATE TRIGGER IF NOT EXISTS stall_attempt_change AFTER INSERT ON stall_attempt
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_review_change AFTER INSERT ON stall_review
          BEGIN UPDATE stall_version SET revision=revision+1; END;
    `);
    if (!db.prepare('PRAGMA table_info(stall_animal)').all().some(col=>col.name==='feed_hours'))
        db.exec('ALTER TABLE stall_animal ADD COLUMN feed_hours INTEGER');
    if (!db.prepare('PRAGMA table_info(stall_animal)').all().some(col=>col.name==='feed_since'))
        db.exec('ALTER TABLE stall_animal ADD COLUMN feed_since TEXT; UPDATE stall_animal SET feed_since=updated,version=version+1 WHERE feed_hours IS NOT NULL');
    // Keep previous versions and their foreign keys intact when upgrading an existing ledger.
    if (!db.prepare('PRAGMA table_info(stall_animal)').all().some(col=>col.name==='deleted_at')) {
        transaction(db, () => {
            db.exec(`
                ALTER TABLE stall_animal ADD COLUMN deleted_at TEXT;
                ALTER TABLE stall_animal_history ADD COLUMN deleted_at TEXT;
            `);
        });
    }
    if (!db.prepare('PRAGMA table_info(stall_animal)').all().some(col=>col.name==='number')) {
        transaction(db,()=>{
            db.exec(`ALTER TABLE stall_animal ADD COLUMN number TEXT NOT NULL DEFAULT '';
                ALTER TABLE stall_animal_history ADD COLUMN number TEXT NOT NULL DEFAULT '';
                CREATE UNIQUE INDEX stall_number ON stall_animal(number) WHERE number<>'';
                DROP TRIGGER IF EXISTS stall_animal_add;
                DROP TRIGGER IF EXISTS stall_animal_edit;`);
            for(const [name,event] of [['add','INSERT'],['edit','UPDATE']]){
                db.exec(`CREATE TRIGGER stall_animal_${name} AFTER ${event} ON stall_animal BEGIN
                    INSERT INTO stall_animal_history(animal,version,changed,name,number,tag,horns,born,mother_id,deleted_at)
                    VALUES(NEW.id,NEW.version,NEW.updated,NEW.name,NEW.number,NEW.tag,NEW.horns,NEW.born,NEW.mother_id,NEW.deleted_at);
                    UPDATE stall_version SET revision=revision+1;
                END`);
            }
        });
    }
    const reviewColumns = db.prepare('PRAGMA table_info(stall_review)').all().map(row=>row.name);
    if (!reviewColumns.includes('description'))
        db.exec("ALTER TABLE stall_review ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    if (!reviewColumns.includes('body_box'))
        db.exec('ALTER TABLE stall_review ADD COLUMN body_box TEXT');
    if (!db.prepare('PRAGMA table_info(stall_detection)').all().some(col=>col.name==='appearance'))
        db.exec("ALTER TABLE stall_detection ADD COLUMN appearance TEXT NOT NULL DEFAULT ''");
    db.exec("CREATE INDEX IF NOT EXISTS stall_missing_appearance ON stall_detection(frame) WHERE appearance=''");
    learning.initialize(db);
    water.initialize(db);
    identity.initialize(db);
    names.initialize(db);
}

function saveCount(db,input,cache) {
    return transaction(db,()=>learning.save(db,input,query=>autoCount(db,query,Date.now(),cache)));
}

function string(value, max) {
    if (typeof value !== 'string' || value.length > max) throw new InputError('Text fehlt oder ist zu lang.');
    return value.normalize('NFC').trim();
}

function transaction(db, work) {
    if(db.isTransaction)return work();
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = work();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

function animal(db, input) {
    const key = string(input.public_id, 80);
    if (!/^[\w-]{16,80}$/.test(key)) throw new InputError('Ungültige Tierkennung.');
    const typedName = string(input.name ?? '',100), horns = string(input.horns,500);
    const tag = string(input.tag,80).toUpperCase().replace(/\s+/g,'');
    const born = string(input.born,10), mother = input.mother_id ?? null;

    if (born && (!/^\d{4}-\d{2}-\d{2}$/.test(born) || !Number.isFinite(Date.parse(born)) ||
        new Date(born).toISOString().slice(0,10)!==born || born>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Vienna'}).format(new Date())))
        throw new InputError('Bitte ein gültiges Geburtsdatum angeben.');
    return transaction(db, () => {
        const previous = db.prepare('SELECT * FROM stall_animal WHERE public_id=?').get(key);
        if (previous?.deleted_at) conflict('Dieses Tier liegt im Papierkorb. Bitte zuerst wiederherstellen.');
        const number=string(input.number ?? previous?.number ?? '',80).toUpperCase().replace(/\s+/g,'');
        const name=typedName || previous?.name || names.creativeName(db,number || key);
        if(!previous && !number && !typedName && !tag && !horns && !input.feed_hours)
            throw new InputError('Bitte Name oder Tiernummer angeben.');
        if(number && db.prepare('SELECT 1 FROM stall_animal WHERE number=? AND public_id<>?').get(number,key))
            conflict('Tiernummer bereits vergeben. Bitte auch den Papierkorb prüfen.');
        const hours=input.feed_hours===undefined ? previous?.feed_hours ?? null : input.feed_hours;
        if (hours!==null && (!Number.isInteger(hours) || hours<4 || hours>24))
            throw new InputError('Bitte für die Futterkontrolle 4 bis 24 Stunden auswählen.');
        if (previous && number===previous.number && hours===previous.feed_hours && [name,tag,horns,mother,born].every((v,i)=>v===[previous.name,previous.tag,previous.horns,previous.mother_id,previous.born][i])) return previous.id;
        if ((previous?.version || 0)!==input.version) conflict('Tierdaten wurden inzwischen geändert. Bitte neu laden.');
        const owner = tag && db.prepare('SELECT id,deleted_at FROM stall_animal WHERE tag=? AND public_id<>?').get(tag,key);
        if (owner) conflict('Diese Ohrmarke gehört bereits zu einem Tier '+
            (owner.deleted_at ? ' im Papierkorb. Bitte wiederherstellen.' : '.'));
        if (mother!==null) {
            const parent = Number.isSafeInteger(mother) && db.prepare('SELECT born,deleted_at FROM stall_animal WHERE id=?').get(mother);
            if (!parent || (parent.deleted_at && mother!==previous?.mother_id) || (born && parent.born && parent.born>=born)) throw new InputError('Muttertier und Geburtsdatum prüfen.');
            if (previous && db.prepare(`WITH RECURSIVE ancestors(id) AS (SELECT ? UNION SELECT mother_id FROM stall_animal
                JOIN ancestors USING(id) WHERE mother_id IS NOT NULL) SELECT 1 FROM ancestors WHERE id=?`).get(mother,previous.id))
                throw new InputError('Die Zuordnung würde einen Abstammungskreis bilden.');
        }
        if (previous && born && db.prepare("SELECT 1 FROM stall_animal WHERE mother_id=? AND born<>'' AND born<=?").get(previous.id,born))
            throw new InputError('Das Geburtsdatum muss vor jenem der erfassten Lämmer liegen.');
        if (previous) {
            db.prepare('UPDATE stall_animal SET name=?, number=?, tag=?, horns=?, mother_id=?, born=?, feed_hours=?, feed_since=?, version=version+1, updated=? WHERE id=?')
                .run(name,number,tag,horns,mother,born,hours,hours ? previous.feed_since || now() : null,now(),previous.id);
            return previous.id;
        }
        return Number(db.prepare('INSERT INTO stall_animal(public_id,name,number,tag,horns,mother_id,born,feed_hours,feed_since,version,updated) VALUES(?,?,?,?,?,?,?,?,?,1,?)')
            .run(key,name,number,tag,horns,mother,born,hours,hours ? now() : null,now()).lastInsertRowid);
    });
}

function changeAnimalStatus(db, {public_id, version, action}) {
    if (typeof public_id!=='string' || !Number.isSafeInteger(version) || version<1 ||
        !['delete','restore'].includes(action)) throw new InputError('Ungültige Tieraktion.');
    return transaction(db, () => {
        const animal = db.prepare('SELECT id,version,deleted_at FROM stall_animal WHERE public_id=?').get(public_id);
        if (!animal) throw new InputError('Tier nicht gefunden.');
        const removing = action==='delete';
        if (Boolean(animal.deleted_at)===removing && animal.version===version+1) return animal.id;
        if (version!==animal.version || Boolean(animal.deleted_at)===removing)
            conflict('Tierdaten wurden inzwischen geändert. Bitte neu laden.');
        const time=now();
        db.prepare(`UPDATE stall_animal SET deleted_at=?, updated=?, version=version+1,
            feed_since=CASE WHEN ? AND feed_hours IS NOT NULL THEN ? ELSE feed_since END WHERE id=?`)
            .run(removing ? time : null,time,removing ? 0 : 1,time,animal.id);
        return animal.id;
    });
}

function frame(db, id) {
    const row = db.prepare('SELECT * FROM stall_attempt WHERE id=? AND digest IS NOT NULL').get(id);
    if (!row) throw new InputError('Aufnahme nicht gefunden.');
    row.detections = db.prepare(`SELECT d.slot,d.score,d.box,d.appearance,d.identity_note,d.matches,CASE WHEN d.identity_note='Einzelausschnitt' THEN a.id END AS suggestion
        FROM stall_detection d LEFT JOIN stall_review r ON r.id=d.reference
        LEFT JOIN stall_animal a ON a.id=r.animal AND a.deleted_at IS NULL WHERE d.frame=? ORDER BY d.slot`).all(id)
        .map(d=>({...d,box:JSON.parse(d.box)}));
    row.reviews = db.prepare(`SELECT * FROM stall_review WHERE frame=? AND id IN (
        SELECT max(id) FROM stall_review WHERE frame=? GROUP BY slot) ORDER BY slot`).all(id,id).map(r=>({...r,roi:JSON.parse(r.roi),body_box:JSON.parse(r.body_box)}));
    row.clips = db.prepare(`SELECT c.id,c.name,c.started,c.format,s.offset_ms FROM stall_clip_sample s
        JOIN stall_clip c ON c.id=s.clip WHERE s.frame=? ORDER BY c.id,s.offset_ms`).all(id);
    row.water=db.prepare('SELECT * FROM stall_water_result WHERE frame=?').get(id) || null;
    row.areas=water.areas(db,id);
    row.labels=water.labels(db,id);
    row.confirmed = row.reviews.filter(r=>r.verdict==='Schaf').length;
    row.unreviewed = row.detections.filter(d=>!row.reviews.some(r=>r.slot===d.slot)).length;
    return row;
}

function review(db,input) {
    const {frame:id, slot, verdict, feed, version} = input;
    let animalId=input.animal ?? null;
    const newKey=input.newAnimalKey ?? null;
    if (newKey!==null && (animalId!==null || verdict!=='Schaf' || typeof newKey!=='string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(newKey)))
        throw new InputError('Neues Tier und Tierauswahl prüfen.');
    const drink=input.drink ?? 'Unklar';
    const horns = string(input.horns,500);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(slot) || slot<1 || slot>1000 ||
        !['Schaf','Fehlalarm'].includes(verdict) || !feedStates.includes(feed) || !water.drinking.includes(drink) ||
        (verdict==='Fehlalarm' && (animalId!==null || feed!=='Unklar' || drink!=='Unklar' || horns)))
        throw new InputError('Ungültige Sichtung.');
    const roi = input.roi ?? null;
    if (roi!==null && ((animalId===null && !newKey) || !Array.isArray(roi) || roi.length!==4 ||
        !roi.every(v=>Number.isFinite(v) && v>=0 && v<=1) || roi[2]<=roi[0] || roi[3]<=roi[1]))
        throw new InputError('Hornbereich und Tierzuordnung prüfen.');
    return transaction(db,()=>{
        const picture = frame(db,id);
        if (drink==='Trinken und Nachfluss im Video sichtbar' && !picture.clips.length)
            throw new InputError('Nachfluss und Trinkbewegung bitte anhand eines zugehörigen Videos bestätigen.');
        if (slot > 1+Math.max(0,...picture.detections.map(d=>d.slot),...picture.reviews.map(r=>r.slot)))
            throw new InputError('Ungültige Bildnummer.');
        const prior = picture.reviews.find(r=>r.slot===slot);
        const description=string(input.description ?? prior?.description ?? '',500);
        const box=input.body_box===undefined ? prior?.body_box ?? null : input.body_box;
        if (box!==null && (!Array.isArray(box) || box.length!==4 || !box.every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
            box[2]<=box[0] || box[3]<=box[1])) throw new InputError('Bitte einen gültigen Tierausschnitt markieren.');
        if (newKey) {
            const existing=db.prepare('SELECT id FROM stall_animal WHERE public_id=?').get(newKey);
            if (existing && existing.id!==prior?.animal) conflict('Dieses Tier wurde bereits angelegt.');
            animalId=existing?.id ?? animal(db,{public_id:newKey,version:0,tag:'',horns:'',born:'',
                name:string(input.exampleName ?? '',100) || names.creativeName(db,newKey)});
        }
        if (prior && prior.animal===animalId && prior.verdict===verdict && prior.feed===feed && prior.drink===drink && prior.horns===horns && prior.description===description && JSON.stringify(prior.body_box)===JSON.stringify(box) && JSON.stringify(prior.roi)===JSON.stringify(roi)) return prior.id;
        if ((prior?.id || 0)!==version) conflict('Sichtung wurde inzwischen geändert. Bitte neu laden.');
        if (animalId!==null && (!Number.isSafeInteger(animalId) || !db.prepare('SELECT 1 FROM stall_animal WHERE id=? AND deleted_at IS NULL').get(animalId)))
            throw new InputError('Tier nicht gefunden.');
        if (animalId!==null && picture.reviews.some(r=>r.slot!==slot && r.animal===animalId))
            conflict('Dieses Tier ist auf dieser Aufnahme bereits zugeordnet.');
        return Number(db.prepare('INSERT INTO stall_review(frame,slot,animal,feed,horns,verdict,roi,created,drink,description,body_box) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
            .run(id,slot,animalId,feed,horns,verdict,roi && JSON.stringify(roi),now(),drink,description,box && JSON.stringify(box)).lastInsertRowid);
    });
}

function portraits(db,id) {
    return db.prepare(`SELECT r.frame,r.slot,r.description,CASE WHEN r.body_box IS NULL THEN d.appearance END AS appearance,f.width,f.height,f.observed,f.received,coalesce(f.observed,f.received) AS seen,
        coalesce(r.body_box,d.box,r.roi) AS box FROM stall_review r
        JOIN stall_attempt f ON f.id=r.frame LEFT JOIN stall_detection d ON d.frame=r.frame AND d.slot=r.slot
        WHERE r.animal=? AND r.verdict='Schaf' AND coalesce(r.body_box,d.box,r.roi) IS NOT NULL
        AND r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)
        ORDER BY (f.width>=1920 AND f.height>=1080) DESC,seen DESC,r.frame DESC,r.slot LIMIT 24`).all(id).map(row=>({...row,box:JSON.parse(row.box)}));
}

function feeding(db,id) {
    const since = new Date(Date.now()-30*86400000).toISOString();
    return db.prepare(`SELECT r.feed, count(*) AS sightings, max(coalesce(a.observed,a.received)) AS latest
        FROM stall_review r JOIN stall_attempt a ON a.id=r.frame
        WHERE r.animal=? AND coalesce(a.observed,a.received)>=? AND r.id=(SELECT max(id) FROM stall_review
            WHERE frame=r.frame AND slot=r.slot)
        GROUP BY r.feed ORDER BY sightings DESC,r.feed`).all(id,since);
}

function lambChecks(db,now=Date.now()) {
    const animals=db.prepare('SELECT id,name,tag,feed_hours,feed_since FROM stall_animal WHERE feed_hours IS NOT NULL AND deleted_at IS NULL ORDER BY id').all();
    const find=db.prepare(`SELECT r.feed,coalesce(f.observed,f.received) AS seen FROM stall_review r
        JOIN stall_attempt f ON f.id=r.frame WHERE r.animal=? AND r.verdict='Schaf' AND f.source NOT IN ('Vergleichsfoto','Lernbild') AND coalesce(f.observed,f.received)>=?
        AND r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)
        AND r.feed IN ('Futteraufnahme sichtbar','Vom Futterplatz verdrängt','Futter angeboten, frisst nicht') ORDER BY seen,r.id`);
    return animals.map(animal=>{
        let fed=null,refused=null,displaced=null,first=null,last=null;
        const gap=90*60000;
        const since=new Date(Math.max(Date.parse(animal.feed_since),now-(animal.feed_hours+3)*3600000)).toISOString();
        for(const row of find.all(animal.id,since)){
            const time=Date.parse(row.seen);
            if(time>now)continue;
            if(row.feed==='Futteraufnahme sichtbar'){fed=row.seen;first=last=null;continue;}
            if(row.feed==='Vom Futterplatz verdrängt')displaced=row.seen;else refused=row.seen;
            if(last===null || time-last>gap)first=time;
            last=time;
        }
        const warning=last!==null && now-last<=gap && last-first>=animal.feed_hours*3600000;
        return {...animal,fed,refused,displaced,warning,first:first===null?null:new Date(first).toISOString()};
    });
}

function overview(db,before) {
    if (!Number.isSafeInteger(before) || before<1) throw new InputError('Ungültiger Bildausschnitt.');
    const training=identity.training(db);
    const waterState=water.overview(db);
    if(training.learning)waterState.supply={warning:false,learning:true};
    return {training,
        animals: db.prepare('SELECT * FROM stall_animal WHERE deleted_at IS NULL ORDER BY id').all(),
        trash: db.prepare('SELECT id,public_id,name,number,tag,version,deleted_at FROM stall_animal WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all(),
        clips: db.prepare(`SELECT c.id,c.name,c.started,c.format,count(s.frame) AS samples
            FROM (SELECT * FROM stall_clip ORDER BY started DESC,id DESC LIMIT 20) c
            LEFT JOIN stall_clip_sample s ON s.clip=c.id GROUP BY c.id ORDER BY c.started DESC,c.id DESC`).all(),
        lastRemote: db.prepare("SELECT received,status FROM stall_attempt WHERE source='Fernzugriff' ORDER BY id DESC LIMIT 1").get() || null,
        lastVideo: db.prepare("SELECT received,status,reason FROM stall_attempt WHERE source='Videoarchiv' ORDER BY id DESC LIMIT 1").get() || null,
        lastAttempt: db.prepare("SELECT received,status,reason FROM stall_attempt WHERE source='Reolink' ORDER BY id DESC LIMIT 1").get() || null,
        frames: db.prepare('SELECT id,received,source,observed,detected,status FROM stall_attempt WHERE digest IS NOT NULL AND id<? ORDER BY id DESC LIMIT 21').all(before),
        coverage: db.prepare(`SELECT count(*) AS attempts,count(digest) AS images FROM stall_attempt WHERE source='Reolink' AND received>=?`).get(new Date(Date.now()-86400000).toISOString()),
        water:waterState, lambChecks:training.learning || !training.complete ? [] : lambChecks(db), feedStates
    };
}
module.exports = {transaction,saveCount,autoCount,portraits,lambChecks,initialize,animal,changeAnimalStatus,frame,review,overview,feeding};
