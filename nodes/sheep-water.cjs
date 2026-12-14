'use strict';

const {InputError, RetryConflict} = require('./sheep-ledger.cjs');
const levels = ['Unklar','Wasser sichtbar','Niedrig oder leer'];
const drinking = ['Unklar','Am Tränker','Trinken sichtbar','Trinken und Nachfluss im Video sichtbar','Versuch ohne sichtbaren Wasserbezug'];
const cameraSources = ['Reolink','Videobild'];

function initialize(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS stall_learning_image (
            frame INTEGER PRIMARY KEY REFERENCES stall_attempt(id), observed TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS stall_learning_added AFTER INSERT ON stall_learning_image
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE INDEX IF NOT EXISTS stall_frame_page ON stall_attempt(id) WHERE digest IS NOT NULL;
        CREATE INDEX IF NOT EXISTS stall_attempt_source_id ON stall_attempt(source,id);
        CREATE TABLE IF NOT EXISTS stall_water_reference (
            id INTEGER PRIMARY KEY, frame INTEGER NOT NULL REFERENCES stall_attempt(id),
            level TEXT NOT NULL, roi TEXT NOT NULL, created TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS stall_water_ref_frame ON stall_water_reference(frame,id);
        CREATE TABLE IF NOT EXISTS stall_area (
            frame INTEGER NOT NULL REFERENCES stall_attempt(id), kind TEXT NOT NULL CHECK(kind IN ('Tränker','Futterkrippe')),
            roi TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(frame,kind)
        );
        CREATE TABLE IF NOT EXISTS stall_trough_position (
            id INTEGER PRIMARY KEY CHECK(id=1), frame INTEGER NOT NULL REFERENCES stall_attempt(id),
            width INTEGER NOT NULL, height INTEGER NOT NULL, roi TEXT NOT NULL, version INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS stall_trough_added AFTER INSERT ON stall_trough_position
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_trough_edited AFTER UPDATE ON stall_trough_position
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        INSERT OR IGNORE INTO stall_trough_position(id,frame,width,height,roi,version)
          SELECT 1,a.id,a.width,a.height,m.roi,m.version FROM stall_area m JOIN stall_attempt a ON a.id=m.frame
          WHERE NOT EXISTS(SELECT 1 FROM stall_trough_position) AND m.kind='Tränker'
          AND a.source IN ('Reolink','Videobild') AND a.width>0 AND a.height>0 ORDER BY a.id DESC LIMIT 1;
        CREATE VIEW IF NOT EXISTS stall_visible_area AS
          SELECT a.id AS frame,'Tränker' AS kind,p.roi,p.version,1 AS fixed FROM stall_attempt a
          JOIN stall_trough_position p ON a.width*p.height=a.height*p.width
          WHERE a.digest IS NOT NULL AND a.source IN ('Reolink','Videobild')
          UNION ALL
          SELECT m.frame,m.kind,m.roi,m.version,0 AS fixed FROM stall_area m JOIN stall_attempt a ON a.id=m.frame
          WHERE m.kind<>'Tränker' OR a.source NOT IN ('Reolink','Videobild') OR NOT EXISTS(
            SELECT 1 FROM stall_trough_position p WHERE a.width*p.height=a.height*p.width);
        CREATE VIEW IF NOT EXISTS stall_camera_area AS
          SELECT a.id AS frame,p.kind,p.roi,p.version,1 AS fixed FROM stall_attempt a
          JOIN stall_hd_area p ON a.width*p.height=a.height*p.width
          WHERE a.digest IS NOT NULL AND a.source IN ('Reolink','Videobild')
          UNION ALL
          SELECT m.frame,m.kind,m.roi,m.version,0 AS fixed FROM stall_area m JOIN stall_attempt a ON a.id=m.frame
          WHERE a.source NOT IN ('Reolink','Videobild') OR NOT EXISTS(
            SELECT 1 FROM stall_hd_area p WHERE p.kind=m.kind AND a.width*p.height=a.height*p.width);
        CREATE TRIGGER IF NOT EXISTS stall_area_added AFTER INSERT ON stall_area
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_area_edited AFTER UPDATE ON stall_area
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TABLE IF NOT EXISTS stall_water_result (
            frame INTEGER PRIMARY KEY REFERENCES stall_attempt(id), observed TEXT NOT NULL,
            level TEXT NOT NULL, reason TEXT NOT NULL, near_count INTEGER,
            low_ref INTEGER REFERENCES stall_water_reference(id), wet_ref INTEGER REFERENCES stall_water_reference(id)
        );
        CREATE INDEX IF NOT EXISTS stall_water_time ON stall_water_result(observed);
        CREATE TRIGGER IF NOT EXISTS stall_water_ref_added AFTER INSERT ON stall_water_reference
          BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_water_result_added AFTER INSERT ON stall_water_result
          BEGIN UPDATE stall_version SET revision=revision+1; END;
    `);
    require('./sheep-levels.cjs').initialize(db);
    if (!db.prepare('PRAGMA table_info(stall_review)').all().some(col=>col.name==='drink'))
        db.exec("ALTER TABLE stall_review ADD COLUMN drink TEXT NOT NULL DEFAULT 'Unklar'");
}

function labels(db,frame){
    return db.prepare(`SELECT t.id,t.name,t.number,r.slot,coalesce(r.body_box,d.box,r.roi) AS box
        FROM stall_review r JOIN stall_animal t ON t.id=r.animal AND t.deleted_at IS NULL
        LEFT JOIN stall_detection d ON d.frame=r.frame AND d.slot=r.slot
        WHERE r.frame=? AND r.verdict='Schaf' AND (t.name<>'' OR t.number<>'')
        AND r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)`).all(frame)
        .filter(row=>row.box).map(row=>({...row,box:JSON.parse(row.box)}));
}

function areas(db,frame) {
    return db.prepare('SELECT kind,roi,version,fixed FROM stall_camera_area WHERE frame=? ORDER BY kind').all(frame)
        .map(row=>({...row,roi:JSON.parse(row.roi)}));
}

function saveArea(db,{frame,kind,roi,version}) {
    const picture=Number.isSafeInteger(frame) && db.prepare('SELECT width,height,source FROM stall_attempt WHERE id=? AND digest IS NOT NULL').get(frame);
    if (!picture || !['Tränker','Futterkrippe'].includes(kind) || !Number.isSafeInteger(version) || version<0 ||
        !Array.isArray(roi) || roi.length!==4 || !roi.every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
        (roi[2]-roi[0])*picture.width<4 || (roi[3]-roi[1])*picture.height<4)
        throw new InputError('Bitte auf dem Foto einen Bereich mit mindestens vier Bildpunkten Breite und Höhe auswählen.');
    const encoded=JSON.stringify(roi);
    if(cameraSources.includes(picture.source)){
        const table=kind==='Tränker'?'stall_trough_position':'stall_feed_position';
        const current=db.prepare(`SELECT * FROM ${table} WHERE id=1`).get();
        if(current && current.width*picture.height!==current.height*picture.width)
            throw new InputError('Das Seitenverhältnis weicht von der festen Stallansicht ab.');
        if(current?.roi===encoded)return current.version;
        const result=current
            ? db.prepare(`UPDATE ${table} SET roi=?,frame=?,width=?,height=?,version=version+1 WHERE id=1 AND version=?`)
                .run(encoded,frame,picture.width,picture.height,version)
            : version===0 && db.prepare(`INSERT OR IGNORE INTO ${table} VALUES(1,?,?,?,?,1)`)
                .run(frame,picture.width,picture.height,encoded);
        if(result?.changes)return version+1;
        throw new RetryConflict('Die feste Bildposition wurde inzwischen geändert. Bitte das Foto erneut öffnen.');
    }
    const changed=version===0
        ? db.prepare('INSERT OR IGNORE INTO stall_area(frame,kind,roi,version) VALUES(?,?,?,1)').run(frame,kind,encoded)
        : db.prepare('UPDATE stall_area SET roi=?,version=version+1 WHERE frame=? AND kind=? AND version=? AND roi<>?')
            .run(encoded,frame,kind,version,encoded);
    if (changed.changes) return version+1;
    const current=db.prepare('SELECT roi,version FROM stall_area WHERE frame=? AND kind=?').get(frame,kind);
    if (current?.roi===encoded) return current.version;
    throw new RetryConflict('Dieser Bildbereich wurde zwischenzeitlich geändert. Bitte das Foto erneut öffnen.');
}

function freshAssessment(last,now){
    const age=now-Date.parse(last?.observed);
    return !last?.receivedOnly && age>=0 && age<20*60000;
}

// Only an explicit observation during playback verifies both drinking and replenishment.
function supply(db,last,now=Date.now()) {
    const cutoff=new Date(now-60*60000).toISOString();
    const evidence=db.prepare(`SELECT DISTINCT a.id, coalesce(a.observed,a.received) AS seen,r.drink FROM stall_review r
        JOIN stall_attempt a ON a.id=r.frame WHERE coalesce(a.observed,a.received)>=?
        AND r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)
        AND r.verdict='Schaf' AND (r.drink='Versuch ohne sichtbaren Wasserbezug' OR
        (r.drink='Trinken und Nachfluss im Video sichtbar' AND EXISTS(SELECT 1 FROM stall_clip_sample WHERE frame=r.frame)))
        ORDER BY seen DESC`).all(cutoff);
    const problem=evidence.find(e=>e.drink==='Versuch ohne sichtbaren Wasserbezug');
    const positive=evidence.filter(e=>e.drink==='Trinken und Nachfluss im Video sichtbar');
    if (last?.level==='Niedrig oder leer') return {warning:true,text:'Niedriger oder leerer Tränker zuletzt festgestellt. Bitte jetzt vor Ort prüfen.'};
    if (problem && (!positive.length || problem.seen>=positive[0].seen))
        return {warning:true,text:'Trinkversuch ohne sichtbaren Wasserbezug. Bitte den Nachfluss jetzt vor Ort prüfen.'};
    if (!freshAssessment(last,now))
        return {warning:true,text:'Seit 20 Minuten fehlt eine aktuelle Bildbeurteilung. Bitte die Wasserversorgung vor Ort prüfen.'};
    const recent=positive.filter(e=>!problem || e.seen>problem.seen);
    if (recent.length<2 || Date.parse(recent[0].seen)-Date.parse(recent.at(-1).seen)<10*60000)
        return {warning:true,text:'Wiederholtes Trinken mit sichtbarem Nachfluss ist in der letzten Stunde unbestätigt. Bitte den Tränker prüfen.'};
    return {warning:false,text:'Trinken mit Nachfluss wurde im Video mehrfach bestätigt. Letzter Nachweis',seen:recent[0].seen};
}

function reference(db,input) {
    const {frame,level,roi,version}=input;
    const picture=Number.isSafeInteger(frame) && db.prepare('SELECT source,width,height,EXISTS(SELECT 1 FROM stall_learning_image WHERE frame=a.id) AS uploaded,EXISTS(SELECT 1 FROM stall_water_result WHERE frame=a.id) AS camera FROM stall_attempt a WHERE id=? AND digest IS NOT NULL').get(frame);
    if (!picture || (!cameraSources.includes(picture.source) && !picture.camera && !(picture.uploaded && input.fixedView===true)) || !levels.slice(1).includes(level) ||
        !Array.isArray(roi) || roi.length!==4 || !roi.every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
        (roi[2]-roi[0])*picture.width<24 || (roi[3]-roi[1])*picture.height<16)
        throw new InputError('Kamerabild, sichtbaren Wasserstand und einen ausreichend großen Innenbereich auswählen.');
    const encoded=JSON.stringify(roi);
    const latest=db.prepare('SELECT * FROM stall_water_reference ORDER BY id DESC LIMIT 1').get();
    if (latest?.frame===frame && latest.level===level && latest.roi===encoded) return latest.id;
    if ((latest?.id || 0)!==version) throw new RetryConflict('Tränkerreferenz inzwischen geändert. Bitte neu laden.');
    return Number(db.prepare('INSERT INTO stall_water_reference(frame,level,roi,created) VALUES(?,?,?,?)')
        .run(frame,level,encoded,new Date().toISOString()).lastInsertRowid);
}

function overview(db) {
    const ref=db.prepare('SELECT id,level,roi FROM stall_water_reference ORDER BY id DESC LIMIT 1').get();
    const observations=`SELECT frame,observed,level,reason,near_count,0 AS receivedOnly FROM stall_water_result
        UNION ALL SELECT r.frame,coalesce(w.observed,a.observed,a.received),r.level,'Im Bild bestätigt',NULL,coalesce(w.observed,a.observed) IS NULL
        FROM stall_water_reference r JOIN stall_attempt a ON a.id=r.frame LEFT JOIN stall_water_result w ON w.frame=r.frame
        WHERE (w.frame IS NOT NULL OR a.source IN ('Reolink','Videobild'))
        AND r.id=(SELECT max(id) FROM stall_water_reference WHERE frame=r.frame)`;
    const last=db.prepare(`SELECT * FROM (${observations}) ORDER BY observed DESC,(reason='Im Bild bestätigt') DESC,frame DESC LIMIT 1`).get();
    const low=db.prepare(`SELECT frame,observed,receivedOnly FROM (${observations}) WHERE level='Niedrig oder leer' ORDER BY observed DESC LIMIT 1`).get();
    const drink=db.prepare(`SELECT r.drink,r.animal,r.slot,r.frame,coalesce(a.observed,a.received) AS observed
        FROM stall_review r JOIN stall_attempt a ON a.id=r.frame WHERE drink<>'Unklar' AND
        r.id=(SELECT max(id) FROM stall_review WHERE frame=r.frame AND slot=r.slot)
        ORDER BY observed DESC,r.id DESC LIMIT 1`).get();
    const encounter=db.prepare(`SELECT c.id,c.started,min(s.offset_ms) AS firstMs,max(s.offset_ms) AS lastMs,
        count(*) AS samples FROM (SELECT id,started FROM stall_clip ORDER BY started DESC LIMIT 100) c
        JOIN stall_clip_sample s ON s.clip=c.id JOIN stall_water_result w ON w.frame=s.frame
        WHERE w.near_count>0 GROUP BY c.id HAVING count(DISTINCT s.frame)>=2 ORDER BY c.started DESC LIMIT 1`).get();
    return {supply:supply(db,last),encounter:encounter || null,reference:ref ? {...ref,roi:JSON.parse(ref.roi)} : null,last:last || null, lastLow:low || null, drink:drink || null,
        stale:!freshAssessment(last,Date.now()), levels, drinking};
}

function cameraStatus(db,now=Date.now()) {
    // Older releases already recorded genuine UID answers. A deferred retry is not a new answer.
    const check=db.prepare(`SELECT received,status,reason FROM stall_attempt WHERE source='Kamerastatus'
        ORDER BY id DESC LIMIT 1`).get() || db.prepare(`SELECT received,status,'Fernzugriff über UID' AS reason
        FROM stall_attempt WHERE source='Fernzugriff' AND status IN ('UID-Anmeldung abgewiesen (401)','UID-Anmeldung erfolgreich')
        ORDER BY id DESC LIMIT 1`).get();
    if (!check) return {state:'unknown',label:'Noch nicht geprüft',checked:null,detail:''};
    const age=now-Date.parse(check.received);
    if (!(age>=0 && age<=20*60000))
        return {state:'unknown',label:'Status veraltet',checked:check.received,detail:[check.status,check.reason].filter(Boolean).join(' · ')};
    const state=check.status.includes('401')?'denied':['Online','UID-Anmeldung erfolgreich'].includes(check.status)?'online':'unknown';
    const label={denied:'Online · Anmeldung abgewiesen (401)',online:'Online',unknown:'Erreichbarkeit unbestätigt'}[state];
    return {state,label,checked:check.received,detail:check.reason};
}

function learning(db,before,onlyReferences) {
    if (!Number.isSafeInteger(before) || before<1) throw new InputError('Ungültige Bildseite.');
    const rows=db.prepare(`SELECT a.id,a.source,a.received,coalesce(l.observed,w.observed,a.observed) IS NULL AS receivedOnly,coalesce(l.observed,w.observed,a.observed,a.received) AS observed,
        r.level,r.roi,l.frame IS NOT NULL AS uploaded,
        (SELECT json_group_array(json_object('kind',kind,'roi',json(roi),'version',version,'fixed',fixed) ORDER BY kind)
            FROM stall_camera_area WHERE frame=a.id) AS areas FROM stall_attempt a
        LEFT JOIN stall_learning_image l ON l.frame=a.id LEFT JOIN stall_water_result w ON w.frame=a.id
        LEFT JOIN stall_water_reference r ON r.id=(SELECT max(id) FROM stall_water_reference WHERE frame=a.id)
        WHERE a.digest IS NOT NULL AND a.id<? AND (a.source IN ('Reolink','Videobild') OR
        w.frame IS NOT NULL OR l.frame IS NOT NULL OR r.id IS NOT NULL) AND (?=0 OR r.id IS NOT NULL)
        ORDER BY a.id DESC LIMIT 13`).all(before,Number(onlyReferences));
    const ref=db.prepare('SELECT id,roi FROM stall_water_reference ORDER BY id DESC LIMIT 1').get();
    return {images:rows.slice(0,12).map(row=>({...row,areas:JSON.parse(row.areas),roi:JSON.parse(row.roi),labels:labels(db,row.id)})),more:rows.length>12,
        reference:ref?{id:ref.id,roi:JSON.parse(ref.roi)}:null, camera:cameraStatus(db)};
}

module.exports={labels,areas,saveArea,supply,initialize,reference,overview,drinking,cameraStatus,learning};
