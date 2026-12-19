const key = 'georgshome.dashboard.';
const labels = {
    popup:'Ton bei Pop-ups',
    light:'Vorwarnton beim Lichttimer',
    stall:'Warnton bei Wasser und Futter im Stall',
    scheduler:'Ton bei Scheduler-Start und -Stopp',
    program:'Erwartetes Geräteende als Pop-up melden'
};
const events = {stall:'Stallwarnung',light:'Lichtvorwarnung',popup:'Pop-up', start:'Scheduler-Start', stop:'Scheduler-Stopp', end:'Geräteende'};
const sounds = {
    bright:'Heller Zweiklang', rising:'Aufsteigend', falling:'Absteigend',
    triad:'Dreiklang', bell:'Sanfter Gong', wood:'Holzklang', evening:'Sanfter Abendklang'
};
const soundUrl = sound => '/home-automation/dashboard-tones/'+sound+'.wav';
const defaults = {stall:'triad',gong:'bell', light:'evening', popup:'bright', start:'rising', stop:'falling', end:'triad'};
function savedSound(kind) {
    try {
        const value=localStorage.getItem(key+'tone.'+kind);
        if (Object.hasOwn(sounds,value)) return value;
    } catch { /* Ohne Browserspeicher gilt die Standardauswahl. */ }
    return defaults[kind];
}
const selected = Object.fromEntries(Object.keys(defaults).map(kind=>[kind,savedSound(kind)]));
function load(name) {
    const defaultOn = ['stall','gong','light'].includes(name);
    try {
        const value=localStorage.getItem(key+name);
        return defaultOn ? value!=='false' : value==='true';
    } catch { return defaultOn; }
}
const enabled = Object.fromEntries([...Object.keys(labels),'gong'].map(name=>[name,load(name)]));
const player = new Audio();
player.preload='none';
let subscribed=false, primed=false, priming=false;
function play(sound) {
    const src=new URL(soundUrl(sound),location.href).href;
    if (player.src!==src) player.src=src;
    else player.currentTime=0;
    // play() must run inside the tap handler while the browser grants activation.
    return player.play().then(()=>{primed=true;});
}
function prime() {
    if (primed || priming || !player.paused || (!enabled.popup && !enabled.scheduler && !enabled.gong && !enabled.stall && !enabled.light)) return;
    // Reuse this same element for later notifications after the first gesture.
    player.src='data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==';
    priming=true;
    player.play().then(()=>{primed=true;}).catch(()=>{}).finally(()=>{priming=false;});
}
export function chime(kind) {
    const option = kind==='start'||kind==='stop' ? 'scheduler' : kind==='light' ? 'light' : 'popup';
    if (document.hidden || !enabled[option]) return;
    play(selected[kind]).catch(()=>{ /* A later user gesture can unlock playback. */ });
}
function testResult(message) {
    document.querySelectorAll('[data-gh-sound-result]').forEach(label=>{label.textContent=message;});
}
async function toastSound(event) {
    if (event.message==='' || event.message==null || document.hidden) return;
    if (event.id==='gong_toast') {
        let result='Gong empfangen. Der Gongton ist auf diesem Gerät ausgeschaltet.';
        if (enabled.gong) {
            try {
                await play(selected.gong);
                result='Gong empfangen. Wiedergabe gestartet · '+sounds[selected.gong]+'.';
            } catch (error) {
                result=error.name==='NotAllowedError'
                    ? 'Gong empfangen. Für die Tonfreigabe einmal ins Dashboard tippen.'
                    : 'Gong empfangen. Die Tondatei konnte nicht abgespielt werden.';
            }
        }
        document.querySelectorAll('[data-gh-gong-result]').forEach(label=>{label.textContent=result;});
        return;
    }
    if (event.id!=='trouble_test_toast') {chime('popup'); return;}
    if (!enabled.popup) {
        testResult('Testmeldung empfangen. „Ton bei Pop-ups“ ist auf diesem Gerät aus.');
        return;
    }
    try {
        await play(selected.popup);
        testResult('Testmeldung empfangen. Der Browser hat die Wiedergabe gestartet.');
    } catch (error) {
        testResult(error.name==='NotAllowedError'
            ? 'Testmeldung empfangen. Der Browser blockiert den Ton. „Ton bei Pop-ups“ aus- und wieder einschalten.'
            : 'Testmeldung empfangen. Die Tondatei konnte nicht abgespielt werden.');
    }
}
function subscribe() {
    if (subscribed) return;
    const events=window.angular?.element(document.body).injector()?.get('UiEvents');
    if (!events?.on) return;
    events.on('show-toast',toastSound);
    events.on('georgshome-notice',event=>{
        if (event.type==='house-off-warning') chime('light');
        if (event.type==='scheduler-start') chime('start');
        if (event.type==='scheduler-stop') chime('stop');
        if (event.type==='program-end' && enabled.program && !document.hidden)
            window.dispatchEvent(new CustomEvent('gh-program-end',{detail:event}));
    });
    subscribed=true;
}
function update(name,value) {
    enabled[name]=value;
    document.querySelectorAll('[data-gh-notice="'+name+'"]').forEach(box=>{box.checked=value;});
    if (name==='program' && !value) window.dispatchEvent(new Event('gh-program-muted'));
}
function setPreview(row,sound) {
    const href=soundUrl(sound);
    row.querySelector('a').href=href;
    const audio=row.querySelector('audio');
    if (audio.getAttribute('src')!==href) {
        audio.pause();
        audio.src=href;
    }
}
function soundPicker() {
    const row=document.createElement('div');
    row.className='gh-sound-picker';
    function select(caption) {
        const label=document.createElement('label'), control=document.createElement('select');
        label.append(caption,control);
        row.append(label);
        return control;
    }
    const event=select('Meldung'), tone=select('Klang');
    for (const [id,caption] of Object.entries(events)) event.add(new Option(caption,id));
    for (const [id,caption] of Object.entries(sounds)) tone.add(new Option(caption,id));
    const direct=document.createElement('a');
    direct.textContent='Tondatei öffnen';
    direct.target='_blank';
    direct.rel='noopener';
    const preview=document.createElement('audio');
    preview.controls=true;
    preview.preload='metadata';
    preview.setAttribute('playsinline','');
    preview.setAttribute('aria-label','Tonprobe abspielen oder pausieren');
    const repeatLabel=document.createElement('label'), repeat=document.createElement('input');
    repeatLabel.className='gh-sound-repeat';
    repeat.type='checkbox';
    repeatLabel.append(repeat,'Testton wiederholen');
    repeat.addEventListener('change',()=>{preview.loop=repeat.checked;});
    function refresh() {
        tone.dataset.ghTone=event.value;
        tone.value=selected[event.value];
        setPreview(row,tone.value);
    }
    event.addEventListener('change',refresh);
    tone.addEventListener('change',()=>{
        const kind=event.value;
        applySound(kind,tone.value);
        try {localStorage.setItem(key+'tone.'+kind,tone.value);} catch {}
    });
    const test=document.createElement('button'), feedback=document.createElement('small');
    feedback.setAttribute('role','status');
    test.type='button';
    test.textContent='Ton testen';
    test.addEventListener('click',async ()=>{
        feedback.textContent='Ton wird geladen …';
        try {
            preview.currentTime=0;
            await preview.play();
        } catch (error) {
            if (error.name==='AbortError') return;
            feedback.textContent=error.name==='NotAllowedError'
                ? 'Der Browser blockiert den Ton. Prüfe die Tonfreigabe der Website.'
                : 'Ton konnte nicht abgespielt werden. Öffne die Tondatei zum Gegenprüfen.';
        }
    });
    preview.addEventListener('playing',()=>{feedback.textContent='Wiedergabe gestartet · '+sounds[tone.value]+'.';});
    preview.addEventListener('ended',()=>{feedback.textContent='Tonprobe beendet.';});
    preview.addEventListener('pause',()=>{if (!preview.ended) feedback.textContent='Tonprobe pausiert.';});
    row.append(test,direct,preview,repeatLabel,feedback);
    refresh();
    return row;
}
function applySound(kind,value) {
    selected[kind]=value;
    document.querySelectorAll('[data-gh-tone="'+kind+'"]').forEach(control=>{
        control.value=value;
        const picker=control.closest('.gh-sound-picker');
        if (picker) setPreview(picker,value);
    });
}
const popupEndpoint = '/home-automation/troubleshoot/popups';
let popupEnabled = false;
function showPreference(value) {
    popupEnabled = value;
    document.querySelectorAll('[data-gh-warnings]').forEach(box=>{
        box.disabled = false;
        box.checked = value;
    });
    document.querySelectorAll('[data-fault-popups]').forEach(box=>{box.disabled=!value;});
    if (!value) showStallAlerts([]);
    window.dispatchEvent(new CustomEvent('gh-warning-preference',{detail:value}));
}
async function loadPreference() {
    try {
        const response = await fetch(popupEndpoint,{cache:'no-store'});
        if (response.ok) showPreference((await response.json()).enabled===true);
    } catch { /* Den letzten bekannten Wert beibehalten. */ }
}
function warningSettings() {
    const row = document.createElement('label');
    const box = document.createElement('input');
    const status = document.createElement('small');
    box.type = 'checkbox';
    box.dataset.ghWarnings = '';
    box.disabled = true;
    box.addEventListener('change',async()=>{
        box.disabled = true;
        try {
            const response = await fetch(popupEndpoint,{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({enabled:box.checked})});
            if (!response.ok) throw Error();
            showPreference((await response.json()).enabled===true);
            status.textContent = 'Gespeichert.';
            if (popupEnabled) checkStall();
        } catch {
            box.checked = popupEnabled;
            box.disabled = false;
            status.textContent = 'Speichern fehlgeschlagen.';
        }
    });
    row.append(box,document.createTextNode(' Warn-Pop-ups auf allen Geräten (Räume und Stall)'),status);
    loadPreference();
    return row;
}
export function soundOptions() {
    subscribe();
    const panel=document.createElement('fieldset');
    const title=document.createElement('legend');
    title.textContent='Meldungen';
    panel.append(title,warningSettings(),document.createTextNode('Auf diesem Gerät'));
    for (const [name,caption] of Object.entries(labels)) {
        const label=document.createElement('label'), box=document.createElement('input');
        box.type='checkbox';
        box.checked=enabled[name];
        box.dataset.ghNotice=name;
        box.addEventListener('change',()=>{
            update(name,box.checked);
            try {localStorage.setItem(key+name,String(box.checked));} catch {}
            if(name==='stall' && box.checked)stallChime();
            else if(name==='light' && box.checked)chime('light');
            else if (box.checked && name!=='program') chime(name==='scheduler'?'start':'popup');
        });
        label.append(box,document.createTextNode(caption));
        panel.append(label);
    }
    const hint=document.createElement('small');
    hint.textContent='Für Ton nach dem Öffnen einmal ins Dashboard tippen. Beim Einschalten hörst du eine Tonprobe.';
    panel.append(soundPicker(),hint);
    return panel;
}
window.addEventListener('storage',event=>{
    for (const kind of Object.keys(defaults)) if (event.key===key+'tone.'+kind || event.key===null) applySound(kind,savedSound(kind));
    for (const name of Object.keys(enabled)) if (event.key===key+name || event.key===null) update(name,load(name));
});
for (const event of ['pointerup','keydown','click']) document.addEventListener(event,()=>{subscribe(); prime();},{capture:true,passive:true});
window.addEventListener('load',subscribe);
subscribe();

function stopPreviews() {
    document.querySelectorAll('.gh-sound-picker audio').forEach(preview=>preview.pause());
}
window.addEventListener('hashchange',stopPreviews);
document.addEventListener('visibilitychange',()=>{if (document.hidden) stopPreviews();});


class GongOptions extends HTMLElement {
    connectedCallback() {
        if (this.childElementCount) return;
        this.style.cssText='display:grid;gap:8px';
        const label=document.createElement('label'), box=document.createElement('input');
        box.type='checkbox';
        box.dataset.ghNotice='gong';
        box.checked=enabled.gong;
        box.onchange=()=>{
            update('gong',box.checked);
            try {localStorage.setItem(key+'gong',String(box.checked));} catch {}
            if (box.checked) prime();
        };
        label.append(box,' Gongton auf diesem Gerät');
        const choice=document.createElement('label'), tone=document.createElement('select');
        tone.dataset.ghTone='gong';
        for (const [id,caption] of Object.entries(sounds)) tone.add(new Option(caption,id));
        tone.value=selected.gong;
        tone.onchange=()=>{
            applySound('gong',tone.value);
            try {localStorage.setItem(key+'tone.gong',tone.value);} catch {}
        };
        choice.append('Gongklang ',tone);
        this.append(label,choice);
    }
}
customElements.define('gh-gong-options',GongOptions);

// The stall watchdog is independent of the currently selected dashboard tab.
let stallBanner,stallTimer,readingStall=false,pendingChime=false;
const announced=new Map();
const stallResult=text=>document.querySelectorAll('[data-sheep-tone]').forEach(el=>{el.textContent=text;});
async function stallChime(){
    if(!enabled.stall){
        stallResult('Stallton ist auf diesem Gerät ausgeschaltet. Einstellungen unter TroubleShoot.');
        return;
    }
    try{
        await play(selected.stall);
        pendingChime=false;
        stallResult('Warnton gestartet. Ton nur bei geöffnetem Dashboard und erlaubter Wiedergabe.');
    }catch{
        pendingChime=true;
        stallResult('Ton blockiert. Zum Freigeben „Warnton testen“ antippen.');
    }
}
function showStallAlerts(alerts){
    for(const id of announced.keys())if(!alerts.some(item=>item.key===id))announced.delete(id);
    const now=Date.now();
    const due=alerts.filter(item=>now-(announced.get(item.key) || 0)>=(item.key==='feed-empty'?120:20)*60000);
    if(!alerts.length || due.length){
        stallBanner?.remove();
        pendingChime=false;
    }
    if(!due.length)return;
    for(const item of due)announced.set(item.key,now);
    stallBanner=document.createElement('aside');
    stallBanner.setAttribute('role','alert');
    stallBanner.style.cssText='position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:10000;width:min(92vw,480px);box-sizing:border-box;padding:12px 14px;background:#fff2df;color:#682418;border:1px solid #af4326;border-radius:8px;box-shadow:0 3px 15px #0003;font:15px/1.35 sans-serif';
    const close=document.createElement('button');
    close.textContent='Gelesen';
    close.style.cssText='margin-top:8px;padding:7px;cursor:pointer';
    close.onclick=()=>{stallBanner.remove();pendingChime=false;};
    stallBanner.append('Stall · '+alerts.map(item=>item.text).join(' '),document.createElement('br'),close);
    document.body.append(stallBanner);
    stallChime();
}
async function checkStall(){
    if(document.hidden || readingStall)return;
    readingStall=true;
    try{
        const response=await fetch('/home-automation/schafzucht/stall/meldungen',{cache:'no-store',signal:AbortSignal.timeout(10000)});
        if(response.status===404)return;
        if(!response.ok)throw Error();
        const alerts=await response.json();
        const pref=response.headers.get('X-GH-Popups');
        if (pref!==null && (pref==='true')!==popupEnabled) showPreference(pref==='true');
        if(!document.hidden)showStallAlerts(alerts);
    }catch{
        if(popupEnabled && !document.hidden)showStallAlerts([{key:'offline',text:'Füllstandsmeldungen nicht erreichbar. Wasser vor Ort prüfen.'}]);
    }finally{readingStall=false;}
}
function followStall(){
    clearInterval(stallTimer);
    if(document.hidden)return;
    checkStall();
    stallTimer=setInterval(checkStall,60000);
}
document.addEventListener('visibilitychange',followStall);
document.addEventListener('click',()=>{if(pendingChime && !document.hidden)stallChime();},true);
window.addEventListener('gh-sheep-test',stallChime);
window.addEventListener('gh-sheep-refresh',checkStall);
followStall();
