'use strict';
const fs=require('node:fs'),path=require('node:path');
const {targets,route}=require('./alexa-targets.cjs');
const {observeUpperGroup}=require('./living-room-io.cjs');
const {createBridge}=require('./alexa-matter.cjs');
const {loungePairing,pianteNames}=require('./alexa-lounge-pairing.cjs');
const {canControl,vpnController,sameOrigin}=require('./computer-management-core.cjs');
module.exports=RED=>{
    let activePairing;
    RED.httpNode.post('/home-automation/alexa/wohnzimmer/:action',async(req,res)=>{
        res.set('Cache-Control','no-store');
        try {
            if(!sameOrigin(req) || !(canControl(req) || await vpnController(req))) {
                return res.status(403).json({message:'Zum Koppeln Georgslaptop oder das iPhone über die Tailscale-Adresse verwenden.'});
            }
            if(!activePairing) return res.status(503).json({message:'Alexa-Steuerung startet.'});
            if(req.params.action==='open') return res.json(await activePairing.open());
            if(req.params.action==='close') {await activePairing.end();return res.json({});}
            return res.sendStatus(404);
        } catch {return res.status(409).json({message:'Kopplungsfenster nicht verfügbar. Kopplungsstatus und Verbindung zum Hausnetz prüfen.'});}
    });
    function AlexaControl(config){
        RED.nodes.createNode(this,config);
        const file=path.join(RED.settings.userDir,'alexa-control.json');
        let settings={enabled:false,learnedId:null,scene1:'gallery',scene2:'house'};
        let runtime,closed=false,notice='',startupError='',generation=0;
        try{
            const saved=JSON.parse(fs.readFileSync(file,'utf8'));
            if(typeof saved.enabled==='boolean')settings={...settings,...saved};
        }catch(e){if(e.code!=='ENOENT')this.warn('Alexa-Einstellungen nicht lesbar. Sprachsteuerung bleibt aus.');}
        const node=id=>{
            const found=RED.nodes.getNode(id);
            if(!found)throw Error('Die angeforderte Raumsteuerung ist nicht verfügbar.');
            return found;
        };
        const history=()=>RED.nodes.getNode('datenbank_history_store')?.galleryVoiceOptions?.()||[];
        const voiceName=id=>pianteNames.get(id) || targets.get(id);
        const options=Array.from(targets.keys(),id=>({id,name:voiceName(id)}));
        const publish=(socketid,extra={})=>{
            if(closed)return;
            this.send({topic:'alexa/state',socketid,payload:{...settings,notice,ready:!!runtime,paired:runtime?.paired()||false,controllers:runtime?.controllers()||[],loungeControllers:pairing.controllers(),loungeExpires:pairing.expires(),startupError,options,learned:history(),...extra}});
        };
        const command=async(id,on,level)=>{
            if(id==='house' && settings.enabled)generation++;
            const epoch=generation,allowed=()=>settings.enabled && !closed && generation===epoch;
            try {
                const target = id==='scene1' || id==='scene2' ? settings[id] : id;
                if (allowed() && typeof target==='string' && (target==='lounge' || target==='gallery' ||
                    target==='entry' || target==='house' || pianteNames.has(target) || target.startsWith('living-'))) {
                    node('house_light_memory').noteRoomLight('Matter ' + target, on);
                }
                await route(id,on,{node,settings,allowed},level);
                const name=id==='gallery'?'Galerie Effekt':voiceName(id);
                notice=name+' · '+(on?'Ein':'Aus')+' angefordert.';
            } catch(e){notice=e.message;throw e;}
            finally {publish();}
        };
        const startBridge = async (...args) => {
            const service = await createBridge(...args);
            const house = RED.nodes.getNode('house_light_memory');
            if (!house?.isOffTimerActive) {
                await service.close();
                throw Error('Hauslicht-Timer ist nicht verfügbar.');
            }
            let pendingTimer = Promise.resolve();
            const syncTimer = active => {
                pendingTimer = pendingTimer.then(() => service.setTimerActive(active)).catch(() => {
                    if (!closed) this.warn('Lichttimer-Status konnte nicht an Matter gemeldet werden.');
                });
                return pendingTimer;
            };
            const syncWarning = active => {
                pendingTimer = pendingTimer.then(() => service.setOffWarning(active)).catch(() => {
                    if (!closed) this.warn('Lichtvorwarnung konnte nicht an Matter gemeldet werden.');
                });
                return pendingTimer;
            };
            let pendingUpper = Promise.resolve();
            const stopUpper = observeUpperGroup(state => {
                pendingUpper = pendingUpper.then(() => service.setUpperState(state)).catch(() => {
                    if (!closed) this.warn('Galeriezustand konnte nicht an Matter gemeldet werden.');
                });
            });
            // Auch manuelle Stopps, Zeitprogramm und abgebrochene Effekte ändern den Matter-Schalter.
            const gallery = RED.nodes.getNode('datenbank_history_store');
            let pendingEffect = Promise.resolve();
            const syncEffect = active => {
                pendingEffect = pendingEffect.then(() => service.setGalleryActive(active)).catch(() => {
                    if (!closed) this.warn('Galerieeffekt konnte nicht an Matter gemeldet werden.');
                });
            };
            const stopEffect = gallery?.observeGalleryEffect?.(syncEffect);
            if (!stopEffect) syncEffect(null);
            house.on('off-timer', syncTimer);
            syncTimer(house.isOffTimerActive());
            if (service.setOffWarning) {
                house.on('off-warning', syncWarning);
                syncWarning(house.isOffWarningActive());
            }
            await Promise.all([pendingTimer,pendingEffect]);
            return {...service, close: async () => {
                stopUpper();
                stopEffect?.();
                house.removeListener('off-timer', syncTimer);
                house.removeListener('off-warning', syncWarning);
                await Promise.all([pendingUpper,pendingEffect,pendingTimer]);
                await service.close();
            }};
        };
        const pairing=loungePairing({userDir:RED.settings.userDir,createBridge:startBridge,command,publish,report:()=>this.warn('Wohnzimmer-Kopplungsfenster konnte nicht geschlossen werden.')});
        activePairing=pairing;
        const startup=startBridge(RED.settings.userDir,targets,command).then(async service=>{
            if(closed){await service.close();return;}
            runtime=service;
            service.bridge.events.commissioning.fabricsChanged.on(()=>publish());
            this.status({fill:'green',shape:'ring',text:'Matter bereit'});
            publish();
        }).catch(e=>{startupError='Matter-Bridge konnte nicht starten.';this.error(e.message);publish();});
        const restored=startup.then(()=>!closed && pairing.restore()).catch(()=>this.warn('Wohnzimmer-Bridge konnte nicht wieder gestartet werden.'));
        this.on('input',async(msg,send,done)=>{
            try {
                if(msg.topic==='alexa/read'){publish(msg.socketid);return;}
                if(!msg.socketid)return;
                if(msg.topic==='alexa/test-light-warning'){
                    if (!pairing.controllers().length) throw Error('Wohnzimmer-Bridge ist nicht gekoppelt.');
                    notice = node('house_light_memory').testOffWarning()
                        ? 'Lichtvorwarnung für zehn Sekunden gestartet. Die Lichter bleiben unverändert.'
                        : 'Bitte warten, bis der Timer oder der laufende Test beendet ist.';
                    publish(msg.socketid);
                    return;
                }
                if(msg.topic==='alexa/pair'){
                    if(!runtime)throw Error('Matter-Bridge noch nicht bereit.');
                    const codes=await runtime.pair();
                    const png=require('qr-image').imageSync(codes.qrPairingCode,{type:'png',size:5,margin:4});
                    publish(msg.socketid,{pairCode:codes.manualPairingCode,pairQr:'data:image/png;base64,'+png.toString('base64')});
                    return;
                }
                const next={...settings};
                if(msg.topic==='alexa/enable' && typeof msg.payload==='boolean')next.enabled=msg.payload;
                else if(msg.topic==='alexa/learn'){
                    const item=msg.payload;
                    if(item.slot==='gallery'){
                        const id=item.target;
                        if(id!==null && !history().some(s=>s.id===id))throw Error('Galerie-Lerneffekt ist nicht verfügbar.');
                        next.learnedId=id;
                    }else{
                        if(!['scene1','scene2'].includes(item.slot)||!targets.has(item.target)||item.target.startsWith('scene'))throw Error('Sprachziel ungültig.');
                        next[item.slot]=item.target;
                    }
                }else return;
                fs.writeFileSync(file+'.tmp',JSON.stringify(next),{mode:0o600});fs.renameSync(file+'.tmp',file);
                settings=next;generation++;notice='Einstellung gespeichert.';publish();
            } catch(e){notice=e.message;publish(msg.socketid);}
            finally{done?.();}
        });
        this.on('close',async(_removed,done)=>{closed=true;if(activePairing===pairing)activePairing=undefined;await restored;await pairing.close();await runtime?.close();done();});
    }
    RED.nodes.registerType('home-automation-alexa',AlexaControl);
};
