'use strict';
const {createHash,randomBytes,randomInt} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');

const cookieName = 'gh_computer_mobile';
const lifetime = 90 * 24 * 3600;
const pairingWindow = 10 * 60000;
const digest = token => createHash('sha256').update(token).digest('hex');

function mobileLan(address) {
  return /^192\.168\.[01]\.\d{1,3}$/.test(address);
}

function browserId(req) {
  const match = (req.headers.cookie || '').match(/(?:^|;\s*)gh_computer_mobile=([A-Za-z0-9_-]{43})(?:;|$)/);
  return match ? digest(match[1]) : null;
}

class ComputerPairing {
  constructor(file, now=Date.now) {
    this.file=file;
    this.now=now;
    this.pending=new Map();
  }
  database() {
    if (!this.db) {
      this.db=new DatabaseSync(this.file);
      this.db.exec('CREATE TABLE IF NOT EXISTS browsers (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
      this.db.prepare('DELETE FROM browsers WHERE expires<=?').run(this.now());
    }
    return this.db;
  }
  authorized(id) {
    return !!id && !!this.database().prepare('SELECT 1 FROM browsers WHERE id=? AND expires>?').get(id,this.now());
  }
  request(req,address) {
    const now=this.now(), id=browserId(req);
    for (const [code,entry] of this.pending) {
      if (entry.expires<=now) this.pending.delete(code);
      else if (id===entry.id) return {code,expires:entry.expires};
    }
    // Bound pending requests without replacing another browser's request.
    if (this.pending.size>=128 || [...this.pending.values()].some(entry=>entry.address===address && now-entry.created<5000)) {
      throw Object.assign(new Error('Bitte die Kopplung in einigen Sekunden erneut versuchen.'),{status:429});
    }
    const token=randomBytes(32).toString('base64url');
    let code;
    do {code=String(randomInt(10000000,100000000));} while (this.pending.has(code));
    const expires=now+pairingWindow;
    this.pending.set(code,{id:digest(token),address,expires,created:now});
    const secure=req.socket.encrypted ? '; Secure' : '';
    return {code,expires,cookie:cookieName+'='+token+'; Path=/georg-computerverwaltung; HttpOnly; SameSite=Strict; Max-Age='+lifetime+secure};
  }
  approve(code) {
    const entry=this.pending.get(code);
    if (!entry || entry.expires<=this.now()) {
      throw Object.assign(new Error('Gerätenummer unbekannt oder abgelaufen. Am Mobilgerät eine neue Nummer anfordern.'),{status:409});
    }
    this.database().prepare('INSERT OR REPLACE INTO browsers(id,expires) VALUES(?,?)').run(entry.id,this.now()+lifetime*1000);
    this.pending.delete(code);
  }
  close() {this.db?.close();}
}
module.exports={ComputerPairing,browserId,mobileLan};
