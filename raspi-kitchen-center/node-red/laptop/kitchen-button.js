"use strict";
const net=require("node:net");
const fs=require("node:fs");
const {randomUUID}=require("node:crypto");
const {createInterface}=require("node:readline");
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

// Home-PC mit dem vorhandenen, auf die Pi-Brücke beschränkten Schlüssel.
function homeLink() {
    const {connect}=require("./kitchen-rust.js");
    let child,waiting,retry,closed=false,viaLaptop=false;
    function open() {
        child=connect(viaLaptop);
        const proc=child;
        proc.stdin.on("error",()=>proc.kill());
        proc.on("error",()=>proc.kill());
        createInterface({input:proc.stdout}).on("line",line=>{
            const callback=waiting;
            waiting=null;
            callback?.(line);
        });
        proc.once("close",()=>{
            child=null;
            const callback=waiting;
            waiting=null;
            callback?.();
            if (closed) return;
            viaLaptop=!viaLaptop;
            retry=setTimeout(open,1500);
        });
    }
    open();
    return {
        send(text,reply) {
            if (!child || child.killed || waiting) return reply();
            waiting=reply;
            child.stdin.write(text+"\n");
        },
        reset(){waiting=null;child?.kill();},
        close(){closed=true;clearTimeout(retry);this.reset();}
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
            : config.home ? homeLink() : localLink(monitor);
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
            link.send("Rackstatus",finish);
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
        const link=config.home ? homeLink() : localLink();
        let last,active,deadline,closed=false;
        function offline() {
            last=null;
            node.status({fill:"red",shape:"ring",text:"Keine Bestätigung vom Pi"});
            node.send({payload:{online:false}});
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
            const text=press ? (last.token?"Relaistaster "+last.token:"Relaistaster") : "Relaisstatus";
            if (press) last=null;
            const job=active={press,done};
            job.timer=setTimeout(()=>{link.reset();finish();},4000);
            function finish(line) {
                if (active!==job || closed) return;
                clearTimeout(job.timer);
                active=null;
                let data;
                try {data=JSON.parse(line);} catch {data=null;}
                if (valid(data)) publish(data);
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
