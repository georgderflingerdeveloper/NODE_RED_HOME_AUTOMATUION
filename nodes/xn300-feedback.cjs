"use strict";

// Für einen Schließer, dessen Kontakt einen Digitaleingang versorgt.
// Nur eine neue Messung nach der Sollwertänderung kann den Kontakt bestätigen.
function createFeedback({slot,channel,output,delay=1000}) {
    if (![1,2,5,6].includes(slot) || !Number.isInteger(channel) || channel<1 || channel>16 ||
        !Number.isInteger(output) || output<1 || output>4 ||
        !Number.isInteger(delay) || delay<100 || delay>30000) throw Error("Rückmeldung prüfen.");
    let desired,changed,previous,lastSequence;
    function reset() { desired=previous=lastSequence=changed=undefined; }
    function evaluate(sample) {
        if (sample.sequence<=lastSequence) return;
        lastSequence=sample.sequence;
        const expected=sample.io.outputs.find(m=>m.slot===3)?.values[output-1];
        const actual=sample.io.inputs.find(m=>m.slot===slot)?.values[channel-1];
        if (typeof expected!=="boolean" || typeof actual!=="boolean") throw Error("Rückmeldekanal fehlt.");
        let state;
        if (desired!==expected) {
            desired=expected;
            changed=sample.at;
            state="pending";
        } else if (actual===desired) {
            changed=undefined;
            state="match";
        } else {
            changed??=sample.at;
            state=sample.at-changed>=delay ? "mismatch" : "pending";
        }
        const key=[state,actual,desired].join("/");
        if (key===previous) return;
        previous=key;
        return {slot,channel,output,expected,actual,quality:state,
            payload:state==="pending"?null:state==="match",at:sample.at,sequence:sample.sequence};
    }
    return {reset,evaluate};
}

function registerFeedback(RED) {
    RED.nodes.registerType("xn300-feedback",function Feedback(config) {
        RED.nodes.createNode(this,config);
        const rack=RED.nodes.getNode(config.rack)?.connection;
        if (!rack) return this.status({fill:"red",shape:"ring",text:"Rackprofil prüfen"});
        const check=createFeedback({slot:Number(config.slot),channel:Number(config.channel),
            output:Number(config.output),delay:Number(config.delay)});
        const reset=()=>{
            check.reset();
            this.status({fill:"grey",shape:"ring",text:"Keine Messung"});
        };
        const observe=sample=>{
            let result;
            try { result=check.evaluate(sample); }
            catch (err) { this.status({fill:"red",shape:"ring",text:err.message}); return; }
            if (!result) return;
            const [fill,text]={pending:["yellow","Warte auf Kontakt"],match:["green","Soll = Ist"],
                mismatch:["red","Abweichung"]}[result.quality];
            this.status({fill,shape:"dot",text});
            this.send({...result,rack:config.rack,topic:"xn300/"+config.rack+"/feedback/do"+result.output});
        };
        rack.events.on("state",reset);
        rack.events.on("sample",observe);
        reset();
        this.on("close",()=>{rack.events.off("sample",observe);rack.events.off("state",reset);});
    });
}
module.exports={registerFeedback,createFeedback};
