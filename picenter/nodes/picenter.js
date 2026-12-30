"use strict";

const {spawn}=require("node:child_process");
const {createInterface}=require("node:readline");
const {createServer}=require("node:net");
const {join}=require("node:path");
const {existsSync,readFileSync,writeFileSync}=require("node:fs");
const {uptime}=require("node:os");
const {createKitchen}=require("../kitchen.cjs");

module.exports=function(RED) {
    require("../rooms.cjs").registerRooms(RED);
    const dir=RED.settings.userDir;
    const runtime=process.env.RUNTIME_DIRECTORY || dir;
    const relay=require(join(dir,"waveshare-relay.cjs"));
    function Rust(config) {
        RED.nodes.createNode(this,config);
        const node=this;
        let child, retry, closed=false, last, watchdog;
        node.command=(id,text)=>{
            if (!child || !child.stdin.writable || closed) return false;
            return child.stdin.write(id+" "+text+"\n");
        };
        function start() {
            if (closed) return;
            const proc=child=spawn(join(dir,"picenter-eaton"),[],{stdio:["pipe","pipe","inherit"]});
            const kill=()=>proc.kill("SIGKILL");
            proc.stdin.on("error",kill);
            proc.on("error",error=>node.warn(error.message));
            watchdog=setTimeout(kill,8000);
            createInterface({input:proc.stdout}).on("line",line=>{
                let data;
                try {data=JSON.parse(line);} catch {kill();return;}
                if (closed || proc!==child) return;
                watchdog.refresh();
                const label=data.modus==="ACTIVE" ? "DI1 "+Number(data.di1)+" · DI2 "+Number(data.di2)
                    : data.fehler || data.modus;
                if (last!==label) {
                    last=label;
                    node.status({text:label,shape:"dot",fill:data.modus==="ACTIVE"?"green":"yellow"});
                }
                node.send({topic:"picenter/rust",payload:data});
            });
            proc.once("close",()=>{
                clearTimeout(watchdog);
                child=null;
                if (closed) return;
                last=null;
                node.status({fill:"red",shape:"ring",text:"Rust getrennt"});
                node.send({topic:"picenter/rust",payload:null});
                retry=setTimeout(start,2000);
            });
        }
        node.on("close",done=>{
            closed=true;
            clearTimeout(watchdog);
            clearTimeout(retry);
            if (!child) return done();
            child.once("close",done);
            child.kill();
        });
        start();
    }

    function Outputs(config) {
        RED.nodes.createNode(this,config);
        const lease=join(runtime,"io-test-until");
        const now=()=>uptime()*1000;
        const lan=process.env.PICENTER_LAN || "eth0";
        const transact=(change,signal)=>relay.transact(change,signal,undefined,()=>relay.verifyDevice(lan));
        const {createBackup,names}=require(join(dir,"kitchen-backup.cjs"));
        const manual=createBackup({
            run:transact,report:()=>{},
            reserve:async()=> {
                const status=await control.handle("IO-Test");
                return status.ok && status.modus==="IDLE";
            }
        });
        const control=createKitchen({
            send:(id,text)=>RED.nodes.getNode(config.source)?.command(id,text),
            transact,
            now,initialIdle:existsSync(lease)?Number(readFileSync(lease,"utf8")):0,
            saveIdle:until=>writeFileSync(lease,String(until),{mode:0o600}),
            publish:data=>{
                manual.observe(data.modus);
                const bits=data.ist?.map(Number).join("");
                this.status({fill:bits?"green":data.modus==="IDLE"?"yellow":"grey",shape:"dot",
                    text:bits ? "CH1–7 · "+bits : data.fehler || (data.modus==="ACTIVE"?"Keine Rücklesung":data.modus)});
                this.send({topic:"picenter/kueche",payload:data});
            }
        });
        this.handle=text=>{
            if (text==="IO-Test") manual.block(10000);
            return control.handle(text);
        };
        this.single=async(channel,on)=>{
            if (!Number.isInteger(channel) || channel<1 || channel>7 || typeof on!=="boolean") return;
            const state=await control.handle("Status");
            if (state.modus==="ACTIVE") {
                if (!state.token) return;
                return control.handle("Licht "+state.token+" Licht "+channel+(on?" ein":" aus"));
            }
            return manual.switchLight(channel,on,manual.available);
        };
        this.panel=async text=>{
            const state=await control.handle("Status");
            if (text==="Relaisstatus") {
                if (state.modus==="ACTIVE") return {...state,namen:names};
                if (!manual.available()) return state;
                const result=await manual.read();
                return result ? {...result,fehler:state.fehler || "DI1 pausiert"} : state;
            }
            const match=/^Licht ([0-9a-f-]{36}) Gruppentaster$/.exec(text);
            if (!match) return;
            if (state.modus==="ACTIVE") return control.handle(text);
            return manual.switchLight(0,null,manual.available,match[1]);
        };
        const timer=setInterval(control.check,250);
        this.on("input",(msg,send,done)=>{
            if (msg.topic==="picenter/rust") control.receive(msg.payload);
            done();
        });
        this.on("close",()=>{clearInterval(timer);manual.close();control.close();});
    }

    function Bridge(config) {
        RED.nodes.createNode(this,config);
        this.centerRequest=(text,reply)=>{
            const outputs=RED.nodes.getNode(config.outputsNode);
            if (!outputs) return reply();
            outputs.panel(text).then(reply,()=>reply());
        };
        const clients=new Set();
        const socket=join(runtime,"licht.sock");
        // Kompatibel mit der vorhandenen beschränkten SSH-Brücke. Eine Zeile pro Socket.
        const server=createServer(client=>{
            clients.add(client);
            client.on("close",()=>clients.delete(client));
            client.on("error",()=>client.destroy());
            client.setTimeout(3500,()=>client.destroy());
            let text="";
            client.setEncoding("utf8");
            client.on("data",async chunk=>{
                text+=chunk;
                if (Buffer.byteLength(text)>127) return client.destroy();
                if (!text.includes("\n")) return;
                client.pause();
                try {
                    const result=await RED.nodes.getNode(config.outputsNode).handle(text.slice(0,-1));
                    client.end(JSON.stringify(result)+"\n");
                } catch {client.destroy();}
            });
        });
        server.on("error",error=>this.error(error.message));
        server.listen(socket,()=>this.status({fill:"blue",shape:"dot",text:"SSH-Brücke bereit"}));
        this.on("input",(msg,send,done)=>{
            if (msg.topic==="picenter/kueche") this.status({fill:"blue",shape:"dot",text:msg.payload.modus});
            done();
        });
        this.on("close",done=>{
            for (const client of clients) client.destroy();
            server.close(()=>done());
        });
    }
    RED.nodes.registerType("picenter-rust",Rust);
    RED.nodes.registerType("picenter-waveshare",Outputs);
    RED.nodes.registerType("picenter-home",Bridge);
};
