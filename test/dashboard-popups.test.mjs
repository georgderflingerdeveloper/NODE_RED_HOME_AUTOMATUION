import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {popupSettings} from "../nodes/dashboard-popups.cjs";
import {register} from "../nodes/troubleshoot.cjs";

test("Warn-Pop-ups lassen sich dauerhaft ausschalten, bestehende Fenster erhalten keine falsche Entwarnung",async t=>{
    const userDir=mkdtempSync(join(tmpdir(),"gh-popup-"));
    t.after(()=>rmSync(userDir,{recursive:true,force:true}));
    const store=popupSettings(userDir);
    assert.throws(()=>store.set("false"));
    store.set(false);
    assert.deepEqual(JSON.parse(readFileSync(join(userDir,"dashboard-popups.json"))),{enabled:false});
    const routes=new Map();
    register({settings:{userDir},httpNode:{get:(url,fn)=>routes.set(url,fn)}},()=>assert.fail("Kein Poll nötig"));
    let data;
    const res={set(){return this;},json(v){data=v;}};
    await routes.get("/home-automation/troubleshoot/signals")({},res);
    assert.equal(data.find(r=>r.key==="entry").issue,null);
    assert.ok(data.every(r=>r.issue===null));
    routes.get("/home-automation/troubleshoot/popups")({},res);
    assert.equal(data.enabled,false);
    store.set(true);
    assert.equal(popupSettings(userDir).enabled(),true);
});
