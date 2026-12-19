"use strict";

const {execFile,spawn} = require("node:child_process");
const {existsSync, readFileSync} = require("node:fs");
const {join} = require("node:path");
const {homedir} = require("node:os");

// Der Browser sieht nur Kennung und Anzeigename. SSH-Ziele kommen ausschließlich
// vom Betreiber. Auf dem USB-Rechner ist kein zusätzlicher Netzwerkdienst nötig.
function loadHosts(userDir) {
    const hosts = new Map([
        ["home", {name:"Home-PC"}],
        ["laptop", {name:"Georgslaptop", target:"georg@192.168.0.131",
            key:join(homedir(),".ssh","id_ed25519_notebook_transfer")}]
    ]);
    const file = userDir && join(userDir,"io-tester-hosts.json");
    if (file && existsSync(file)) {
        for (const {id,name,target,key} of JSON.parse(readFileSync(file,"utf8"))) {
            if (hosts.has(id) || typeof id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(id) ||
                typeof name !== "string" || !name.trim() || name.length>48 ||
                typeof target !== "string" || !/^(?:[a-z_][a-z0-9_-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target) ||
                (key !== undefined && (typeof key !== "string" || !key.startsWith("/")))) {
                throw Error("Ungültiger Rechner in io-tester-hosts.json.");
            }
            hosts.set(id,{name,target,key});
        }
    }
    return hosts;
}

function invocation(hosts,hostId,pythonArgs,remoteCommand) {
    const host = hosts.get(hostId);
    if (!host) throw Error("USB-Rechner fehlt.");
    let command = "/usr/bin/python3";
    let args = pythonArgs;
    if (host.target) {
        command = "/usr/bin/ssh";
        args = ["-T","-oBatchMode=yes","-oStrictHostKeyChecking=yes","-oConnectTimeout=4",
            "-oClearAllForwardings=yes","-oForwardAgent=no",
            // Bei einem verschwundenen USB-Rechner die SSH-Verbindung
            // zeitnah freigeben. SSH-Pakete erneuern keinen Bedienauftrag.
            "-oServerAliveInterval=3","-oServerAliveCountMax=2"];
        if (host.key) args.push("-oIdentitiesOnly=yes","-i",host.key);
        args.push(host.target,remoteCommand);
    }
    return {command,args};
}

// Das Programm stammt ausschließlich aus den mitinstallierten Dateien.
// Nach dem Start enthält der Kanal nur noch JSON, keine Shell-Befehle.
function startManual(hosts,hostId) {
    const source = file=>readFileSync(join(__dirname,file),"utf8");
    const program = [
        "import types",
        "usb = types.ModuleType('xn300_usb')",
        "exec("+JSON.stringify(source("xn300_usb.py"))+",usb.__dict__)",
        source("xn300_manual.py"),
        "report(manual_main(usb))"
    ].join("\n");
    const size = Buffer.byteLength(program);
    const bootstrap = "import sys;exec(sys.stdin.buffer.read("+size+"))";
    const {command,args} = invocation(hosts,hostId,["-I","-B","-u","-c",bootstrap],
        "/usr/bin/python3 -I -B -u -c '"+bootstrap+"'");
    const child = spawn(command,args,{stdio:["pipe","pipe","ignore"]});
    child.stdin.on("error",()=>child.stdin.destroy());
    child.stdin.write(program);
    return child;
}

function createTransport(hosts = loadHosts()) {
    const helper = readFileSync(join(__dirname,"xn300_usb.py"),"utf8");
    return async function run(action, identity, signal, hostId = "home", options = {}) {
        const {command,args} = invocation(hosts,hostId,["-I","-B","-"],"/usr/bin/python3 -I -B -");
        // Identische Helferversion auf beiden Seiten. Keine Befehlsargumente
        // aus dem Dashboard in der entfernten Shell auswerten.
        const request = JSON.stringify({action,identity,...options});
        const input = "import json\nrequest = json.loads(" + JSON.stringify(request) + ")\n" + helper;
        return new Promise((resolve,reject)=>{
            const child = execFile(command,args,{signal,timeout:12000,maxBuffer:512*1024,encoding:"utf8"},
                (error,stdout)=>{
                    if (error) return reject(error);
                    try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
                });
            child.stdin.on("error",reject);
            child.stdin.end(input);
        });
    };
}

module.exports = {loadHosts,createTransport,startManual};
