'use strict';

const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const path = require('node:path');
const os = require('node:os');
const {address} = require('./fire-tv.cjs');

const durations = [15, 30, 60];
const remotePath = '/data/local/tmp/georg-fire-tv-remote-lock';

function createRemoteLock(publish, launch = spawn) {
    let child, watchdog, closed = false;
    let state = {phase:'free'};

    function update(phase, detail = '') {
        state = {phase, until:state.until, detail};
        if (!closed) publish();
    }

    function start(ip, minutes) {
        if (closed) throw Error('TV-Steuerung wird neu gestartet.');
        if (child || state.phase === 'uncertain') throw Error('Es läuft bereits eine Fernbedienungssperre.');
        if (!durations.includes(minutes)) throw Error('Bitte 15, 30 oder 60 Minuten wählen.');
        const serial = address(ip) + ':5555';
        child = launch(path.join(os.homedir(), '.local/bin/adb'),
            ['-s', serial, 'shell', '-T', remotePath, String(minutes * 60)],
            {stdio:['pipe','pipe','pipe']});
        let released = false, fault = '', confirmed = false;
        state = {phase:'starting', until:Date.now() + minutes * 60000};
        update('starting');
        watchdog = setTimeout(() => child?.kill(), 8000);
        const lines = createInterface({input:child.stdout});
        child.stderr.setEncoding('utf8').on('data', chunk => { fault = (fault + chunk).slice(-600); });
        child.stdin.on('error', () => {}); // The process may exit just as a release is sent.
        child.on('error', err => { fault = err.message; });
        lines.on('line', line => {
            if (line === 'RELEASED') { released = true; return; }
            if (line !== 'LOCKED' && line !== 'WAITING') return;
            if (!confirmed) {
                clearTimeout(watchdog);
                state.until = Date.now() + minutes * 60000;
                watchdog = setTimeout(() => child?.kill(), state.phase === 'releasing' ? 4000 : minutes * 60000 + 5000);
                confirmed = true;
            }
            if (state.phase !== 'releasing') update(line === 'LOCKED' ? 'locked' : 'waiting');
        });
        child.once('close', code => {
            child = undefined;
            clearTimeout(watchdog);
            lines.close();
            if (closed) return;
            if (released && code === 0) { update('free'); return; }
            const detail = /EVIOCGRAB/.test(fault)
                ? 'Der Cube konnte die Fernbedienung nicht exklusiv sperren.'
                : 'Die Verbindung zur Sperre wurde unterbrochen.';
            // Without a final device reply the Cube's own timer bounds the remaining lock.
            if (code !== 1 || !fault.includes('EVIOCGRAB')) {
                const remaining = Math.max(0, state.until + (confirmed ? 0 : 8000) - Date.now());
                if (remaining > 0) {
                    state.until = Date.now() + remaining;
                    update('uncertain', detail);
                    watchdog = setTimeout(() => update('free'), remaining);
                    return;
                }
            }
            update('free', detail);
        });
    }

    function release() {
        if (!child || state.phase === 'releasing') return;
        update('releasing');
        child.stdin.end('release\n');
        clearTimeout(watchdog);
        watchdog = setTimeout(() => child?.kill(), 4000);
    }

    function close() {
        closed = true;
        if (child) release();
        else clearTimeout(watchdog);
    }
    return {start, release, close, get state() {return state;}};
}

module.exports = {createRemoteLock, durations, remotePath};
