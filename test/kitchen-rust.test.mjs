import test from "node:test";
import assert from "node:assert/strict";
import kitchen from "../nodes/kitchen-rust.js";
import fs from "node:fs";
const {command}=kitchen;
const flows=JSON.parse(fs.readFileSync(new URL("../flows.json",import.meta.url)));
test("Küchenbefehle und Szenen",()=>{
    assert.equal(command({Command:"AllLightsOn"}),"Alles ein");
    assert.equal(command({Command:"AllLightsOff",KeepScenario:false,ramp:false}),"Alles aus");
    assert.equal(command({Command:"ScenarioApply",ScenarioName:"Kochen"}),"Kochen");
    assert.equal(command([true,false,true,false,false,false,true]),"Szene 1010001");
    assert.equal(command("Küche oben aus"),"Küche oben aus");
});
test("Keine unvollständigen Bilder, Helligkeiten oder Mehrfachbefehle",()=>{
    for(const msg of [null,{},[],[1,2],Array(7).fill(1),{Command:"SetBrightness"},"Status\nAlles ein","A".repeat(101)])
        assert.equal(command(msg),null);
});
test("Alle Testtasten bleiben in der Küche und das bisherige Hauslicht bleibt verbunden",()=>{
    const buttons=flows.filter(n=>n.z==="kitchen_rust_flow" && n.type==="inject");
    assert.equal(buttons.length,20);
    for(const b of buttons){
        assert.deepEqual(b.wires,[["kitchen_rust_pi"]]);
        assert.equal(b.once,false);
    }
    const house=flows.find(n=>n.id==="house_kitchen_out");
    for(const id of ["house_kitchen_in","kitchen_rust_house"]) assert.ok(house.links.includes(id));
});
