import test from 'node:test';
import assert from 'node:assert/strict';
import trouble from '../nodes/troubleshoot.cjs';

test('Nur bestätigte aktuelle Raumprüfungen melden einen Fehler oder eine Entwarnung', () => {
    const valid = {state:'up', until:120};
    const checks = {host:valid, application:valid, io:valid};
    assert.equal(trouble.roomSignal(checks,100),false);
    for (const state of ['unknown','missing']) {
        assert.equal(trouble.roomSignal({...checks, io:{state, until:120}},100),null);
    }
    const io = {state:'down', detail:'Ausgang 4 fehlt', until:120};
    assert.equal(trouble.roomSignal({...checks,io},100),io.detail);
    assert.equal(trouble.roomSignal({...checks,io},120),null);
});

test('Parallele Dashboardabrufe teilen Raumproben und unterscheiden Ladevorgang, Gerätestörung und Cloud-Sperre', async () => {
    const routes = new Map();
    let state = 6, probes = 0;
    const context = {get:()=>({errorCode:'rate_limited'}),global:{get:()=>null}};
    const sources = {
        hmip_device_snapshot:{context:()=>context},
        datenbank_history_store:{latestWallboxStatus:()=>({observed_at:new Date().toISOString(),state,error_code:0})}
    };
    trouble.register({httpNode:{get:(path,callback)=>routes.set(path,callback)},nodes:{getNode:key=>sources[key]}},
        async () => { probes++; return {}; });
    const call = () => new Promise(resolve => {
        routes.get('/home-automation/troubleshoot/signals')({}, {set(){return this;},json:resolve});
    });
    const [first, second] = await Promise.all([call(),call()]);
    assert.deepEqual(first,second);
    assert.equal(probes,7);
    assert.equal(first.find(row=>row.key==='wallbox').issue,false);
    assert.equal(first.find(row=>row.key==='homematic').article,'hmip-limit');
    state = 7;
    assert.match((await call()).find(row=>row.key==='wallbox').issue,/Gerätestörung/);
});
