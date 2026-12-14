'use strict';

const {spawn,execFile}=require('node:child_process');
const {createInterface}=require('node:readline');
const path=require('node:path');
const hub=require('./sheep-hub-client.cjs');

// The official client renders into a native child window. Check the actual player,
// not just the highlighted row in the device list, before opening that surface.
function inspectPlayer(){
    const device=document.querySelector('[title="Hub"]')?.closest('.device-list-item');
    if(/Autorisierung abgelaufen|Authorization expired/i.test(device?.innerText))return {state:'expired'};
    const tab=document.querySelector('.tab-item.router-link-active .tab-link');
    if(!['Live-Ansicht','Live View'].includes(tab?.innerText.trim()))return {state:'tab'};
    const cell=document.querySelector('.player-cell.selected.has-single-screen');
    const player=cell?.__vue__;
    const channels=player?.availablePlayerChannels;
    const channel=channels?.[0]?.channel;
    if(player?.playerKey!=='live' || channels?.length!==1 || channel?.name!=='Stall' ||
        channel.device?.name!=='Hub' || !cell.querySelector('.state-playing'))return {state:'connect'};
    if(player.actualStreamType!==1 || player.viewQuality!=='low'){
        const choices=channel.lives[channels[0].realisticChannelIndex].qualityMap;
        const low=[...choices].find(([,stream])=>stream===1);
        if(low && player.streamType!==1)player.changeQuality(low[0]);
        return {state:'quality'};
    }
    const rect=cell.querySelector('.video-player')?.getBoundingClientRect();
    if(!rect || devicePixelRatio!==1 || rect.width<320 || rect.width>1920 || rect.height<180 || rect.height>1080)
        return {state:'connect'};
    return {state:'ready',region:[screenX+rect.x,screenY+rect.y,rect.width,rect.height].map(Math.round)};
}

async function playerState(){
    return hub.main('('+inspectPlayer.toString()+')()');
}

function openSurface(python,region){
    return spawn(python,[path.join(__dirname,'sheep_live.py'),...region.map(String)],{stdio:['ignore','pipe','ignore']});
}

function manageClient(action){
    execFile('systemctl',['--user',action,hub.service],{timeout:25000},()=>{});
}

function createLive(python,{inspect=playerState,open=openSurface,connect=hub.selectStall,manage=manageClient}={}){
    const viewers=new Set();
    let worker,timer,heartbeat,checking=false,archive=false,lastFrame=0,opened=0,verified=0,nextAttempt=0;
    let nextRenewal=0,still;
    let message='Verbindung zum Stall wird aufgebaut.';
    function send(event,value,time){
        const packet=(time?'id: '+time+'\n':'')+'event: '+event+'\ndata: '+value+'\n\n';
        for(const res of viewers){
            if(!res.destroyed && !res.writableNeedDrain)res.write(packet);
        }
    }
    function stopWorker(){
        worker?.kill();
        worker=null;
        verified=lastFrame=0;
    }
    function waiting(text){
        stopWorker();
        message=text;
        send('status',text);
    }
    function start(region){
        const child=worker=open(python,region);
        opened=Date.now();
        const lines=createInterface({input:child.stdout});
        lines.on('line',data=>{
            if(worker!==child || Date.now()-verified>3000 || !data.startsWith('/9j/'))return;
            lastFrame=Date.now();
            // Keep one frame in memory across reconnects and playback downloads.
            still={time:lastFrame,data};
            send('image',data,lastFrame);
        });
        function ended(){
            if(worker===child)waiting('Bild unterbrochen. Neuer Verbindungsversuch …');
        }
        child.once('error',ended);
        child.once('exit',ended);
    }
    const active=()=>viewers.size>0 && !archive;
    async function check(){
        if(checking || !active())return;
        checking=true;
        try{
            const state=await inspect().catch(()=>null);
            if(!active())return;
            const now=Date.now();
            const stalled=worker && (lastFrame ? now-lastFrame>5500 : now-opened>15000);
            if(state?.state==='ready' && !stalled){
                verified=now;
                if(!worker)start(state.region);
                return;
            }
            // An expired session removes the channel row. Selecting it again cannot recover the stream.
            if(state?.state==='expired'){
                waiting('Der Hub erneuert die Verbindung. Livebild folgt automatisch.');
                if(now>=nextRenewal){
                    nextRenewal=now+120000;
                    nextAttempt=now+12000;
                    manage('restart');
                }
                return;
            }
            waiting('Warte auf Hub · Stall. Die Verbindung wird automatisch wiederholt.');
            if(now<nextAttempt)return;
            nextAttempt=now+12000;
            if(!state){
                manage('start');
            }else if(state.state==='tab'){
                await hub.tab(['Live-Ansicht','Live View']);
                nextAttempt=0;
            }else if(state.state==='connect' || stalled){
                await connect();
            }
        }catch{
            waiting('Verbindung unterbrochen. Neuer Versuch folgt.');
        }finally{
            checking=false;
            if(active())timer=setTimeout(check,worker?1000:2500);
        }
    }
    function subscribe(res,archived){
        const photo=archived?.();
        res.set({'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform',
            'X-Accel-Buffering':'no','Cross-Origin-Resource-Policy':'same-origin'});
        res.flushHeaders();
        res.write('event: status\ndata: '+message+'\n\n');
        if(still && (!photo || still.time>=Date.parse(photo.seen)))
            res.write('id: '+still.time+'\nevent: still\ndata: '+still.data+'\n\n');
        else if(photo)res.write('event: archive\ndata: '+JSON.stringify(photo)+'\n\n');
        viewers.add(res);
        res.once('close',()=>{
            viewers.delete(res);
            if(!viewers.size){
                clearTimeout(timer);
                clearInterval(heartbeat);
                stopWorker();
                nextAttempt=0;
            }
        });
        if(viewers.size===1){
            heartbeat=setInterval(()=>{if(archive)send('heartbeat','archive');},10000);
            check();
        }
    }
    function setArchive(busy){
        archive=busy;
        clearTimeout(timer);
        if(busy)waiting('Der Hub lädt die Stallaufnahme. Livebild folgt automatisch.');
        else{
            message='Verbindung zum Stall wird aufgebaut.';
            nextAttempt=0;
            check();
        }
    }
    function close(){
        for(const res of viewers)res.end();
        viewers.clear();
        clearInterval(heartbeat);
        stopWorker();
        clearTimeout(timer);
    }
    return {subscribe,setArchive,close};
}

module.exports={createLive,inspectPlayer};
