'use strict';

const {DatabaseSync} = require('node:sqlite');
const {randomUUID} = require('node:crypto');

const kinds = {
    census: ['Herdenzählung', 'Tiere'], birth: ['Geburt', 'Lämmer'], loss: ['Ausfall', 'Tiere'],
    arrival: ['Zugang', 'Tiere'], departure: ['Abgang', 'Tiere'],
    feed: ['Futterstand', 'kg'], feedAdded: ['Futter nachgefüllt', 'kg'],
    water: ['Wasserstand', 'l'], waterAdded: ['Wasser nachgefüllt', 'l'],
    pasture: ['Weide'], disease: ['Krankheit'], parasites: ['Parasiten'],
    deworming: ['Entwurmung'], eating: ['Fressverhalten'], note: ['Besonderheit'], observation: ['Tierbeobachtung']
};
const behaviors = ['Frisst','Trinkt','Liegt','Steht','Geht oder läuft','Abseits der Gruppe','Sonstiges','Auf dem Foto unklar'];
const subjectKey = subject => subject.trim().normalize('NFC').replace(/\s+/g,' ').toLocaleLowerCase('de-AT');
const animalKinds = ['census', 'birth', 'loss', 'arrival', 'departure'];
const maxPhoto = 10 * 1024 * 1024;
const dayMs = 86400000;
const today = () => new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Vienna'}).format(new Date());
const dayNumber = day => Date.parse(day) / dayMs;
class InputError extends Error {}
class RetryConflict extends InputError {}

function openLedger(file) {
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA foreign_keys=ON;
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS ledger (identity TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS entry (
            id INTEGER PRIMARY KEY, request TEXT UNIQUE NOT NULL, day TEXT NOT NULL,
            kind TEXT NOT NULL, amount REAL, subject TEXT NOT NULL, note TEXT NOT NULL,
            created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX IF NOT EXISTS entry_kind_date ON entry(kind, day DESC, id DESC);
        CREATE INDEX IF NOT EXISTS entry_date ON entry(day DESC, id DESC);
        CREATE TABLE IF NOT EXISTS photo (
            entry_id INTEGER PRIMARY KEY REFERENCES entry(id), mime TEXT NOT NULL, bytes BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS observation (
            entry_id INTEGER PRIMARY KEY REFERENCES entry(id), subject_key TEXT NOT NULL,
            behavior TEXT NOT NULL, clock TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS observation_subject ON observation(subject_key,entry_id);
    `);
    db.prepare('INSERT INTO ledger SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ledger)').run(randomUUID());
    return db;
}

function readPhoto(data) {
    if (!data) return null;
    const match = typeof data === 'string' && data.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/);
    if (!match || match[2].length > 4 * Math.ceil(maxPhoto / 3)) throw new InputError('Bitte JPEG, PNG oder WebP bis 10 MB wählen.');
    const bytes = Buffer.from(match[2], 'base64');
    const mime = match[1];
    const valid = mime === 'png' ? bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a'
        : mime === 'jpeg' ? bytes.subarray(0,3).toString('hex') === 'ffd8ff'
        : bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP';
    if (!valid || bytes.length > maxPhoto) throw new InputError('Das Fotoformat konnte nicht gelesen werden.');
    return {mime:'image/'+mime, bytes};
}

function save(db, input) {
    const {day, kind, amount = null, subject = '', note = '', request} = input || {};
    if (!Object.hasOwn(kinds,kind) || typeof request !== 'string' || !/^[\w-]{16,80}$/.test(request)) throw new InputError('Ungültiger Eintrag.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0,10) !== day || day > today()) throw new InputError('Bitte ein gültiges Datum bis heute wählen.');
    if (typeof subject !== 'string' || subject.length > 120 || typeof note !== 'string' || note.length > 2000) throw new InputError('Tier, Gruppe oder Notiz ist zu lang.');
    const observing = kind === 'observation';
    const {behavior, clock = ''} = input;
    if (observing && (!subject.trim() || !behaviors.includes(behavior) || typeof clock !== 'string' ||
        (clock && !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)))) throw new InputError('Bitte Tier oder Gruppe, Verhalten und eine gültige Beobachtungszeit angeben.');
    const unit = kinds[kind][1];
    if (unit) {
        const zeroAllowed = ['census','feed','water'].includes(kind);
        if (!Number.isFinite(amount) || amount > 1e9 || amount < 0 || (!zeroAllowed && amount === 0) ||
            (animalKinds.includes(kind) && !Number.isInteger(amount))) throw new InputError('Bitte eine gültige Menge in '+unit+' eingeben.');
    } else if (!observing && !note.trim()) throw new InputError('Bitte die Beobachtung oder Maßnahme beschreiben.');
    const photo = readPhoto(input.photo);
    db.exec('BEGIN IMMEDIATE');
    try {
        const existing = db.prepare('SELECT id,day,kind,amount,subject,note FROM entry WHERE request=?').get(request);
        if (existing) {
            const attachment = db.prepare('SELECT mime,bytes FROM photo WHERE entry_id=?').get(existing.id);
            const samePhoto = attachment ? photo && attachment.mime === photo.mime && photo.bytes.equals(attachment.bytes) : !photo;
            const observation = observing && db.prepare('SELECT behavior,clock FROM observation WHERE entry_id=?').get(existing.id);
            if ((observing && (observation?.behavior !== behavior || observation?.clock !== clock)) || existing.day !== day || existing.kind !== kind || existing.amount !== (unit ? amount : null) ||
                existing.subject !== subject.trim() || existing.note !== note.trim() || !samePhoto)
                throw new RetryConflict('Die ursprüngliche Eingabe ist bereits gespeichert. Bitte den Verlauf prüfen und einen neuen Eintrag beginnen.');
            db.exec('COMMIT');
            return existing.id;
        }
        const {lastInsertRowid:id} = db.prepare('INSERT INTO entry(request,day,kind,amount,subject,note) VALUES(?,?,?,?,?,?)')
            .run(request,day,kind,unit ? amount : null,subject.trim(),note.trim());
        if (observing) db.prepare('INSERT INTO observation VALUES(?,?,?,?)').run(id,subjectKey(subject),behavior,clock);
        if (photo) db.prepare('INSERT INTO photo VALUES(?,?,?)').run(id,photo.mime,photo.bytes);
        if (animalKinds.includes(kind)) {
            let count = null;
            for (const row of db.prepare("SELECT kind,amount FROM entry WHERE kind IN ('census','birth','loss','arrival','departure') ORDER BY day,id").iterate()) {
                if (row.kind === 'census') count = row.amount;
                else if (count !== null) count += ['loss','departure'].includes(row.kind) ? -row.amount : row.amount;
                if (count !== null && count < 0) throw new InputError('Der Herdenstand würde negativ. Bitte Datum, Zählung und Tierzahl prüfen.');
            }
        }
        db.exec('COMMIT');
        return Number(id);
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

function forecast(db, kind, asOf) {
    // At equal dates, entries are applied in recording order. Use the last reading per day.
    const reading = db.prepare('SELECT day,id,amount FROM entry WHERE kind=? AND day<=? ORDER BY day DESC,id DESC LIMIT 1').get(kind,asOf);
    if (!reading) return {};
    const previous = db.prepare('SELECT day,id,amount FROM entry WHERE kind=? AND day<? ORDER BY day DESC,id DESC LIMIT 1').get(kind,reading.day);
    const additions = db.prepare('SELECT coalesce(sum(amount),0) AS total FROM entry WHERE kind=? AND (day,id)>(?,?) AND (day,id)<=(?,?)');
    const after = additions.get(kind+'Added',reading.day,reading.id,asOf,Number.MAX_SAFE_INTEGER).total;
    const result = {day:reading.day, measured:reading.amount, added:after};
    if (!previous) return result;
    const added = additions.get(kind+'Added',previous.day,previous.id,reading.day,reading.id).total;
    const days = dayNumber(reading.day) - dayNumber(previous.day);
    const rate = (previous.amount + added - reading.amount) / days;
    if (rate <= 0) return result;
    // A later refill cannot be consumed before it was added.
    let stock = reading.amount, lastDay = reading.day;
    for (const row of db.prepare('SELECT day,amount FROM entry WHERE kind=? AND (day,id)>(?,?) AND day<=? ORDER BY day,id').iterate(kind+'Added',reading.day,reading.id,asOf)) {
        stock = Math.max(0,stock-rate*(dayNumber(row.day)-dayNumber(lastDay))) + row.amount;
        lastDay = row.day;
    }
    const estimate = Math.max(0,stock-rate*(dayNumber(asOf)-dayNumber(lastDay)));
    return {...result, from:previous.day, rate, estimate, daysLeft:estimate/rate};
}

function summary(db, asOf = today()) {
    const census = db.prepare("SELECT id,day,amount FROM entry WHERE kind='census' AND day<=? ORDER BY day DESC,id DESC LIMIT 1").get(asOf);
    let count = null;
    if (census) count = census.amount + db.prepare(`SELECT coalesce(sum(CASE WHEN kind IN ('birth','arrival') THEN amount ELSE -amount END),0) AS change
        FROM entry WHERE kind IN ('birth','arrival','departure','loss') AND (day,id)>(?,?) AND day<=?`).get(census.day,census.id,asOf).change;
    const stats = db.prepare(`SELECT kind,count(*) AS records,sum(amount) AS amount FROM entry
        WHERE day BETWEEN date(?,'-29 days') AND ? GROUP BY kind ORDER BY kind`).all(asOf,asOf);
    const revision = db.prepare('SELECT max(id) AS id FROM entry').get().id || 0;
    return {today:asOf, kinds, behaviors, count, censusDay:census?.day, stats, revision,
        feed:forecast(db,'feed',asOf), water:forecast(db,'water',asOf)};
}

function history(db, page = 0, kind = '') {
    if (!Number.isSafeInteger(page) || page<0 || page>10000000 || (kind && !Object.hasOwn(kinds,kind))) throw new InputError('Ungültige Verlaufsauswahl.');
    const filter = kind ? 'WHERE kind=?' : '';
    const args = kind ? [kind] : [];
    const rows = db.prepare(`SELECT entry.id,day,kind,amount,subject,note,observation.behavior,observation.clock,photo.entry_id IS NOT NULL AS hasPhoto
        FROM entry LEFT JOIN photo ON entry.id=photo.entry_id LEFT JOIN observation ON observation.entry_id=entry.id ${filter} ORDER BY day DESC,id DESC LIMIT 21 OFFSET ?`).all(...args,page*20);
    return {rows:rows.slice(0,20), more:rows.length>20};
}
function observations(db, subject = '', page = 0) {
    if (typeof subject !== 'string' || subject.length > 120 || !Number.isSafeInteger(page) || page<0 || page>10000000)
        throw new InputError('Ungültige Tierauswahl.');
    const subjects = db.prepare(`SELECT o.subject_key AS key, e.subject AS name FROM observation o
        JOIN entry e ON e.id=o.entry_id WHERE e.id=(SELECT max(entry_id) FROM observation WHERE subject_key=o.subject_key)
        ORDER BY o.subject_key`).all();
    const key = subjectKey(subject);
    if (!key) return {subjects,patterns:[],rows:[],more:false};
    const patterns = db.prepare(`SELECT behavior,count(*) AS records,count(DISTINCT day) AS days,
        min(day) AS firstDay,max(day) AS lastDay FROM observation JOIN entry ON id=entry_id
        WHERE subject_key=? GROUP BY behavior ORDER BY days DESC,records DESC,behavior`).all(key);
    const rows = db.prepare(`SELECT e.id,e.day,e.subject,e.note,o.clock,o.behavior,p.entry_id IS NOT NULL AS hasPhoto
        FROM observation o JOIN entry e ON e.id=o.entry_id LEFT JOIN photo p ON p.entry_id=e.id
        WHERE o.subject_key=? ORDER BY e.day DESC,o.clock DESC,e.id DESC LIMIT 13 OFFSET ?`).all(key,page*12);
    return {subjects,patterns,rows:rows.slice(0,12),more:rows.length>12};
}
module.exports = {openLedger, save, summary, history, observations, InputError, RetryConflict};
