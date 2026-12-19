import {chime,soundOptions} from './dashboard-sounds.mjs';
const base = '/home-automation/troubleshoot';
const pref = 'georgshome.troubleshoot.popups';
const seenKey = 'georgshome.troubleshoot.seen';
function readStorage(storage, key, fallback) {
    try { return JSON.parse(window[storage].getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(storage, key, value) {
    try { window[storage].setItem(key, JSON.stringify(value)); } catch { /* Sitzung bleibt bedienbar. */ }
}
function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}
function action(label, handler) {
    const button = element('button', label);
    button.type = 'button';
    button.addEventListener('click', handler);
    return button;
}
export function parseHistory(markdown) {
    const cases = [];
    let section = '', current, field;
    for (const line of markdown.split(/\r?\n/)) {
        if (line.startsWith('## ')) { section = line.slice(3); current = null; continue; }
        if (line.startsWith('### ')) {
            current = {title:line.slice(4), section, fields:[]};
            cases.push(current);
            field = null;
        } else if (current) {
            const id = /^<!-- fall: ([a-z0-9-]+) -->$/.exec(line);
            const label = /^\*\*([^*]+)\*\*\s*(.*)/.exec(line);
            if (id) current.id = id[1];
            else if (label) { field = {label:label[1], text:label[2]}; current.fields.push(field); }
            else if (line.trim() && field) field.text += ' ' + line.trim();
        }
    }
    return cases;
}
async function history() {
    const response = await fetch(base+'/history', {cache:'no-store',signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw Error();
    const cases = parseHistory(await response.text());
    if (!cases.length) throw Error();
    return cases;
}
function content(item) {
    const fields = element('dl');
    const tip = item.fields.find(field => field.label === 'Prüftipp');
    for (const field of [tip, ...item.fields.filter(field => field !== tip)]) {
        if (!field) continue;
        const label = element('dt',field.label);
        const description = element('dd',field.text);
        if (field === tip) description.className = 'gh-trouble-tip';
        fields.append(label,description);
    }
    return fields;
}
let enabled = readStorage('localStorage',pref,true);
window.addEventListener('gh-warning-preference',({detail})=>{
    if (!detail) {
        activation = '';
        for (const [key,item] of pending) if (!item.program) pending.delete(key);
        drawNotice();
    } else restartPoll();
});
let seen = readStorage('sessionStorage',seenKey,{});
if (!seen || typeof seen !== 'object' || Array.isArray(seen)) seen = {};
const pending = new Map();
window.addEventListener('gh-program-end',({detail})=>{
    const key='program:'+detail.run;
    const clock=new Date(detail.due).toLocaleTimeString('de-AT',{hour:'2-digit',minute:'2-digit'});
    const name=detail.name+(detail.program?' · '+detail.program:'');
    const check=/geschirrsp[üu]ler/i.test(detail.name) ? ' Bitte die Restzeitanzeige am Geschirrspüler prüfen.' : ' Bitte am Gerät prüfen.';
    pending.set(key,{key,program:true,name,issue:'Voraussichtliches Programmende um '+clock+' Uhr ('+detail.source+').'+check});
    drawNotice();
});
window.addEventListener('gh-program-muted',()=>{
    for(const [key,item] of pending) if(item.program)pending.delete(key);
    drawNotice();
});
let notice, advice, pollTimer, request;
let activation = '';
function removeNotice() {
    if (!notice) return;
    notice.close();
    notice.remove();
    notice = null;
}
function dismiss(key) {
    if (key) pending.delete(key);
    activation = '';
    removeNotice();
    drawNotice();
}
async function showAdvice(signal) {
    pending.delete(signal.key);
    activation = '';
    removeNotice();
    const dialog = element('dialog', '', 'gh-trouble-dialog');
    advice = dialog;
    const title = element('h2',signal.name);
    const body = element('div','Hinweise werden geladen …','gh-trouble-article');
    const close = action('Schließen', () => dialog.close());
    dialog.setAttribute('aria-label','TroubleShoot · '+signal.name);
    dialog.append(title,element('p',signal.issue),body,close);
    document.body.append(dialog);
    dialog.addEventListener('close',()=>{
        dialog.remove();
        advice = null;
        drawNotice();
    },{once:true});
    dialog.showModal();
    try {
        const article = (await history()).find(item=>item.id === signal.article);
        if (!article) throw Error();
        body.replaceChildren(element('h3',article.title),content(article));
    } catch { body.textContent = 'Der zugehörige Fall ist derzeit nicht lesbar. Öffne die Störungshistorie in TroubleShoot.'; }
}
function drawNotice() {
    const signal = pending.values().next().value;
    if (advice || (!signal && !activation)) {
        removeNotice();
        return;
    }
    if (!notice) {
        notice = element('dialog','','gh-trouble-notice');
        notice.setAttribute('aria-labelledby','gh-trouble-title');
        notice.setAttribute('aria-describedby','gh-trouble-message');
        notice.addEventListener('cancel',event=>{
            event.preventDefault();
            dismiss(pending.keys().next().value);
        });
        document.body.append(notice);
    }
    const title = element('h2',signal ? signal.name : 'Störungs-Pop-ups eingeschaltet');
    title.id = 'gh-trouble-title';
    const message = element('p',signal ? signal.issue : activation);
    message.id = 'gh-trouble-message';
    message.setAttribute('role','status');
    const actions = element('div','','gh-trouble-actions');
    if (signal && !signal.program) actions.append(action('Hinweise öffnen',()=>showAdvice(signal)));
    actions.append(action('Schließen',()=>dismiss(signal?.key)));
    if(!signal?.program)actions.append(action('Pop-ups aus',()=>setEnabled(false)));
    notice.replaceChildren(title,message);
    if (pending.size>1) notice.append(element('small','Weitere Meldungen: '+(pending.size-1)));
    notice.append(actions);
    if (!notice.open) notice.showModal();
    const fingerprint=signal ? JSON.stringify([signal.key,signal.issue]) : 'activation';
    if(notice.dataset.announcement!==fingerprint)chime(signal?.program?'end':'popup');
    notice.dataset.announcement=fingerprint;
}
function processSignals(signals) {
    let changed = false;
    for (const signal of signals) {
        const fingerprint = JSON.stringify([signal.article,signal.issue]);
        if (typeof signal.issue === 'string' && signal.issue && seen[signal.key] !== fingerprint) {
            pending.set(signal.key,signal);
            seen[signal.key] = fingerprint;
            changed = true;
        } else if (signal.issue === false) {
            if (seen[signal.key]) changed = true;
            delete seen[signal.key];
            pending.delete(signal.key);
        } else if (signal.issue === null && pending.delete(signal.key)) changed = true;
    }
    if (activation) {
        const result = pending.size ? '' : 'Aktuell liegt keine bestätigte Störungsmeldung vor.';
        if (result !== activation) {
            activation = result;
            changed = true;
        }
    }
    if (changed) { save('sessionStorage',seenKey,seen); drawNotice(); }
}
async function poll() {
    if (!enabled || document.hidden || request) return;
    const active = new AbortController();
    request = active;
    const timeout = setTimeout(()=>active.abort(),20000);
    try {
        const response = await fetch(base+'/signals',{cache:'no-store',signal:active.signal});
        if (!response.ok) throw Error();
        const signals = await response.json();
        if (enabled && request === active) processSignals(signals);
    } catch {
        if (enabled && request === active && activation) {
            activation = 'Der Status ist gerade nicht abrufbar. Die Prüfung wird automatisch wiederholt.';
            drawNotice();
        }
    }
    finally {
        clearTimeout(timeout);
        if (request === active) {
            request = null;
            if (enabled && !document.hidden) pollTimer = setTimeout(poll,30000);
        }
    }
}
function restartPoll() {
    clearTimeout(pollTimer);
    request?.abort();
    request = null;
    if (enabled && !document.hidden) poll();
}
function setEnabled(value, announce = false) {
    enabled = value;
    activation = value && announce ? 'Aktuelle Störungsmeldungen werden geprüft …' : '';
    if (!value && advice?.open) advice.close();
    save('localStorage',pref,value);
    if (!value) {
        for(const [key,item] of pending) if(!item.program)pending.delete(key);
        seen = {};
        save('sessionStorage',seenKey,seen);
    }
    document.querySelectorAll('gh-troubleshoot [data-fault-popups]').forEach(box=>{box.checked=value;});
    drawNotice();
    restartPoll();
}
window.addEventListener('storage',event=>{
    if (event.key===pref) setEnabled(readStorage('localStorage',pref,true));
});
document.addEventListener('visibilitychange',restartPoll);

class TroubleShoot extends HTMLElement {
    disconnectedCallback() {
        this.querySelector('.gh-sound-picker audio')?.pause();
    }
    connectedCallback() {
        const heading = element('h2','Störungshistorie');
        const option = element('label');
        const toggle = element('input');
        toggle.type = 'checkbox';
        toggle.dataset.faultPopups='';
        toggle.checked = enabled;
        toggle.addEventListener('change',()=>setEnabled(toggle.checked,true));
        option.append(toggle,document.createTextNode(' Störungs-Pop-ups auf diesem Gerät'));
        const search = element('input');
        search.type = 'search';
        search.placeholder = 'Gerät oder Symptom';
        search.setAttribute('aria-label','Gerät, Symptom oder Lösung suchen');
        const feedback = element('p','Historie wird geladen …');
        feedback.setAttribute('role','status');
        const list = element('div');
        let cases = [];
        function render() {
            const terms = search.value.trim().toLocaleLowerCase('de').split(/\s+/).filter(Boolean);
            const fragment = document.createDocumentFragment();
            let section, count = 0;
            for (const item of cases) {
                const text = [item.title,item.section,...item.fields.map(field=>field.text)].join(' ').toLocaleLowerCase('de');
                if (!terms.every(term=>text.includes(term))) continue;
                if (section!==item.section) { section=item.section; fragment.append(element('h3',section)); }
                const details = element('details');
                details.append(element('summary',item.title));
                details.addEventListener('toggle',()=>{
                    if (details.open && details.children.length===1) details.append(content(item));
                });
                fragment.append(details);
                count++;
            }
            list.replaceChildren(fragment);
            feedback.textContent = count ? count+' von '+cases.length+' Fällen' : 'Keine passenden Fälle gefunden.';
        }
        let generation = 0;
        async function load() {
            const current = ++generation;
            try {
                const entries = await history();
                if (current!==generation) return;
                cases = entries;
                render();
            } catch {
                if (current!==generation) return;
                feedback.textContent = 'Störungshistorie konnte nicht geladen werden.';
                list.replaceChildren();
                cases = [];
            }
        }
        search.addEventListener('input',render);
        const header = element('header');
        header.append(heading,option);
        const toolbar = element('div','','gh-trouble-tools');
        toolbar.append(search,action('Neu laden',load));
        this.replaceChildren(header,soundOptions(),toolbar,feedback,list);
        load();
    }
}
if (!customElements.get('gh-troubleshoot')) customElements.define('gh-troubleshoot',TroubleShoot);
restartPoll();
