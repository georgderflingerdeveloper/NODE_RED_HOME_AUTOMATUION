'use strict';
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const path = require('node:path');
const os = require('node:os');
const run = promisify(execFile);
const slots = ['zib','zwei','drei','vier'];
const defaults = {address:'192.168.1.240', favorites:slots.map((id,i)=>({
    id, name:i ? 'TV Favorit '+id : 'ZIB', type:i ? 'leer' : 'zib', value:''
}))};
function address(value) {
    const octet=String(value).split('.')[3];
    if (!/^192\.168\.[01]\.\d{1,3}$/.test(value) || Number(octet)<2 || Number(octet)>254 || String(Number(octet))!==octet)
        throw Error('Bitte die lokale IPv4-Adresse des Cube eingeben.');
    return value;
}
function favorite(item) {
    const name=String(item.name||'').trim(), type=item.type, value=String(item.value||'').trim();
    if (!slots.includes(item.id) || !name || name.length>32 || !['zib','link','app','leer'].includes(type))
        throw Error('Favorit oder Name ungültig.');
    if (type==='link' && (!/^https:\/\//i.test(value) || value.length>1024 || new URL(value).username || new URL(value).password))
        throw Error('Bitte einen HTTPS-Programmlink eingeben.');
    if (type==='app' && !/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(value))
        throw Error('Bitte ein installiertes App-Paket wählen.');
    return {id:item.id,name,type,value:['app','link'].includes(type)?value:''};
}
async function latestZib(request=fetch) {
    const page=await request('https://tv.orf.at/zeitimbild/index.html',{signal:AbortSignal.timeout(6000)});
    if (!page.ok) throw Error('ORF-Sendungsseite nicht erreichbar.');
    const last=(await page.text()).split('id="title-last-broadcast"')[1];
    const guid=last?.match(/data-ppid="([0-9a-f-]{36})"/i)?.[1];
    if (!guid) throw Error('ORF weist derzeit keine letzte ZIB-Ausgabe aus.');
    const response=await request('https://api-tvthek.orf.at/api/v4.2/public/content-by-dds-programplanguid/'+guid,{signal:AbortSignal.timeout(6000)});
    if (!response.ok) throw Error('ORF-Sendungsdaten nicht erreichbar.');
    const episode=(await response.json()).episode;
    if (!/^\d+$/.test(episode?.id) || !/ZIB\s*1|Zeit im Bild/i.test(episode.title)) throw Error('Keine passende ZIB-Ausgabe gefunden.');
    return 'https://on.orf.at/video/'+episode.id+'/zib-1';
}
function remoteArg(value) {return "'"+String(value).replaceAll("'","'\\''")+"'";}
function cube(ip, execute=run) {
    const serial=address(ip)+':5555';
    const adb=async args=>(await execute(path.join(os.homedir(),'.local/bin/adb'),args,{timeout:7000,maxBuffer:256*1024})).stdout.trim();
    const shell=(...args)=>adb(['-s',serial,'shell',args.map(remoteArg).join(' ')]);
    async function verify() {
        try {
            const result=await adb(['connect',serial]);
            if (/failed|cannot|unable|refused/i.test(result)) throw Error(result);
            const model=await shell('getprop','ro.product.model');
            if (model!=='AFTGAZL') throw Error('Modell stimmt nicht mit Georgs Cube überein.');
        } catch(e) {
            if(e.message.startsWith('Modell stimmt')) throw e;
            const detail=[e.message,e.stdout,e.stderr].join(' ');
            if (/unauthorized|authentication|authenticate/i.test(detail))
                throw Error('Cube gefunden. Die ADB-Freigabe auf dem Fernseher bestätigen.');
            if (/refused/i.test(detail))
                throw Error('An '+ip+' wurde ADB abgewiesen. Adresse und ADB-Debugging am Cube prüfen.');
            throw Error('Keine ADB-Verbindung zu '+ip+'. Cube-Stromversorgung und Netzwerk prüfen.');
        }
    }
    async function power(on) {
        await shell('input','keyevent',on?'KEYCODE_WAKEUP':'KEYCODE_SLEEP');
        if (on && /onetouchplay/i.test(await shell('cmd','hdmi_control','help').catch(()=>''))) {
            const reply=await shell('cmd','hdmi_control','onetouchplay').catch(()=>'');
            if (/success/i.test(reply)) return 'Cube geweckt. HDMI-CEC hat die Aktivierung bestätigt.';
        }
        return on?'Cube geweckt. TV-Einschaltung hängt von der HDMI-Gerätesteuerung ab.':
            'Ruhezustand am Cube angefordert. TV-Standby hängt von der HDMI-Gerätesteuerung ab.';
    }
    async function play(item) {
        let target;
        if (item.type==='zib') target=await latestZib();
        else if (item.type==='link') target=item.value;
        else if (item.type!=='app') throw Error('Diesem Favoriten zuerst ein Programm zuordnen.');
        await power(true);
        const result=target
            ? await shell('am','start','-W','-a','android.intent.action.VIEW','-d',target)
            : await shell('monkey','-p',item.value,'-c','android.intent.category.LAUNCHER','1');
        if (/error|exception|unable to resolve|no activities|aborted|resolveractivity/i.test(result) ||
            !(target ? /Status:\s*ok/i : /Events injected:\s*1/i).test(result))
            throw Error('Der Cube hat den Programmstart nicht bestätigt. App oder Programmlink prüfen.');
        return item.name+' am Cube geöffnet. Die Wiedergabe hängt von der Ziel-App ab.';
    }
    async function apps() {
        const packages=await shell('pm','list','packages','-3');
        return packages.split(/\r?\n/).map(p=>p.replace(/^package:/,'')).filter(Boolean).sort();
    }
    async function installRemoteLock(remotePath) {
        await adb(['-s',serial,'push','--sync',path.join(__dirname,'fire-tv-remote-lock-arm'),remotePath]);
        await shell('chmod','700',remotePath);
    }
    return {verify,power,play,apps,installRemoteLock};
}
module.exports={cube,latestZib,address,favorite,defaults,slots};
