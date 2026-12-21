import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
const flow = JSON.parse(readFileSync(new URL("./Antwortzeiten.json",import.meta.url)));
const convert = new Function("msg",flow.find(n=>n.type==="function").func);
test("Trennt Racks und Meldungen, rechnet Mikrosekunden in Millisekunden um",()=>{
    const row={schema:1, rack:{serial:"TEST1"},timings:{read:{calls:2, failures:1, lastUs:2345, minUs:500, maxUs:2345, meanUs:1422.5}}};
    const payload=[row,{...row,rack:{serial:"TEST2"},sample:{error:{MissingModule:15}}}].map(r=>JSON.stringify(r)).join("\n");
    const [times,errors]=convert({payload});
    assert.equal(times.length,2);
    assert.equal(times[0].payload,2.345);
    assert.equal(times[0].meanMs,1.4225);
    assert.equal(times[0].failures,1);
    assert.equal(times[1].topic,"xn300/TEST2/ms/read");
    assert.equal(errors[0].payload.error.MissingModule,15);
});
test("Kein Messwert für fehlerhafte Eingangsdaten",()=>{
    const [times,errors]=convert({payload:{schema:1,timings:{usb:{}}}});
    assert.equal(times.length,0);
    assert.equal(errors.length,1);
});
