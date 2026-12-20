"use strict";

const {readFileSync,existsSync} = require("node:fs");
const {join} = require("node:path");
const {createDriver,release} = require("./xn300-driver.cjs");

function readProfile(userDir,name) {
    if (!name) return undefined;
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(name)) throw Error("Ungültiger Profilname.");
    const file = join(userDir,"xn300-usb",name+".json");
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file,"utf8"));
}

function register(RED) {
    function Xn300Usb(config) {
        RED.nodes.createNode(this,config);
        let driver, lastStatus, closing=false;
        const status = (fill,text)=>{
            if (lastStatus===text || closing) return;
            lastStatus = text;
            this.status({fill,shape:"dot",text});
        };
        function output(reply,msg={}) {
            if (reply.state==="fault") status("red","USB / I/O prüfen");
            else if (reply.state==="active") status("green","USB aktiv");
            else if (reply.state==="detected") status("blue",reply.modules.length+" Module");
            else if (["stopped","checkMode","offline"].includes(reply.state)) status("grey","USB inaktiv");
            const response = {...msg,topic:"xn300/"+reply.state,payload:reply};
            return reply.state==="fault" ? [null,response] : [response,null];
        }
        const publish = reply=>{ if (!closing) this.send(output(reply)); };
        try {
            driver = createDriver({
                location:config.location || undefined,
                profile:readProfile(RED.settings.userDir,config.profile),
                intervalMs:Number(config.intervalMs || 200),
                onSample:publish,onFault:publish
            });
            status("grey","USB · "+release.driverVersion);
        } catch {
            status("yellow","USB-Profil prüfen");
        }
        this.on("input",async (msg,send,done)=>{
            const command = msg.payload;
            let response;
            if (!driver || msg.retain || msg.dup || !command || typeof command!=="object") {
                response = {...release,state:"notice",ok:false,text:driver
                    ? "Aktuellen Auftrag als Objekt senden." : "USB-Profil prüfen."};
            } else {
                response = await driver.execute(command);
            }
            if (!closing) send(output(response,msg));
            done();
        });
        this.on("close",async (_removed,done)=>{
            closing=true;
            try {
                const end = await driver?.close();
                if (end?.ok===false) RED.log?.info("XN300 USB · "+end.text);
            } finally { done(); }
        });
    }
    RED.nodes.registerType("xn300-usb",Xn300Usb);
    require("./xn300-enroll.cjs").registerEnrollment(RED);
    require("./xn300-feedback.cjs").registerFeedback(RED);
    require("./xn300-channels.cjs").registerChannels(RED,readProfile,require("./xn300-driver.cjs").createRack);
}

module.exports = register;
