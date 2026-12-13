'use strict';
const path=require('node:path'),fs=require('node:fs');
const {createRequire}=require('node:module');

// Matter.js shares mDNS at the root. Keep the primary bridge and the two-network bridge independent.
const networkPlatforms=new Map();
function platformForInterfaces(load,interfaces) {
    const key=interfaces.join(',');
    if(networkPlatforms.has(key))return networkPlatforms.get(key);
    const {NodeJsEnvironment,NodeJsNetwork}=load('@matter/nodejs');
    const {Network}=load('@matter/general');
    const platform=NodeJsEnvironment();
    const allowed=new Set(interfaces);
    class HomeNetwork extends NodeJsNetwork {
        getNetInterfaces(config){return super.getNetInterfaces(config).filter(item=>allowed.has(item.name));}
        getIpMac(name){return allowed.has(name) ? super.getIpMac(name) : undefined;}
        async createUdpSocket(options){
            if(options.netInterface && !allowed.has(options.netInterface))throw Error('Unbekannte Matter-Netzwerkschnittstelle');
            return super.createUdpSocket(options);
        }
    }
    platform.set(Network,new HomeNetwork());
    networkPlatforms.set(key,platform);
    return platform;
}
async function createBridge(userDir,targets,command,{id='georgshome',iface='enp1s0',port=5540,name='GEORGSHOME',productName='GEORGSHOME Haussteuerung',separateNetwork=false}={}) {
    // The live instance shares its palette with another installation. Isolate this SDK.
    const isolated=createRequire(path.join(userDir,'alexa-runtime/package.json'));
    const load=fs.existsSync(path.join(userDir,'alexa-runtime/node_modules/@matter/main')) ? isolated : require;
    const {Environment,Endpoint,Logger,LogLevel,ServerNode,VendorId,CommissioningServer}=load('@matter/main');
    const {AggregatorEndpoint,BridgedNodeEndpoint}=load('@matter/main/endpoints');
    const {OnOffLightDevice,DimmableLightDevice,OnOffPlugInUnitDevice,ContactSensorDevice}=load('@matter/main/devices');
    const {BridgedDeviceBasicInformationServer}=load('@matter/main/behaviors');
    Logger.level=LogLevel.ERROR;
    const storage=path.join(userDir,'alexa-matter');
    fs.mkdirSync(storage,{recursive:true,mode:0o700});
    const interfaces=Array.isArray(iface) ? iface : [iface];
    const env=new Environment(id,separateNetwork ? platformForInterfaces(load,interfaces) : Environment.default);
    env.vars.set('storage.path',storage);
    if(interfaces.length===1)env.vars.set('mdns.networkInterface',interfaces[0]);
    const bridge=await ServerNode.create({id,environment:env,network:{port,ble:false},
        commissioning:{enabled:false},productDescription:{name,deviceType:AggregatorEndpoint.deviceType},
        basicInformation:{vendorName:'GEORGSHOME',vendorId:VendorId(0xfff1),productId:0x8000,productName,nodeLabel:name,serialNumber:id,uniqueId:id+'-bridge'}});
    try {
        const group=await bridge.add(new Endpoint(AggregatorEndpoint,{id:'rooms'}));
        for(const [key,name] of targets) {
            const metadata = base => ({
                id:key,
                descriptor:{deviceTypeList:[{deviceType:base.deviceType,revision:base.deviceRevision},{deviceType:BridgedNodeEndpoint.deviceType,revision:BridgedNodeEndpoint.deviceRevision}]},
                bridgedDeviceBasicInformation:{nodeLabel:name,productName:name,serialNumber:key,uniqueId:id+'-'+key,reachable:true}
            });
            if (key === 'preoff') {
                // Ein reiner Kontakt kann eine Alexa-Routine auslösen, aber keinen Lichtbefehl empfangen.
                await group.add(new Endpoint(ContactSensorDevice.with(BridgedDeviceBasicInformationServer), {
                    ...metadata(ContactSensorDevice), booleanState:{stateValue:true}
                }));
                continue;
            }
            // Scenes and TV commands are switchable accessories, outside the Alexa light category.
            const timerCommand = key==='off-timer' || key==='delay';
            const externalState = timerCommand || key==='living-up' || key==='gallery';
            const accessory=timerCommand||key==='gallery'||key==='house'||key.startsWith('scene')||key.startsWith('tv');
            const base=key==='kid'?DimmableLightDevice:accessory?OnOffPlugInUnitDevice:OnOffLightDevice;
            class Power extends base.behaviors.onOff {
                async on(){await command(key,true);if(!externalState)return super.on();}
                async off(){await command(key,false);if(!externalState)return super.off();}
            }
            const behaviors=[Power,BridgedDeviceBasicInformationServer];
            if(key==='kid') {
                class Dimmer extends base.behaviors.levelControl {
                    async moveToLevelLogic(level,time,withOnOff) {
                        const on=withOnOff ? level>0 : this.agent.get(Power).state.onOff;
                        if(on || withOnOff) await command(key,on,Math.round(level*100/254));
                        this.state.currentLevel=level;
                        if(withOnOff)this.agent.get(Power).state.onOff=on;
                    }
                }
                behaviors.push(Dimmer);
            }
            await group.add(new Endpoint(base.with(...behaviors),metadata(base)));
        }
        await bridge.start();
        const timer = group.parts.get('off-timer');
        const delayedLights = group.parts.get('delay');
        const warning = group.parts.get('preoff');
        const upperGallery = group.parts.get('living-up');
        const effect = group.parts.get('gallery');
        return {bridge,
            setOffWarning: warning && (active => warning.set({booleanState:{stateValue:!active}})),
            async setGalleryActive(active) {
                if (!effect) return;
                await effect.set({onOff:{onOff:active===true},bridgedDeviceBasicInformation:{reachable:active!==null}});
            },
            async setUpperState(state) {
                if (!upperGallery) return;
                const reachable = state !== 'unknown';
                const update = {bridgedDeviceBasicInformation:{reachable}};
                if (reachable) update.onOff = {onOff:state === 'on' || state === 'mixed'};
                await upperGallery.set(update);
            },
            async setTimerActive(active) {
                await Promise.all([
                    timer?.set({onOff:{onOff:active}}),
                    delayedLights?.set({onOff:{onOff:!active}})
                ]);
            },
            paired:()=>bridge.lifecycle.isCommissioned,
            controllers:()=>Object.values(bridge.state.commissioning.fabrics).map(fabric=>Number(fabric.rootVendorId)),
            endPairing:()=>bridge.env.get(load('@matter/protocol').DeviceCommissioner).endCommissioning(),
            async pair(){if(bridge.lifecycle.isCommissioned)throw Error('Bridge bereits gekoppelt.');
                await bridge.act(agent=>agent.get(CommissioningServer).enterCommissionableMode());
                return bridge.state.commissioning.pairingCodes;},
            close:()=>bridge.close()};
    } catch(error){await bridge.close();throw error;}
}
module.exports={createBridge};
