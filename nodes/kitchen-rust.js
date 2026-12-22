"use strict";

const {spawn} = require("node:child_process");
const {createInterface} = require("node:readline");
const {join} = require("node:path");
const {homedir} = require("node:os");
const {readFile} = require("node:fs/promises");
const source = join(homedir(), "Projekte", "RASPI_KITCHEN_CENTER", "src");
const files = ["licht.rs", "eaton.rs", "verbindung.rs", "main.rs"];

function command(payload) {
    if (typeof payload === "string" && payload.length && Buffer.byteLength(payload) <= 100
        && !/[\r\n\0]/.test(payload)) return payload;
    if (payload?.Command === "AllLightsOn") return "Alles ein";
    if (payload?.Command === "AllLightsOff") return "Alles aus";
    if (payload?.Command === "ScenarioApply" && ["Kochen","Abend","Hell"].includes(payload.ScenarioName))
        return payload.ScenarioName;
    if (Array.isArray(payload) && payload.length === 7 && payload.every(x => typeof x === "boolean"))
        return "Szene " + payload.map(Number).join("");
    return null;
}

function connect(viaLaptop) {
    const target = process.env.KITCHEN_PI_TARGET;
    if (target) {
        if (!/^[a-z_][a-z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target))
            throw Error("Ungültiges SSH-Ziel für ZENTRAL");
        return spawn("/usr/bin/ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
            "-oConnectTimeout=5", "-oServerAliveInterval=5", "-oServerAliveCountMax=2",
            target, "/usr/local/bin/raspi-kitchen-center", "--bruecke"], {stdio:["pipe","pipe","ignore"]});
    }
    const key = join(homedir(), ".ssh", "kitchen_link");
    const hosts = join(homedir(), ".ssh", "kitchen_hosts");
    // Beide Wege prüfen denselben hinterlegten Pi-Schlüssel.
    return spawn("/usr/bin/ssh", ["-T", "-i", key, "-oIdentitiesOnly=yes", "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes", "-oHostKeyAlias=kitchen-pi", "-oUserKnownHostsFile=" + hosts,
        "-oConnectTimeout=5", "-oServerAliveInterval=5", "-oServerAliveCountMax=2",
        "-p", viaLaptop ? "22176" : "22", viaLaptop ? "georg@127.0.0.1" : "georg@192.168.0.76"],
        {stdio:["pipe","pipe","ignore"]});
}

function register(RED) {
    const views = new Map();
    RED.httpAdmin.get("/kitchen-rust/:id/:file", RED.auth.needsPermission("flows.read"), async (req,res) => {
        const {id,file} = req.params;
        if (!views.has(id)) return res.sendStatus(404);
        res.set("Cache-Control","no-store");
        if (file === "status") return res.json(views.get(id));
        if (!files.includes(file)) return res.sendStatus(404);
        try {
            res.json({path:join(source,file), text:await readFile(join(source,file),"utf8")});
        } catch { res.sendStatus(404); }
    });

    function Kitchen(config) {
        RED.nodes.createNode(this,config);
        const node = this;
        let child, retry, closed = false, viaLaptop = false, ready = false;
        let last = "", lastMotion, lastButton, lastBadge;
        const pending = [];

        function offline() {
            if (ready) node.send([{topic:"kueche/status",payload:{online:false}},
                {topic:"kueche/bewegung",payload:null},{topic:"kueche/taster",payload:null}]);
            views.set(node.id,{online:false});
            node.status({fill:"red",shape:"ring",text:"Pi offline · keine Aufträge gepuffert"});
            ready=false;
            lastBadge=last=lastMotion=lastButton=undefined;
        }

        function request(text,done) {
            if (!child || pending.length >= 8) return done?.(new Error("Pi ausgelastet"));
            const timeout = setTimeout(()=>child?.kill(),ready ? 3000 : 12000);
            pending.push({done,timeout});
            child.stdin.write(text+"\n");
        }

        function receive(line) {
            let state;
            try { state=JSON.parse(line); } catch { child.kill(); return; }
            if (!pending.length || state?.modus !== "Simulation · Relais gesperrt" || state.soll?.length !== 7) {
                child.kill();
                return;
            }
            const {done,timeout}=pending.shift();
            clearTimeout(timeout);
            ready=true;
            const value={...state,online:true,weg:viaLaptop ? "über Laptop" : "direkt"};
            views.set(node.id,value);
            const bits=state.soll.map(Number).join("");
            const badge="SIM · "+bits+" · "+(state.di1===null?"Rack fehlt":"DI1 "+Number(state.di1)+" · DI2 "+Number(state.di2));
            if (badge!==lastBadge) node.status({fill:state.di1===null?"yellow":"green",shape:"dot",text:badge});
            lastBadge=badge;
            const summary=[bits,state.di1,state.di2,state.druecke,state.bewegungen,state.rack,state.zeile,state.rest_ms!==null].join("|");
            const signals = [
                done || last!==summary ? {topic:"kueche/status",payload:value} : null,
                lastMotion!==state.di2 ? {topic:"kueche/bewegung",payload:state.di2,anzahl:state.bewegungen} : null,
                lastButton!==state.di1 ? {topic:"kueche/taster",payload:state.di1,anzahl:state.druecke} : null
            ];
            if (signals.some(Boolean)) node.send(signals);
            last=summary;
            lastMotion=state.di2;
            lastButton=state.di1;
            done?.(state.ok ? undefined : new Error("Unbekannter Küchenbefehl"));
        }

        function start() {
            if (closed) return;
            child=connect(viaLaptop);
            child.stdin.on("error",()=>child?.kill());
            child.on("error",err=>node.warn(err.message));
            createInterface({input:child.stdout}).on("line",receive);
            child.once("close",()=>{
                child=null;
                for (const {done,timeout} of pending.splice(0)){
                    clearTimeout(timeout);
                    done?.(new Error("Verbindung unterbrochen, Ergebnis unbekannt"));
                }
                if (closed) return;
                offline();
                viaLaptop=!viaLaptop;
                retry=setTimeout(start,2000);
            });
            request("Status");
        }

        node.on("input",(msg,send,done)=>{
            const text=command(msg.payload);
            if (!text) return done(new Error("Küchenbefehl ungültig"));
            if (!ready) return done(new Error("Pi offline"));
            request(text,done);
        });
        const poll=setInterval(()=>{if (ready && !pending.length) request("Status");},1000);
        node.on("close",()=>{
            closed=true;
            clearInterval(poll);
            clearTimeout(retry);
            views.delete(node.id);
            child?.kill();
        });
        offline();
        start();
    }
    RED.nodes.registerType("kitchen-rust",Kitchen);
}
module.exports=register;
module.exports.command=command;
module.exports.connect=connect;
