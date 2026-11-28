import assert from 'node:assert/strict';
import test from 'node:test';
import {matcher,normalize} from '../nodes/dashboard-search.mjs';
const score=(query,label,context='')=>matcher(query)(normalize(label).split(' '),normalize(context).split(' '));

test('Menüsuche bewertet Schreibfehler, Wortteile und verwandte Begriffe in allen Bereichen',()=>{
    assert.ok(score('anlernen','Neuen Effekt lernen'));
    assert.ok(score('Anlernen','Fensterkontakt zuordnen'));
    assert.ok(score('warscheinlichkeiten','Regenrisiko'));
    assert.ok(score('Fensterkotnakt','Fensterkontakt zuordnen'));
    assert.ok(score('Kuche','Küche'));
    assert.ok(score('Leistungstrend','Leistungstrend')>score('Leistungstrend','Leistungstrends'));
    assert.ok(score('fenster wohnzimmer','Kontakt am Fenster','Wohnzimmer'));
    assert.equal(score('Fenster Wallbox','Ladeleistung','Wallbox'),0);
    assert.equal(score('Wo ist','Fensterkontakt'),0);
});
