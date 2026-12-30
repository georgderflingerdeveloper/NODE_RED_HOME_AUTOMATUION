"use strict";
const net=require("node:net");
const fs=require("node:fs");
const {randomUUID}=require("node:crypto");
const runtime="/run/user/"+process.getuid();
const monitor=runtime+"/kitchen-button.sock";
const bench=runtime+"/kitchen-test.sock";
const layout=[[3,1],[3,2],[3,3],[3,4],[5,1],[5,2],[5,3]];

function valid(s) {
    return s?.ok===true && Array.isArray(s.soll) && s.soll.length===7 &&
        s.soll.every(v=>typeof v==="boolean") && JSON.stringify(s.relais)===JSON.stringify(layout) &&
        Array.isArray(s.namen) && s.namen.length===7 &&
        (s.modus==="Relais lesen" || (["Handbetrieb","Prüfstand"].includes(s.modus) && /^[a-f0-9-]{36}-\d+$/.test(s.token)));
}

// Lokaler SSH-Socket am Laptop. Schaltaufträge wechseln niemals den Kanal.
function localLink(fixed) {
    let current;
    return {
        send(text,reply) {
            const testing=!fixed && fs.existsSync(bench);
            if (testing && text==="Relaistaster") return reply();
            const socket=net.createConnection(testing?bench:(fixed||monitor));
            current=socket;
            socket.setEncoding("utf8");
            let line="";
            function finish(answer) {
                if (current!==socket) return;
                current=null;
                socket.destroy();
                reply(answer);
            }
            socket.once("connect",()=>socket.write(text+"\n"));
            socket.on("data",chunk=>{
                line+=chunk;
                if (line.length>4096) return finish();
                if (line.includes("\n")) finish(line);
            });
            socket.on("error",()=>finish());
            socket.once("close",()=>finish());
        },
        reset(){current?.destroy();current=null;},
        close(){this.reset();}
    };
}

// Alle Küchenanzeigen teilen eine einzige SSH-Verbindung mit dem Hauslicht.
function homeLink(RED) {
    let generation=0;
    return {
        send(text,reply) {
            const center=RED.nodes.getNode("kitchen_rust_pi");
            if (!center?.centerRequest) return reply();
            const id=++generation;
            center.centerRequest(text,data=>{
                if (id!==generation) return;
                if (text==="Status" && data) {
                    const status=data.modus==="ACTIVE" || data.modus==="SYNC" ? "ONLINE":"OFFLINE";
                    return reply(JSON.stringify({rack:"ZENTRAL",zustand:status}));
                }
                reply(data ? JSON.stringify(data):undefined);
            });
        },
        reset(){generation++;},
        close(){generation++;}
    };
}

function rackState(name,line) {
    if (!line) return "OFFLINE";
    let data;
    try { data=JSON.parse(line); } catch { return "FEHLER"; }
    if (data?.rack!==name || !["ONLINE","OFFLINE","FEHLER"].includes(data.zustand)) return "FEHLER";
    return data.zustand;
}

function registerRacks(RED) {
    function Rack(config) {
        RED.nodes.createNode(this,config);
        const node=this;
        const name=config.rack;
        if (!["ZENTRAL","POWER"].includes(name)) return;
        const link=name==="POWER" ? localLink(runtime+"/kitchen-power.sock")
            : config.home ? homeLink(RED) : localLink(monitor);
        let pollTimer,deadline,closed=false,previous;
        function poll() {
            const start=Date.now();
            function finish(line) {
                if (closed) return;
                clearTimeout(deadline);
                const state=rackState(name,Date.now()-start<3500 ? line : null);
                if (state!==previous) {
                    const fill={ONLINE:"green",OFFLINE:"grey",FEHLER:"red"}[state];
                    node.status({fill,shape:"dot",text:state});
                    previous=state;
                }
                node.send({topic:name,payload:{state,received:!!line,at:Date.now()}});
                pollTimer=setTimeout(poll,2500);
            }
            deadline=setTimeout(()=>{link.reset();finish();},3500);
            link.send(config.home && name==="ZENTRAL" ? "Status":"Rackstatus",finish);
        }
        node.on("close",()=>{
            closed=true;
            clearTimeout(pollTimer);
            clearTimeout(deadline);
            link.close();
        });
        pollTimer=setTimeout(poll,250);
    }
    RED.nodes.registerType("kitchen-rack",Rack);
}

function register(RED) {
    registerRacks(RED);
    function Button(config) {
        RED.nodes.createNode(this,config);
        const node=this;
        const link=config.home ? homeLink(RED) : localLink();
        let last,active,deadline,closed=false;
        function offline() {
            last=null;
            node.status({fill:"red",shape:"ring",text:"Keine Bestätigung vom Pi"});
            node.send({payload:{online:false}});
        }
        function centerStatus(data) {
            if (data?.center!=="PICENTER" && data?.modus!=="Simulation") return offline();
            const ready=["ACTIVE","ERSATZ"].includes(data.modus) && Array.isArray(data.ist) && data.ist.length===7 &&
                data.ist.every(v=>typeof v==="boolean") && Array.isArray(data.namen) && data.namen.length===7;
            clearTimeout(deadline);
            deadline=setTimeout(offline,4500);
            last=ready && data.token ? {token:data.token,id:data.token===last?.token ? last.id:randomUUID()} : null;
            const lights=ready ? data.ist.map((on,i)=>({on,name:data.namen[i],channel:i+1})):undefined;
            const count=data.ist?.filter(Boolean).length;
            const status=ready ? "CH1–7 · "+count+"/7" : data.modus;
            node.status({fill:ready?"green":"yellow",shape:"dot",text:status});
            node.send({payload:{online:ready,mode:data.modus,id:last?.id,lights,count,di1:data.di1,
                presses:data.druecke,notice:data.fehler,rest:data.rest_ms==null ? null:Math.ceil(data.rest_ms/1000)}});
        }
        function publish(data) {
            const real=data.modus!=="Relais lesen";
            const count=data.soll.filter(Boolean).length;
            // Während des Hochzählens muss derselbe Taster sofort ausschalten können.
            const key=real?data.token:JSON.stringify([data.soll,data.rack]);
            const id=last?.key===key ? last.id : randomUUID();
            last={id,key,token:real?data.token:null};
            clearTimeout(deadline);
            deadline=setTimeout(offline,5500);
            const lights=data.soll.map((on,i)=>({on,name:data.namen[i],slot:layout[i][0],channel:layout[i][1]}));
            node.status({fill:real?"yellow":"blue",shape:"dot",text:(real?"Handbetrieb":"Lesen")+" · "+count+"/7"});
            node.send({payload:{online:true,real,id,count,lights,rack:data.rack,ack:data.quittung,
                seconds:data.modus==="Prüfstand"?Math.ceil(data.rest_ms/1000):null}});
        }
        // Ein Status kann schon unterwegs sein. Genau einen frischen Druck
        // nach dessen Antwort prüfen. Bei Verbindungsverlust immer verwerfen.
        function request(p,done) {
            const press=p.action==="press";
            if (closed || !Number.isSafeInteger(p.at) || Math.abs(Date.now()-p.at)>1200) return done();
            if (press && (!last || last.id!==p.id)) return done();
            if (active) {
                if (press && !active.press && !active.next) active.next={p,done};
                else done();
                return;
            }
            const text=config.home ? (press?"Licht "+last.token+" Gruppentaster":"Relaisstatus")
                : press ? (last.token?"Relaistaster "+last.token:"Relaistaster") : "Relaisstatus";
            if (press) last=null;
            const job=active={press,done};
            job.timer=setTimeout(()=>{link.reset();finish();},4000);
            function finish(line) {
                if (active!==job || closed) return;
                clearTimeout(job.timer);
                active=null;
                let data;
                try {data=JSON.parse(line);} catch {data=null;}
                if (config.home) centerStatus(data);
                else if (valid(data)) publish(data);
                else offline();
                done();
                if (job.next) {
                    if (last) request(job.next.p,job.next.done);
                    else job.next.done();
                }
            }
            link.send(text,finish);
        }
        node.on("input",(msg,send,done)=>{
            const p=msg.payload;
            if (!["status","press"].includes(p?.action)) return done();
            request(p,done);
        });
        node.on("close",()=>{
            closed=true;
            clearTimeout(deadline);
            clearTimeout(active?.timer);
            active?.done();
            active?.next?.done();
            link.close();
        });
    }
    RED.nodes.registerType("kitchen-button",Button);
}
module.exports=register;
module.exports.valid=valid;
module.exports.rackState=rackState;
