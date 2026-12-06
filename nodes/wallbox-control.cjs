'use strict';

const limitW = 10000;
const targetW = 9000;
// Assume three phases even when the car currently draws from only one.
const wattsPerAmp = 3 * 253;
const minimumA = 6;
const fresh = (at, now, maxAge) => Number.isFinite(at) && now >= at && now - at <= maxAge;

function importWatts(payload) {
    const words = Array.isArray(payload) ? payload : payload?.data;
    if (!Array.isArray(words) || words.length !== 5 ||
        !words.every(n => Number.isInteger(n) && n >= 0 && n <= 65535)) return null;
    const signed = n => n >= 32768 ? n - 65536 : n;
    const scale = signed(words[4]);
    if (words[0] === 32768 || Math.abs(scale) > 5) return null;
    return Math.max(0, -signed(words[0]) * 10 ** scale);
}

class LoadControl {
    constructor(saved) {
        this.stopped = saved.stopped;
        this.cap = saved.cap;
        this.revision = saved.revision;
        this.target = 0;
        this.reason = 'Warte auf Messwerte';
        this.samples = [];
        this.watts = null;
    }
    meter(watts, now) {
        if (!fresh(this.meterAt, now, 6000) || watts === null) this.samples = [];
        this.watts = watts;
        this.meterAt = now;
        // Keep a full ten seconds of uninterrupted headroom for every new release.
        while (this.samples.length > 1 && this.samples[1].at <= now - 10000) this.samples.shift();
        if (watts !== null) this.samples.push({at:now, watts});
    }
    available(now) {
        if (!this.healthy(now) || !this.samples.length || now - this.samples[0].at < 10000) return 0;
        const peak = Math.max(...this.samples.map(s => s.watts));
        const amps = Math.min(16, Math.floor(this.box.limit_a), Math.floor((targetW - peak) / wattsPerAmp));
        return amps >= minimumA ? amps : 0;
    }
    healthy(now) {
        return fresh(this.meterAt,now,6000) && this.watts !== null && fresh(this.boxAt,now,30000) &&
            this.box && this.box.state >= 3 && this.box.state <= 6 && this.box.error_code === 0;
    }
    decide(now) {
        const set = (amps, reason) => {this.target = amps; this.reason = reason;};
        if (this.stopped) return set(0,'Manuell gestoppt');
        if (!fresh(this.boxAt,now,30000) || !this.box) return set(0,'Wallbox-Rückmeldung fehlt');
        if ([1,2].includes(this.box.state)) return set(0,'Bereit · Fahrzeug abgesteckt');
        if (!fresh(this.meterAt,now,6000) || this.watts === null) return set(0,'Smartmeter-Messwert fehlt');
        if (!this.healthy(now)) return set(0,'Wallbox meldet Initialisierung oder Störung');
        if (this.watts >= 9500) {
            this.cap = 0;
            return set(0,'Schutzpause · Netzbezug ab 9,5 kW');
        }
        if (this.cap === 0) return set(0,'Schutzpause · Freigabe erforderlich');
        let amps = Math.min(this.target, this.cap ?? 16, Math.floor(this.box.limit_a));
        if (amps && this.watts > targetW) {
            // Reduce on each new sample while import remains high, including single-phase cars.
            if (this.lastReduction !== this.meterAt) {
                this.lastReduction = this.meterAt;
                amps -= Math.ceil((this.watts - targetW) / 230);
                this.cap = amps >= minimumA ? amps : 0;
            }
        } else if (!amps || this.box.state !== 6) {
            const available = this.available(now);
            amps = Math.min(amps || 16, available, this.cap ?? 16);
        }
        if (amps < minimumA) return set(0,this.cap === 0 ? 'Schutzpause · Freigabe erforderlich' : 'Warte auf ausreichende Netzreserve');
        set(amps,this.cap === null ? 'Automatische Ladefreigabe' : 'Ladestrom zurückgeregelt');
    }
    action(action, revision, now) {
        if (revision !== this.revision) throw Error('Zustand geändert. Bitte erneut prüfen.');
        if (action === 'stop') {
            this.stopped = true;
        } else {
            if (action === 'start' && !this.stopped) throw Error('Kein manueller Stopp aktiv.');
            if (action === 'overrule' && (this.stopped || this.cap === null)) throw Error('Keine aufhebbare Schutzbegrenzung.');
            if (!['start','overrule'].includes(action)) throw Error('Unbekannter Befehl.');
            // An unplugged start only arms the next connection. The on-wire setpoint stays zero.
            const arm = action === 'start' && fresh(this.boxAt,now,30000) &&
                [1,2].includes(this.box?.state) && this.box.error_code === 0 &&
                fresh(this.meterAt,now,6000) && this.watts !== null && this.watts < targetW;
            const amps = this.available(now);
            if (!amps && !arm) throw Error('Freigabe abgelehnt. Fahrzeug, Messwerte oder Netzreserve fehlen.');
            this.cap = null;
            this.stopped = false;
            this.target = amps;
        }
        this.decide(now);
    }
}
module.exports = {LoadControl, importWatts, limitW, targetW};
