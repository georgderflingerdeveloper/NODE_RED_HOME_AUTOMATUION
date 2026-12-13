import test from 'node:test';
import assert from 'node:assert/strict';
import {loungePairing} from '../nodes/alexa-lounge-pairing.cjs';

test('Wohnzimmer veröffentlicht die vorgesehenen Alexa-Geräte, beendet das Zeitfenster und schützt bestehende Kopplungen', async context => {
    context.mock.timers.enable({apis:['setTimeout','Date']});
    let starts=0, ends=0, paired=false, changed;
    const service={
        bridge:{events:{commissioning:{fabricsChanged:{on(fn){changed=fn;},off(){}}}}},
        paired:()=>paired, controllers:()=>paired ? [4996] : [],
        pair:async()=>({qrPairingCode:'test',manualPairingCode:'test'}),
        endPairing:async()=>{ends++;}, close:async()=>{}
    };
    const pairing=loungePairing({
        userDir:'/unused', command(){}, report:assert.fail, publish(){},
        async createBridge(dir,targets,command,options) {
            assert.deepEqual([...targets],[
                ['lounge','Wohnzimmerbeleuchtung'],['off-timer','Lichttimer'],['delay','Alle Lichter verzögert'],
                ['entry','Wintergarten'],['living-up','Galerie oben'],['gallery','Galerie Effekt'],
                ['preoff','Lichtvorwarnung'],['living-top','Licht Dreieck oben'],
                ['bath','Licht Bad'],['ante','Licht Vorhaus'],['wc','Licht Klo']
            ]);
            assert.equal(options.separateNetwork,true);
            assert.deepEqual(options.iface,['enp1s0','wlp2s0']);
            starts++;
            return service;
        }
    });
    try {
        await Promise.all([pairing.open(),pairing.open()]);
        assert.equal(starts,1);
        context.mock.timers.tick(5*60*1000);
        await pairing.end();
        assert.equal(ends,1);
        assert.equal(pairing.expires(),0);
        await pairing.open();
        paired=true;
        changed();
        assert.equal(pairing.expires(),0);
        await assert.rejects(pairing.open(),/bereits gekoppelt/);
    } finally {await pairing.close();}
});
