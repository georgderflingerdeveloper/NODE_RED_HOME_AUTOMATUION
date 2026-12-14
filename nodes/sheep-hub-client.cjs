'use strict';
// Operate the official, already-authorized Reolink desktop client on its private display.
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const timers=require('node:timers/promises');
const {execFileSync}=require('node:child_process');
const origin='http://127.0.0.1:18670';
const service='georg-stall-hub-client.service';
const pictures=path.join(os.homedir(),'Bilder/reolink');
const downloads=path.join(os.homedir(),'Downloads/reolink');
async function control(section,expression){
    const pages=await (await fetch(origin+'/json/list',{signal:AbortSignal.timeout(2500)})).json();
    const page=pages.find(p=>p.type==='page' && p.url.startsWith('reolink://') && p.url.includes(section));
    if(!page)return null;
    const client=new WebSocket(page.webSocketDebuggerUrl);
    try{
        return await new Promise((resolve,reject)=>{
            const timeout=setTimeout(()=>reject(Error('Zeitlimit der Bedienoberfläche')),3500);
            client.onopen=()=>client.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,returnByValue:true}}));
            client.onerror=()=>{clearTimeout(timeout);reject(Error('Bedienoberfläche unterbrochen'));};
            client.onmessage=({data})=>{
                const reply=JSON.parse(data);
                if(reply.id!==1)return;
                clearTimeout(timeout);
                resolve(reply.result?.result?.value);
            };
        });
    }finally{client.close();}
}
async function waitFor(ms,read){
    const end=Date.now()+ms;
    do{
        try{const value=await read();if(value)return value;}catch{}
        await timers.setTimeout(1200);
    }while(Date.now()<end);
    return null;
}
const main=expression=>control('main.html',expression);
const dialog=expression=>control('playbackDownload',expression);
async function tab(labels){
    return main(`[...document.querySelectorAll('.tab-link')].find(e=>${JSON.stringify(labels)}.includes(e.innerText.trim()))?.click()`);
}
async function selectStall(){
    return main(`(() => {
        const row=document.querySelector('.home-hub-channel-item [title="Stall"]')?.closest('.content');
        if(!row || !row.closest('.device-list-item')?.querySelector('[title="Hub"]'))return false;
        row.click();
        row.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
        return true;
    })()`);
}
const listing=async dir=>(await fs.readdir(dir).catch(()=>[]));
async function capture(){
    const initial=new Set(await listing(pictures));
    await tab(['Live-Ansicht','Live View']);
    await selectStall();
    const ready=await waitFor(18000,()=>main(`!!document.querySelector('.home-hub-channel-item .content.selected [title="Stall"]') &&
        !document.querySelector('.home-hub-channel-item .content.selected .state-clue.warn') &&
        !!document.querySelector('.btn-cell:not(.disable):is([title="Schnappschuss"],[title="Snapshot"])')`));
    if(!ready)return false;
    await main(`document.querySelector('.btn-cell:not(.disable):is([title="Schnappschuss"],[title="Snapshot"])')?.click()`).catch(()=>{});
    return Boolean(await waitFor(9000,async()=>(await listing(pictures)).some(n=>!initial.has(n) && /^Hub-Stall-\d{8}_\d{6}\.jpg$/.test(n))));
}
async function selectQuality(high){
    const labels=high?['Klar','Clear']:['Flüssig','Fluent'];
    const selected=await dialog(`(() => {
        if(!document.querySelector('span[title="Hub-Stall"]'))return false;
        const field=[...document.querySelectorAll('.current-value')].find(e=>
            ['Klar','Clear','Flüssig','Fluent'].includes(e.innerText.trim()));
        if(!field)return false;
        const labels=${JSON.stringify(labels)};
        if(labels.includes(field.innerText.trim()))return true;
        const choice=[...field.closest('.select-box-inner').querySelectorAll('li.option')].find(e=>labels.includes(e.title));
        if(choice)choice.click();
        return !!choice;
    })()`);
    if(!selected)return false;
    return Boolean(await waitFor(5000,()=>dialog(`[...document.querySelectorAll('.current-value')]
        .some(e=>${JSON.stringify(labels)}.includes(e.innerText.trim()))`)));
}

function downloadedStarts(names,day,high){
    // Hub exports use stream 0 for Clear. A Fluent copy must not block an upgrade.
    const starts=[];
    for(const name of names){
        const match=/^Hub-\d+-Stall-(\d+)-(\d{14})-\d{14}\.mp4$/.exec(name);
        if(match && match[2].startsWith(day) && (!high || match[1]==='0'))starts.push(match[2]);
    }
    return starts;
}

async function getClip(high){
    await dialog("document.querySelector('.title-box .close-icon-wrap')?.click()").catch(()=>{});
    await tab(['Wiedergabe','Playback']);
    // The hub often appears before its channels after a client restart.
    if(!await main(`!!document.querySelector('.camera-name[title="Stall"]')`) &&
        !await waitFor(20000,selectStall))return false;
    if(!await waitFor(20000,()=>main(`!!document.querySelector('.camera-name[title="Stall"]') && !!document.querySelector('.download-btn')`)))return false;
    await main(`document.querySelector('.download-btn').click()`);
    if(!await waitFor(15000,()=>dialog(`!!document.querySelector('span[title="Hub-Stall"]')`)))return false;
    if(high){
        // Fall back immediately when there is no short HD recording. Never start a
        // second transfer while a timed-out download might still be in progress.
        const result=await downloadClip(true);
        if(result!==null)return result;
    }
    return downloadClip(false);
}

async function downloadClip(high){
    if(!await selectQuality(high))return null;
    const table=await waitFor(55000,()=>dialog(`document.querySelector('span[title="Hub-Stall"]') &&
        document.querySelectorAll('li.detaied-list-content').length`));
    if(!table)return null;
    await dialog("document.querySelector('.icon-client_arrow_next.active')?.click()");
    await timers.setTimeout(1600);
    const date=await dialog("document.body.innerText.match(/\\b\\d{2}-\\d{2}-\\d{4}\\b/)?.[0]");
    if(!date)return false;
    const today=new Intl.DateTimeFormat('de-AT',{day:'2-digit',month:'2-digit',year:'numeric',timeZone:'Europe/Vienna'}).format(new Date()).replaceAll('.','-');
    if(date!==today)return false;
    const names=await listing(downloads);
    const day=date.split('-').reverse().join('');
    const existing=downloadedStarts(names,day,high);
    const time=await dialog(`(() => {
        if(!document.body.innerText.match(/\\b0\\/[1-9]\\d*\\b/))return null;
        const rows=[...document.querySelectorAll('li.detaied-list-content')].reverse();
        let shortClip;
        for(const row of rows){
            const [name,,start,length]=[...row.querySelectorAll('.little-box')].map(e=>e.innerText.trim());
            if(name!=='Hub-Stall' || !/^00:0[01]:[0-5]\\d$/.test(length))continue;
            // The main stream uses substantially more bandwidth. Only fetch short recordings.
            if(${high} && length>'00:00:05')continue;
            const key=${JSON.stringify(day)}+start.replaceAll(':','');
            if(${JSON.stringify(existing)}.includes(key))continue;
            if(length>'00:00:03' || (${high} && length>'00:00:00')){row.querySelector('.list-item-wrap').click();return key;}
            if(length>'00:00:00' && !shortClip)shortClip={row,key};
        }
        if(shortClip){shortClip.row.querySelector('.list-item-wrap').click();return shortClip.key;}
        return rows.length && !${high}?'archived':null;
    })()`);
    if(time==='archived')return 'archived';
    if(!time)return null;
    if(!await dialog(`(() => {
        if(!document.body.innerText.match(/\\b1\\/[1-9]\\d*\\b/))return false;
        const button=[...document.querySelectorAll('button')].find(e=>['herunterladen','download'].includes(e.innerText.trim().toLowerCase()));
        if(button)button.click();return !!button;
    })()`))return false;
    return Boolean(await waitFor(high?105000:65000,async()=>{
        const completed=await dialog(`/(Heruntergeladen|Downloaded)\\s*1\\b/i.test(document.querySelector('.task-area')?.innerText || '')`);
        return completed && downloadedStarts(await listing(downloads),day,high).includes(time);
    }));
}
async function run(){
    let clip=false,photo=false;
    const requestHigh=process.argv.includes('--clear');
    for(const action of ['start','restart']){
        execFileSync('systemctl',['--user',action,service],{timeout:25000,stdio:'ignore'});
        if(!await waitFor(25000,()=>main('!!document.querySelector(".tab-link")')))continue;
        const high=requestHigh && action==='start';
        try{
            clip=await getClip(high).catch(()=>false);
        }finally{
            if(high)await selectQuality(false).catch(()=>false);
        }
        await dialog("document.querySelector('.title-box .close-icon-wrap')?.click()").catch(()=>{});
        photo=await capture().catch(()=>false);
        if(clip===true || photo || clip==='archived')break;
    }
    process.stdout.write(JSON.stringify({clip:clip===true,noNewClip:clip==='archived',photo}));
}
if(require.main===module)run().catch(()=>{process.exitCode=1;});
module.exports={downloadedStarts,main,tab,selectStall,service};
