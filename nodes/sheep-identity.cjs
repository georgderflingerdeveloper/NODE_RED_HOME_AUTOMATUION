'use strict';

const {InputError,RetryConflict}=require('./sheep-ledger.cjs');
const week=7*24*3600000;

function initialize(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS stall_training (
        id INTEGER PRIMARY KEY CHECK(id=1), started TEXT NOT NULL, roster TEXT
    );
    CREATE TABLE IF NOT EXISTS stall_identity_photo (
        frame INTEGER PRIMARY KEY REFERENCES stall_attempt(id), animal INTEGER NOT NULL REFERENCES stall_animal(id),
        review INTEGER NOT NULL REFERENCES stall_review(id)
    );
    CREATE TABLE IF NOT EXISTS stall_identity_original (
        id INTEGER PRIMARY KEY, frame INTEGER NOT NULL REFERENCES stall_identity_photo(frame), digest TEXT NOT NULL UNIQUE,
        format TEXT NOT NULL CHECK(format IN ('png','jpg'))
    );
    CREATE TRIGGER IF NOT EXISTS stall_identity_original_added AFTER INSERT ON stall_identity_original
        BEGIN UPDATE stall_version SET revision=revision+1; END;
    CREATE INDEX IF NOT EXISTS stall_identity_animal ON stall_identity_photo(animal,frame);
    CREATE TRIGGER IF NOT EXISTS stall_training_change AFTER UPDATE ON stall_training
        BEGIN UPDATE stall_version SET revision=revision+1; END;
    CREATE TRIGGER IF NOT EXISTS stall_identity_added AFTER INSERT ON stall_identity_photo
        BEGIN UPDATE stall_version SET revision=revision+1; END;`);
    db.prepare('INSERT OR IGNORE INTO stall_training(id,started) VALUES(1,?)').run(new Date().toISOString());
    if(!db.prepare('PRAGMA table_info(stall_detection)').all().some(col=>col.name==='identity_note'))
        db.exec("ALTER TABLE stall_detection ADD COLUMN identity_note TEXT NOT NULL DEFAULT 'Einzelprüfung ausstehend'");
}
function roster(db){
    return db.prepare(`SELECT a.id,EXISTS(SELECT 1 FROM stall_identity_photo WHERE animal=a.id) AS pictured
        FROM stall_animal a WHERE a.deleted_at IS NULL ORDER BY a.id`).all();
}
function training(db,now=Date.now()){
    const current=db.prepare('SELECT started,roster FROM stall_training WHERE id=1').get();
    const rows=roster(db), ids=rows.map(r=>r.id);
    const ends=new Date(Date.parse(current.started)+week).toISOString();
    return {started:current.started,ends,learning:now<Date.parse(ends),total:ids.length,
        pictured:rows.filter(r=>r.pictured).length, roster:ids,complete:ids.length>0 && rows.every(r=>r.pictured) && current.roster===JSON.stringify(ids)};
}
function confirmRoster(db,{animals}){
    const state=training(db);
    if(!state.total || state.pictured!==state.total || JSON.stringify(animals)!==JSON.stringify(state.roster))
        throw new RetryConflict('Bitte alle Schafe mit Einzelbildern erfassen und den Bestand neu laden.');
    const encoded=JSON.stringify(animals);
    db.prepare('UPDATE stall_training SET roster=? WHERE id=1 AND roster IS NOT ?').run(encoded,encoded);
    return state.total;
}
function attach(db,frame,{animal,key,roi},original){
    if(!Array.isArray(roi) || roi.length!==4 || !roi.every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
       (animal!==null && !Number.isSafeInteger(animal)) || (animal===null && !/^[a-zA-Z0-9_-]{16,80}$/.test(key || '')))
        throw new InputError('Ein einzelnes Schaf und einen gültigen Kopf- oder Hornbereich wählen.');
    const image=db.prepare('SELECT width,height FROM stall_attempt WHERE id=? AND digest IS NOT NULL').get(frame);
    if(!image || (roi[2]-roi[0])*image.width<24 || (roi[3]-roi[1])*image.height<24)
        throw new InputError('Der markierte Kopf- oder Hornbereich muss mindestens 24 mal 24 Bildpunkte umfassen.');
    const area=JSON.stringify(roi);
    db.exec('BEGIN IMMEDIATE');
    try{
        let id=animal;
        if(id===null)id=db.prepare('SELECT id FROM stall_animal WHERE public_id=?').get(key)?.id;
        if(id!==undefined && !db.prepare('SELECT 1 FROM stall_animal WHERE id=? AND deleted_at IS NULL').get(id))
            throw new InputError('Schaf nicht in der aktiven Tierkartei.');
        const prior=db.prepare('SELECT p.animal,r.roi FROM stall_identity_photo p JOIN stall_review r ON r.id=p.review WHERE p.frame=?').get(frame);
        if(prior && (prior.animal!==id || prior.roi!==area))throw new RetryConflict('Dieses Foto ist bereits als Vergleichsfoto zugeordnet.');
        if(!prior){
            const now=new Date().toISOString();
            if(!id)id=Number(db.prepare("INSERT INTO stall_animal(public_id,name,tag,horns,born,version,updated) VALUES(?,?,'','','',1,?)").run(key,require('./sheep-names.cjs').creativeName(db,key),now).lastInsertRowid);
            const hits=db.prepare('SELECT slot,box FROM stall_detection WHERE frame=? ORDER BY slot').all(frame);
            const overlap=hits.filter(d=>{
                const [l,t,r,b]=JSON.parse(d.box);
                return Math.max(0,Math.min(r,roi[2])-Math.max(l,roi[0]))*Math.max(0,Math.min(b,roi[3])-Math.max(t,roi[1]))>
                    (roi[2]-roi[0])*(roi[3]-roi[1])*.2;
            });
            if(overlap.length>1)throw new InputError('Im markierten Bereich überlagern sich mehrere Tiere. Bitte ein klareres Einzelfoto wählen.');
            const previous=db.prepare('SELECT slot,animal FROM stall_review WHERE frame=? ORDER BY slot').all(frame);
            const slot=overlap[0]?.slot ?? 1+Math.max(0,...hits.map(h=>h.slot),...previous.map(r=>r.slot));
            if(previous.some(r=>r.slot===slot || r.animal===id))throw new RetryConflict('Dieser Treffer ist bereits beurteilt. Bitte ein eigenes Vergleichsfoto verwenden.');
            const review=db.prepare("INSERT INTO stall_review(frame,slot,animal,feed,horns,verdict,roi,created,drink) VALUES(?,?,?,'Unklar','','Schaf',?,?,'Unklar')")
                .run(frame,slot,id,area,now);
            db.prepare('INSERT INTO stall_identity_photo VALUES(?,?,?)').run(frame,id,Number(review.lastInsertRowid));
        }
        if(original)db.prepare('INSERT OR IGNORE INTO stall_identity_original(frame,digest,format) VALUES(?,?,?)').run(frame,original.digest,original.format);
        db.exec('COMMIT');
        return {id:frame,animal:id};
    }catch(error){db.exec('ROLLBACK');throw error;}
}
module.exports={initialize,training,confirmRoster,attach};
