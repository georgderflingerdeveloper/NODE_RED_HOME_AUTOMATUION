"use strict";

const {join} = require("node:path");
const {loadHosts} = require("./xn300-transport.cjs");
const {address,point,confirmation,restartGuard} = require("./xn300-rack.cjs");

function registerChannels(RED,readProfile,createRack) {
    function Rack(config) {
        RED.nodes.createNode(this,config);
        const dir=RED.settings.userDir;
        let rack;
        try {
            const profile=config.binding ? JSON.parse(config.binding) : readProfile(dir,config.profile);
            if (config.binding && config.host!=="home") throw Error("Lokales Profil erfordert home.");
            const hosts=loadHosts(join(dir,"xn300-usb"));
            const create=config.readOnly===true ? require("./xn300-monitor.cjs").createMonitor : createRack;
            rack=create({profile,hosts,host:config.host || "home",guard:restartGuard(dir,profile),
                intervalMs:Number(config.intervalMs || 200)});
            this.connection=rack;
            this.reviewed=config.reviewed===true || config.readOnly===true;
        } catch (error) {
            this.error("XN300 · Rackprofil oder Rechner prüfen. "+error.message);
            return;
        }
        let closed=false;
        // Erst nach Registrierung aller Abnehmer starten. Kein Dashboard-Timer.
        RED.events.once("flows:started",start);
        const self=this;
        async function start() {
            if (closed || !self.reviewed || config.autoStart===false) return;
            try {
                const reply=await rack.start({automatic:true,benchConfirmation:confirmation});
                if (!reply.ok) self.warn(reply.text);
            } catch (error) { self.error(error.message); }
        }
        this.on("close",async (_removed,done)=>{
            closed=true;
            RED.events.removeListener("flows:started",start);
            try {
                const reply=await rack.close();
                if (!reply.ok) self.warn(reply.text);
                done();
            } catch (error) { done(error); }
        });
    }
    RED.nodes.registerType("xn300-rack",Rack);

    function connect(node,config,kind) {
        const owner=RED.nodes.getNode(config.rack);
        const rack=owner?.connection;
        if (!rack) {
            node.status({fill:"red",shape:"ring",text:"Rackprofil prüfen"});
            return;
        }
        const id=config.rack;
        let target=kind==="control" ? null : address(kind,config);
        let last,closed=false,lastStatus;
        function status(fill,text) {
            if (text===lastStatus || closed) return;
            lastStatus=text;
            node.status({fill,shape:"dot",text});
        }
        function change(reply) {
            if (closed) return;
            last=undefined;
            const labels={active:"aktiv",idle:"bereit",starting:"Start",stopping:"Stopp",stopped:"beendet"};
            const text=reply.text || labels[reply.state] || reply.state;
            status(reply.ok===false ? "red" : reply.state==="active" ? "green" : "grey",text);
            if (kind==="control") node.send({topic:"xn300/"+id+"/status",rack:id,payload:reply.state,text,ok:reply.ok});
        }
        function read(sample,force=false,source) {
            if (closed) return;
            let msg;
            try { msg=point(sample,kind,target,id); }
            catch (err) { last=undefined; status("red",err.message); return; }
            const label=kind.toUpperCase()+msg.channel+" · ";
            status(msg.quality==="valid" ? "green" : "yellow",label+
                (msg.quality==="wireBreak" ? "Drahtbruch" : String(msg.payload)));
            if (!force && config.changes!==false && last && last.payload===msg.payload &&
                last.quality===msg.quality && last.diagnostic===msg.diagnostic) return;
            last={payload:msg.payload,quality:msg.quality,diagnostic:msg.diagnostic};
            if (source?._msgid) msg._msgid=source._msgid;
            node.send(msg);
        }
        const input=kind==="di" || kind==="ai" || kind==="ao";
        rack.events.on("state",change);
        if (input) rack.events.on("sample",read);
        change({state:rack.status(),ok:true});
        if (input && rack.current()) read(rack.current());
        node.on("input",async (msg,send,done)=>{
            try {
                if (msg.retain || msg.dup) throw Error("Gespeicherte oder doppelte Nachricht verworfen.");
                if (kind==="control") {
                    const action=msg.payload;
                    if (action==="status") change({state:rack.status(),ok:rack.status()==="active"});
                    else if (action==="read") {
                        const sample=rack.current();
                        if (!sample || Date.now()-sample.at>=4000) throw Error("Keine aktuelle Messung.");
                        send({topic:"xn300/"+id+"/io",rack:id,at:sample.at,sequence:sample.sequence,
                            revision:sample.revision,payload:structuredClone(sample.io)});
                    } else if (action==="stop") {
                        const reply=await rack.stop();
                        if (!reply.ok) throw Error(reply.text);
                    } else if (action==="start" && owner.reviewed) {
                        const reply=await rack.start({benchConfirmation:confirmation});
                        if (!reply.ok) throw Error(reply.text);
                    } else throw Error("Startfreigabe oder Befehl prüfen.");
                } else if (input) {
                    target=address(kind,config,msg);
                    const sample=rack.current();
                    if (sample && Date.now()-sample.at<4000) read(sample,true,msg);
                    else status("grey","Warte auf Messwert");
                } else {
                    const dest=address(kind,config,msg);
                    if (msg.rack!==undefined && msg.rack!==id) throw Error("Rackzuordnung stimmt nicht.");
                    if (typeof msg.payload!=="boolean") throw Error("Nur true oder false schaltet einen Digitalausgang.");
                    const result=await rack.setOutput(dest.slot,dest.channel,msg.payload,msg.revision);
                    if (!result.ok) throw Error(result.text);
                    if (!closed) {
                        const response=point(result,kind,dest,id);
                        status("green","DO"+dest.channel+" · Soll "+(response.payload ? "Ein" : "Aus"));
                        send({...response,_msgid:msg._msgid});
                    }
                }
                done();
            } catch (error) { done(error); }
        });
        node.on("close",()=>{
            closed=true;
            rack.events.off("sample",read);
            rack.events.off("state",change);
        });
    }
    for (const kind of ["di","ai","ao","do","control"]) {
        RED.nodes.registerType("xn300-"+kind,function Channel(config) {
            RED.nodes.createNode(this,config);
            connect(this,config,kind);
        });
    }
}

module.exports={registerChannels};
