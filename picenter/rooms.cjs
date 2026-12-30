"use strict";

const {createSocket}=require("node:dgram");

// Nur feste Ziele aus der geprüften Konfiguration, keine Telegramme vom Browser.
function udp(host,port,text,expected) {
    return new Promise((resolve,reject)=>{
        const socket=createSocket("udp4");
        const timer=setTimeout(()=>finish(Error("Keine Antwort")),1500);
        let done=false;
        function finish(error) {
            if (done) return;
            done=true;
            clearTimeout(timer);
            socket.close();
            if (error) reject(error); else resolve();
        }
        socket.once("error",finish);
        if (expected) socket.on("message",(data,peer)=>{
            if (peer.address===host && peer.port===port && data.toString()===expected) finish();
        });
        socket.send(text,port,host,error=>{if(error || !expected) finish(error);});
    });
}

async function switchRoom(light,on,kitchen,send=udp) {
    if (typeof on!=="boolean" || !light) throw Error("Ungültiges Licht");
    if (light.channel) {
        const state=await kitchen(light.channel,on);
        if (!state?.ok || state.ist?.[light.channel-1]!==on) throw Error("Küche gesperrt");
        return "Waveshare bestätigt";
    }
    const {host,port,probe}=light;
    if (probe) await send(host,port,probe+"-CONTROLS?",probe+"-CONTROLS-V1");
    for (const command of light.commands) await send(host,port,command+(on?"-ON":"-OFF"));
    return "Gesendet · Ausgang ungeprüft";
}

function registerRooms(RED) {
    function Room(config) {
        RED.nodes.createNode(this,config);
        let busy=false;
        this.on("input",async(msg,send,done)=>{
            const {index,on,at}=msg.payload || {};
            if (busy || !Number.isInteger(index) || !Number.isSafeInteger(at) ||
                Math.abs(Date.now()-at)>3000 || typeof on!=="boolean") return done();
            const light=config.lights[index];
            if (!light) return done();
            busy=true;
            let note;
            try {
                const kitchen=(channel,value)=>RED.nodes.getNode("center_wave").single(channel,value);
                const result=await switchRoom(light,on,kitchen);
                note=light.name+(on?" ein":" aus")+" · "+result;
            } catch {
                note=light.name+" · Nicht bestätigt. Zustand prüfen.";
            } finally {busy=false;}
            send({socketid:msg.socketid,payload:{note}});
            done();
        });
    }
    RED.nodes.registerType("picenter-room",Room);
}
module.exports={registerRooms,switchRoom};
