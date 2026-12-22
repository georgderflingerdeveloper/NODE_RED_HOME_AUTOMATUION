import test from 'node:test';
import assert from 'node:assert/strict';
const now=Date.now();

test('PIEAST übermittelt nur die Meldung, Fehlerklasse und den letzten DO15-Wechsel',async()=>{
    const {lightStatus}=await import('../nodes/dashboard-availability.cjs');
    const lastOk=new Date(now-300000).toISOString();
    const sample={boot:'intern',code:'manual',lastOk,received:new Date(now).toISOString(),message:'PIEAST manuell neu starten.'};
    assert.deepEqual(lightStatus(sample,now),{code:'manual',lastOk,message:sample.message});
    assert.equal(lightStatus({...sample,code:'ok'},now+89999).code,'ok');
    assert.equal(lightStatus({...sample,code:'ok'},now+90000).code,'offline');
    assert.equal(lightStatus({...sample,code:'fremd'},now).code,'unknown');
    assert.equal(lightStatus({...sample,received:'?'},now).code,'offline');
});
