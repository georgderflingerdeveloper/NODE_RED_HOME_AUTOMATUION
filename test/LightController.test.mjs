import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const modulePath = process.env.LIGHT_CONTROLLER_FILE
    || new URL('../lib/functions/generated/LightController.js', import.meta.url).pathname;
const compatibilityPath = new URL(
    '../lib/functions/generated/LightControllerKitchen.js',
    import.meta.url,
).pathname;
const {
    LightController,
    LightControllerKitchen,
    createScenarios,
    normalizeDutyCyclePercent,
    LIGHT_COUNT,
    DEFAULT_INPUT_COUNT,
    DEFAULT_OUTPUT_COUNT,
    DEFAULT_HOLD_TIME_MS,
    DEFAULT_DOUBLE_CLICK_TIME_MS,
    DEFAULT_ULTRA_HOLD_TIME_MS,
} = require(modulePath);

function press(controller, at = 0, dutyCycle = 100, inputs = undefined) {
    return controller.process(inputs
        ? { Inputs: inputs, DutyCycle: dutyCycle }
        : { ButtonPressed: true, DutyCycle: dutyCycle }, at);
}

function release(controller, at = 100, dutyCycle = 100, inputs = undefined) {
    return controller.process(inputs
        ? { Inputs: inputs, DutyCycle: dutyCycle }
        : { ButtonPressed: false, DutyCycle: dutyCycle }, at);
}

function shortPress(controller, at = 0, dutyCycle = 100, inputIndex = 0) {
    const inputs = controller.inputCount > 1
        ? Array.from({ length: controller.inputCount }, (_, index) => index === inputIndex)
        : undefined;
    press(controller, at, dutyCycle, inputs);
    release(
        controller,
        at + 100,
        dutyCycle,
        inputs && Array(controller.inputCount).fill(false),
    );
    return controller.process(
        { Command: 'FlushPendingClick' },
        at + 100 + controller.doubleClickTimeMs,
    );
}

function shortPresses(controller, count, dutyCycle = 100) {
    let output = controller.getOutput();
    for (let index = 0; index < count; index += 1) {
        output = shortPress(controller, index * 500, dutyCycle);
    }
    return output;
}

test('01 - generische Klasse heißt LightController', () => {
    assert.equal(typeof LightController, 'function');
});

test('02 - bisheriger Klassenname bleibt als Alias verfügbar', () => {
    assert.equal(LightControllerKitchen, LightController);
});

test('03 - Standardwerte enthalten 500 ms Doppel-, 2000 ms Lang- und 4000 ms Ultralangdruck', () => {
    assert.equal(LIGHT_COUNT, 6);
    assert.equal(DEFAULT_OUTPUT_COUNT, 6);
    assert.equal(DEFAULT_INPUT_COUNT, 1);
    assert.equal(DEFAULT_HOLD_TIME_MS, 2000);
    assert.equal(DEFAULT_DOUBLE_CLICK_TIME_MS, 500);
    assert.equal(DEFAULT_ULTRA_HOLD_TIME_MS, 4000);
});

test('04 - ungültige Helligkeit fällt auf 100 Prozent zurück', () => {
    assert.equal(normalizeDutyCyclePercent('ungültig'), 100);
});

for (const [number, input, expected] of [
    ['05', -20, 0],
    ['06', 0, 0],
    ['07', 25, 25],
    ['08', 100, 100],
    ['09', 180, 100],
]) {
    test(`${number} - DutyCycle ${input} wird zu ${expected}`, () => {
        assert.equal(normalizeDutyCyclePercent(input), expected);
    });
}

test('10 - Standardszenarien entsprechen weiterhin der alten Küchenfolge', () => {
    assert.deepEqual(createScenarios(3), [[0], [1], [2], [0, 1], [0, 1, 2]]);
});

test('11 - sechs Ausgänge erzeugen weiterhin elf Standardszenarien', () => {
    assert.equal(createScenarios().length, 11);
});

test('12 - Ausgangszahl 0 wird kompatibel auf 1 begrenzt', () => {
    assert.deepEqual(createScenarios(0), [[0]]);
});

test('13 - Instanzname ist unabhängig vom Klassennamen', () => {
    assert.equal(new LightController({ instanceName: 'Kitchen' }).instanceName, 'Kitchen');
});

test('14 - Standardinstanz startet ausgeschaltet', () => {
    const output = new LightController().getOutput();
    assert.equal(output.ScenarioIndex, -1);
    assert.deepEqual(output.LedOutput, [0, 0, 0, 0, 0, 0]);
});

test('15 - outputCount konfiguriert die Zahl der Lichtausgänge', () => {
    assert.equal(new LightController({ outputCount: 4 }).getOutput().LedOutput.length, 4);
});

test('16 - lightCount bleibt als kompatibler Optionsname erhalten', () => {
    assert.equal(new LightController({ lightCount: 5 }).outputCount, 5);
});

test('17 - inputCount konfiguriert die Zahl der Eingänge', () => {
    const controller = new LightController({ inputCount: 4 });
    assert.equal(controller.inputCount, 4);
    assert.deepEqual(controller.getOutput().Inputs, [false, false, false, false]);
});

test('18 - inputCount 0 wird sicher auf einen Eingang begrenzt', () => {
    assert.equal(new LightController({ inputCount: 0 }).inputCount, 1);
});

test('19 - nicht ganzzahlige Eingangszahl wird abgewiesen', () => {
    assert.throws(() => new LightController({ inputCount: 1.5 }), TypeError);
});

test('20 - holdTimeMs bleibt konfigurierbar', () => {
    assert.equal(new LightController({ holdTimeMs: 3500 }).holdTimeMs, 3500);
});

test('21 - holdTimeMs 0 wird kompatibel auf 1 ms begrenzt', () => {
    assert.equal(new LightController({ holdTimeMs: 0 }).holdTimeMs, 1);
});

test('22 - alter ButtonPressed-Eingang schaltet weiterhin weiter', () => {
    const output = shortPress(new LightController({ instanceName: 'Kitchen' }));
    assert.equal(output.Event, 'scenario_changed');
    assert.deepEqual(output.ActiveLights, [0]);
});

test('23 - nur boolesches true gilt als gedrückt', () => {
    const output = new LightController().process({ ButtonPressed: 1 }, 0);
    assert.equal(output.ButtonPressed, false);
});

test('24 - Schaltfolge läuft nach den Einzellichtern ohne automatisches Festhalten weiter', () => {
    const controller = new LightController({ outputCount: 2 });
    const group = shortPresses(controller, 3);
    assert.deepEqual(group.ActiveLights, [0, 1]);
    assert.equal(group.OperatingMode, 'normal');
    const wrapped = shortPress(controller, 2000);
    assert.equal(wrapped.ScenarioIndex, 0);
    assert.deepEqual(wrapped.ActiveLights, [0]);
});

test('25 - DutyCycle skaliert das aktive Szenario', () => {
    assert.deepEqual(shortPress(new LightController(), 0, 50).LedOutput, [0.5, 0, 0, 0, 0, 0]);
});

test('26 - DutyCycle kann ohne Szenariowechsel geändert werden', () => {
    const controller = new LightController();
    shortPress(controller);
    const output = controller.process({ ButtonPressed: false, DutyCycle: 20 }, 500);
    assert.deepEqual(output.LedOutput, [0.2, 0, 0, 0, 0, 0]);
});

test('27 - langer Tastendruck speichert das Szenario', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'save' }] });
    shortPress(controller, 0, 60);
    press(controller, 1000, 60);
    const output = release(controller, 3000, 60);
    assert.equal(output.Event, 'scenario_saved');
    assert.equal(output.ScenarioSaved, true);
    assert.deepEqual(output.SavedScenario.ledOutput, [0.6, 0, 0, 0, 0, 0]);
});

test('28 - Halten bei zwei Sekunden führt vor dem Loslassen keine Aktion aus', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'save' }] });
    shortPress(controller);
    press(controller, 1000);
    const held = press(controller, 3000);
    assert.equal(held.Event, 'none');
    const output = release(controller, 3100);
    assert.equal(output.Event, 'scenario_saved');
    assert.equal(output.ScenarioSaved, true);
});

test('29 - dynamisches Array-Szenario bestimmt aktive Ausgänge', () => {
    const controller = new LightController({ outputCount: 4, scenarios: [[1, 3]] });
    assert.deepEqual(shortPress(controller).LedOutput, [0, 1, 0, 1]);
});

test('30 - dynamisches Objekt-Szenario besitzt ID und Namen', () => {
    const controller = new LightController({
        scenarios: [{ id: 'work', name: 'Arbeitslicht', activeLights: [0, 2] }],
    });
    const output = shortPress(controller);
    assert.equal(output.ScenarioId, 'work');
    assert.equal(output.ScenarioName, 'Arbeitslicht');
});

test('31 - Szenario kann individuelle Ausgangshelligkeiten enthalten', () => {
    const controller = new LightController({
        outputCount: 3,
        scenarios: [{ id: 'evening', outputs: [1, 0.4, 0.1] }],
    });
    assert.deepEqual(shortPress(controller, 0, 50).LedOutput, [0.5, 0.2, 0.05]);
});

test('32 - fehlende Ausgangswerte werden mit 0 ergänzt', () => {
    const controller = new LightController({ outputCount: 3, scenarios: [{ outputs: [1] }] });
    assert.deepEqual(shortPress(controller).LedOutput, [1, 0, 0]);
});

test('33 - zu viele Szenarioausgänge werden abgewiesen', () => {
    assert.throws(() => new LightController({ outputCount: 2, scenarios: [{ outputs: [1, 0, 1] }] }), RangeError);
});

test('34 - Ausgangshelligkeit außerhalb 0 bis 1 wird abgewiesen', () => {
    assert.throws(() => new LightController({ scenarios: [{ outputs: [1.1] }] }), RangeError);
});

test('35 - ungültiger Ausgangsindex wird abgewiesen', () => {
    assert.throws(() => new LightController({ outputCount: 2, scenarios: [[2]] }), RangeError);
});

test('36 - doppelte Szenario-IDs werden abgewiesen', () => {
    assert.throws(() => new LightController({ scenarios: [{ id: 'same' }, { id: 'same' }] }), RangeError);
});

test('37 - leere externe Szenarioliste stellt die bedienbare Grundfolge wieder her', () => {
    const controller = new LightController({ scenarios: [] });
    assert.equal(controller.getOutput().ScenarioCount, 11);
    assert.deepEqual(shortPress(controller).ActiveLights, [0]);
});

test('38 - setScenarios ersetzt Szenarien zur Laufzeit', () => {
    const controller = new LightController();
    controller.setScenarios([{ id: 'night', activeLights: [5] }]);
    const output = shortPress(controller);
    assert.equal(output.ScenarioCount, 1);
    assert.deepEqual(output.ActiveLights, [5]);
});

test('39 - configure erhält ein Szenario mit gleicher ID', () => {
    const controller = new LightController({ scenarios: [{ id: 'a' }, { id: 'b', activeLights: [1] }] });
    shortPresses(controller, 2);
    const output = controller.configure({ scenarios: [{ id: 'b', activeLights: [2] }] });
    assert.equal(output.ScenarioId, 'b');
    assert.deepEqual(output.ActiveLights, [2]);
});

test('40 - configure schaltet sicher aus, wenn die aktive ID entfällt', () => {
    const controller = new LightController({ scenarios: [{ id: 'a', activeLights: [0] }] });
    shortPress(controller);
    assert.equal(controller.configure({ scenarios: [{ id: 'b', activeLights: [1] }] }).ScenarioIndex, -1);
});

test('41 - Configuration kann über process geändert werden', () => {
    const controller = new LightController();
    const output = controller.process({
        Command: 'configure',
        Configuration: { inputCount: 2, outputCount: 2, scenarios: [[0], [1]] },
    });
    assert.equal(output.Event, 'configuration_changed');
    assert.equal(output.InputCount, 2);
    assert.equal(output.OutputCount, 2);
});

test('42 - Konfigurationsversion steigt bei jeder Änderung', () => {
    const controller = new LightController();
    const before = controller.configurationVersion;
    controller.configure({ holdTimeMs: 3000 });
    assert.equal(controller.configurationVersion, before + 1);
});

test('43 - zweiter Eingang kann ein Szenario direkt auswählen', () => {
    const controller = new LightController({
        inputCount: 2,
        scenarios: [{ id: 'work', activeLights: [0] }, { id: 'night', activeLights: [1] }],
        inputBindings: [{ shortAction: 'next' }, { shortAction: { type: 'select', scenarioId: 'night' } }],
    });
    const output = shortPress(controller, 0, 100, 1);
    assert.equal(output.Event, 'scenario_selected');
    assert.equal(output.ScenarioId, 'night');
});

test('44 - Eingang kann alle Lichter ausschalten', () => {
    const controller = new LightController({
        inputCount: 2,
        inputBindings: [{ shortAction: 'next' }, { shortAction: 'off' }],
    });
    shortPress(controller, 0, 100, 0);
    assert.equal(shortPress(controller, 500, 100, 1).Event, 'lights_off');
    assert.deepEqual(controller.getLedOutput(), [0, 0, 0, 0, 0, 0]);
});

test('45 - Eingang kann rückwärts durch Szenarien schalten', () => {
    const controller = new LightController({ inputBindings: [{ shortAction: 'previous' }] });
    const output = shortPress(controller);
    assert.equal(output.ScenarioIndex, 10);
});

test('46 - Aktion none verändert kein Szenario', () => {
    const controller = new LightController({ inputBindings: [{ shortAction: 'none' }] });
    assert.equal(shortPress(controller).ScenarioIndex, -1);
});

test('47 - ungültige Aktionsart fällt sichtbar auf bedienbares Weiterschalten zurück', () => {
    const controller = new LightController({ inputBindings: [{ shortAction: 'unknown' }] });
    press(controller);
    release(controller);
    const recovered = controller.process({ Command: 'FlushPendingClick' }, 600);
    assert.equal(recovered.Event, 'input_action_recovered');
    assert.deepEqual(recovered.ActiveLights, [0]);
    assert.equal(recovered.ButtonPressed, false);
    assert.deepEqual(shortPress(controller, 1000).ActiveLights, [1]);
});

test('48 - mehrere Eingänge werden getrennt ausgewertet', () => {
    const controller = new LightController({ inputCount: 2 });
    press(controller, 0, 100, [true, true]);
    release(controller, 100, 100, [false, false]);
    const output = controller.process({ Command: 'FlushPendingClick' }, 600);
    assert.equal(output.Events.length, 2);
    assert.equal(output.ScenarioIndex, 1);
});

test('49 - inputBindings dürfen inputCount nicht überschreiten', () => {
    assert.throws(() => new LightController({ inputCount: 1, inputBindings: [{}, {}] }), RangeError);
});

test('50 - getConfiguration liefert veränderungssichere Kopien', () => {
    const controller = new LightController({ scenarios: [{ id: 'safe', outputs: [1] }] });
    const configuration = controller.getConfiguration();
    configuration.scenarios[0].outputs[0] = 0;
    assert.equal(controller.getConfiguration().scenarios[0].outputs[0], 1);
});

test('51 - SavedScenario liefert veränderungssichere Arrays', () => {
    const controller = new LightController();
    shortPress(controller);
    controller.saveCurrentScenario(0);
    const output = controller.getOutput();
    output.SavedScenario.ledOutput[0] = 999;
    assert.equal(controller.getOutput().SavedScenario.ledOutput[0], 1);
});

test('52 - restoreScenario akzeptiert die stabile Szenario-ID', () => {
    const controller = new LightController({ scenarios: [{ id: 'work', activeLights: [2] }] });
    const output = controller.restoreScenario({ scenarioId: 'work', dutyCyclePercent: 40 });
    assert.deepEqual(output.LedOutput, [0, 0, 0.4, 0, 0, 0]);
});

test('53 - restoreScenario akzeptiert weiterhin den alten Szenarioindex', () => {
    const controller = new LightController();
    assert.equal(controller.restoreScenario({ scenarioIndex: 2 }).ScenarioIndex, 2);
});

test('54 - reset erhält die Konfiguration und löscht nur den Zustand', () => {
    const controller = new LightController({ inputCount: 2, outputCount: 3, scenarios: [[2]] });
    shortPress(controller);
    const output = controller.reset();
    assert.equal(output.InputCount, 2);
    assert.equal(output.OutputCount, 3);
    assert.equal(output.ScenarioIndex, -1);
});

test('55 - alte LightControllerKitchen-Datei lädt das generische Modul', () => {
    const compatibilityModule = require(compatibilityPath);
    assert.equal(compatibilityModule.LightController, LightController);
    assert.equal(compatibilityModule.LightControllerKitchen, LightController);
});

test('56 - Langdruck schaltet ein aktives Szenario aus', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'toggle-next' }] });
    shortPress(controller);
    press(controller, 1000);
    const output = release(controller, 3000);
    assert.equal(output.Event, 'lights_off');
    assert.equal(output.ScenarioIndex, -1);
    assert.deepEqual(output.LedOutput, [0, 0, 0, 0, 0, 0]);
});

test('57 - nächster Langdruck aktiviert das folgende Szenario', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'toggle-next' }] });
    shortPress(controller);
    press(controller, 1000);
    release(controller, 3000);
    press(controller, 4000);
    const output = release(controller, 6000);
    assert.equal(output.Event, 'scenario_changed');
    assert.equal(output.ScenarioIndex, 1);
    assert.deepEqual(output.ActiveLights, [1]);
});

test('58 - Langdruck aus dem Startzustand aktiviert das erste Szenario', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'toggle-next' }] });
    press(controller, 0);
    const output = release(controller, 2000);
    assert.equal(output.ScenarioIndex, 0);
    assert.deepEqual(output.ActiveLights, [0]);
});

test('59 - Halten ab zwei Sekunden löst die Langdruckaktion noch nicht vorzeitig aus', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'toggle-next' }] });
    shortPress(controller);
    press(controller, 1000);
    const output = press(controller, 3000);
    assert.equal(output.Event, 'none');
    assert.equal(output.ScenarioIndex, 0);
});

test('60 - Loslassen zwischen zwei und vier Sekunden löst toggle-next genau einmal aus', () => {
    const controller = new LightController({ inputBindings: [{ longAction: 'toggle-next' }] });
    shortPress(controller);
    press(controller, 1000);
    const output = release(controller, 3100);
    assert.equal(output.Event, 'lights_off');
    assert.equal(output.ScenarioIndex, -1);
    assert.equal(release(controller, 3200).Event, 'none');
});

test('61 - Command AllLightsOn aktiviert alle konfigurierten Ausgänge', () => {
    const controller = new LightController({ outputCount: 4 });
    const output = controller.process({ Command: 'AllLightsOn', DutyCycle: 60 });
    assert.equal(output.Event, 'all_lights_on');
    assert.equal(output.AllLightsOverride, true);
    assert.deepEqual(output.ActiveLights, [0, 1, 2, 3]);
    assert.deepEqual(output.LedOutput, [0.6, 0.6, 0.6, 0.6]);
});

test('62 - Command AllLightsOff schaltet alle Ausgänge aus', () => {
    const controller = new LightController({ outputCount: 3 });
    controller.process({ Command: 'AllLightsOn' });
    const output = controller.process({ Command: 'AllLightsOff' });
    assert.equal(output.Event, 'all_lights_off');
    assert.equal(output.AllLightsOverride, false);
    assert.deepEqual(output.LedOutput, [0, 0, 0]);
});

test('63 - Langdruck nach AllLightsOn schaltet alle Ausgänge aus', () => {
    const controller = new LightController({
        outputCount: 2,
        inputBindings: [{ longAction: 'toggle-next' }],
    });
    controller.process({ Command: 'AllLightsOn' });
    press(controller, 0);
    const output = release(controller, 2000);
    assert.equal(output.Event, 'lights_off');
    assert.deepEqual(output.LedOutput, [0, 0]);
});

test('64 - weiterer Langdruck nach AllLightsOn und Aus aktiviert ein Szenario', () => {
    const controller = new LightController({
        outputCount: 2,
        inputBindings: [{ longAction: 'toggle-next' }],
    });
    controller.process({ Command: 'AllLightsOn' });
    press(controller, 0);
    release(controller, 2000);
    press(controller, 3000);
    const output = release(controller, 5000);
    assert.equal(output.Event, 'scenario_changed');
    assert.equal(output.ScenarioIndex, 0);
    assert.deepEqual(output.ActiveLights, [0]);
});

test('65 - AllLightsOn ohne DutyCycle behält die zuletzt gesetzte Helligkeit', () => {
    const controller = new LightController({ outputCount: 2 });
    controller.process({ ButtonPressed: false, DutyCycle: 35 });
    const output = controller.process({ Command: 'AllLightsOn' });
    assert.deepEqual(output.LedOutput, [0.35, 0.35]);
});

test('66 - LED-Status benennt jeden Ausgang verständlich', () => {
    const output = new LightController({ outputCount: 3 }).getOutput();
    assert.deepEqual(output.LedStatus, ['1=Off', '2=Off', '3=Off']);
    assert.equal(output.LedStatusText, '1=Off, 2=Off, 3=Off');
});

test('67 - SaveScenario übernimmt benannte Prozentwerte und zeigt den tatsächlichen LED-Status', () => {
    const controller = new LightController({ outputCount: 6, scenarios: [] });
    const output = controller.process({
        Command: 'SaveScenario',
        ScenarioName: 'Dinner',
        ScenarioProperties: { 1: 50, 2: 100, 6: 70 },
        DutyCycle: 70,
    }, 1000);
    assert.equal(output.Event, 'scenario_saved');
    assert.equal(output.ScenarioName, 'Dinner');
    assert.deepEqual(output.ScenarioProperties, { 1: 50, 2: 100, 6: 70 });
    assert.equal(output.LedStatusText, '1=On[35%], 2=On[70%], 3=Off, 4=Off, 5=Off, 6=On[49%]');
    assert.equal(output.ScenariosChanged, true);
});

test('68 - ListScenarios liefert Namen und Eigenschaften', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [] });
    controller.process({ Command: 'AddScenario', ScenarioName: 'Lesen', ScenarioProperties: { 2: 40 } });
    const output = controller.process({ Command: 'ListScenarios' });
    assert.equal(output.Event, 'scenarios_listed');
    assert.deepEqual(output.ScenarioList.filter((scenario) => scenario.ScenarioType === 'user'), [{
        ScenarioName: 'Lesen',
        ScenarioId: 'lesen',
        ScenarioType: 'user',
        ScenarioProperties: { 2: 40 },
    }]);
    assert.equal(output.ScenariosChanged, false);
});

test('69 - SaveScenario aktualisiert immer passend zum eindeutigen Namen', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [] });
    controller.process({ Command: 'SaveScenario', ScenarioName: 'Abend', ScenarioProperties: { 1: 30 } });
    const output = controller.process({ Command: 'SaveScenario', ScenarioName: 'abend', ScenarioProperties: { 2: 80 } });
    assert.equal(output.ScenarioList.filter((scenario) => scenario.ScenarioType === 'user').length, 1);
    assert.equal(output.ScenarioName, 'abend');
    assert.deepEqual(output.ScenarioProperties, { 2: 80 });
});

test('70 - AddScenario verweigert doppelte Namen unabhängig von Großschreibung', () => {
    const controller = new LightController({ scenarios: [] });
    controller.process({ Command: 'AddScenario', ScenarioName: 'Arbeit', ScenarioProperties: { 1: 100 } });
    assert.throws(() => controller.process({
        Command: 'AddScenario',
        ScenarioName: 'arbeit',
        ScenarioProperties: { 2: 100 },
    }), /existiert bereits/);
});

test('71 - DeleteScenario löscht ausschließlich das benannte Szenario', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [] });
    controller.process({ Command: 'AddScenario', ScenarioName: 'A', ScenarioProperties: { 1: 100 } });
    controller.process({ Command: 'AddScenario', ScenarioName: 'B', ScenarioProperties: { 2: 100 } });
    const output = controller.process({ Command: 'DeleteScenario', ScenarioName: 'a' });
    assert.equal(output.Event, 'scenario_deleted');
    assert.deepEqual(output.ScenarioList
        .filter((scenario) => scenario.ScenarioType === 'user')
        .map((scenario) => scenario.ScenarioName), ['B']);
});

test('72 - DeleteScenario meldet einen unbekannten Namen sichtbar', () => {
    const controller = new LightController({ scenarios: [] });
    assert.throws(
        () => controller.process({ Command: 'DeleteScenario', ScenarioName: 'Fehlt' }),
        /nicht gefunden/,
    );
});

test('73 - ClearAllScenarios löscht eigene Szenarien und stellt die Grundfolge wieder her', () => {
    const controller = new LightController();
    controller.process({
        Command: 'AddScenario', ScenarioName: 'Eigene Szene', ScenarioProperties: { 3: 70 },
    });
    shortPress(controller);
    const output = controller.process({ Command: 'ClearAllScenarios' });
    assert.equal(output.Event, 'scenarios_cleared');
    assert.equal(output.ScenarioCount, 11);
    assert.ok(output.ScenarioList.every((scenario) => scenario.ScenarioType === 'system'));
    assert.equal(output.ScenarioIndex, -1);
    assert.deepEqual(output.LedOutput, [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(shortPress(controller, 1000).ActiveLights, [0]);
});

test('74 - Schalten nach leerer externer Szenarioliste aktiviert wieder LED 1', () => {
    const controller = new LightController({ scenarios: [] });
    const output = shortPress(controller);
    assert.equal(output.ScenarioIndex, 0);
    assert.deepEqual(output.LedOutput, [1, 0, 0, 0, 0, 0]);
});

test('75 - ScenarioProperties prüft die einsbasierten Ausgangsnummern', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [] });
    assert.throws(() => controller.process({
        Command: 'SaveScenario', ScenarioName: 'Falsch', ScenarioProperties: { 3: 50 },
    }), /ungültigen Ausgang/);
});

test('76 - ScenarioProperties prüft Prozentwerte von 0 bis 100', () => {
    const controller = new LightController({ scenarios: [] });
    assert.throws(() => controller.process({
        Command: 'SaveScenario', ScenarioName: 'Falsch', ScenarioProperties: { 1: 101 },
    }), /zwischen 0 und 100/);
});

test('77 - Szenario-Commands benötigen einen nichtleeren Namen', () => {
    const controller = new LightController({ scenarios: [] });
    assert.throws(() => controller.process({
        Command: 'AddScenario', ScenarioName: ' ', ScenarioProperties: { 1: 50 },
    }), /darf nicht leer sein/);
});

test('78 - AddScenario benötigt explizite ScenarioProperties', () => {
    const controller = new LightController({ scenarios: [] });
    assert.throws(
        () => controller.process({ Command: 'AddScenario', ScenarioName: 'Leer' }),
        /benötigt ScenarioProperties/,
    );
});

test('79 - SaveScenario kann das aktive Szenario unter neuem Namen kopieren', () => {
    const controller = new LightController({ scenarios: [{ id: 'work', name: 'Arbeit', outputs: [0.5] }] });
    shortPress(controller);
    const output = controller.process({ Command: 'SaveScenario', ScenarioName: 'Kopie' });
    assert.equal(output.ScenarioCount, 2);
    assert.deepEqual(output.ScenarioProperties, { 1: 50 });
});

test('80 - getConfiguration enthält die per Command gespeicherten Szenarien', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [] });
    controller.process({ Command: 'SaveScenario', ScenarioName: 'Persistiert', ScenarioProperties: { 2: 75 } });
    const restored = new LightController(controller.getConfiguration());
    assert.deepEqual(restored.process({ Command: 'ListScenarios' }).ScenarioList
        .filter((scenario) => scenario.ScenarioType === 'user'), [{
        ScenarioName: 'Persistiert',
        ScenarioId: 'persistiert',
        ScenarioType: 'user',
        ScenarioProperties: { 2: 75 },
    }]);
});

test('81 - konfigurierte Szenario-Namen müssen eindeutig sein', () => {
    assert.throws(() => new LightController({ scenarios: [
        { id: 'a', name: 'Abend', outputs: [1] },
        { id: 'b', name: 'abend', outputs: [0] },
    ] }), /Namen müssen eindeutig/);
});

test('82 - SelectScenario aktiviert ein gespeichertes Szenario ausschließlich über seinen Namen', () => {
    const controller = new LightController({ outputCount: 3, scenarios: [
        { id: 'work', name: 'Arbeit', outputs: [1, 0, 0] },
        { id: 'dinner', name: 'Dinner', outputs: [0.5, 1, 0.7] },
    ] });
    const versionBefore = controller.configurationVersion;
    const output = controller.process({ Command: 'SelectScenario', ScenarioName: 'dinner' });
    assert.equal(output.Event, 'scenario_selected');
    assert.equal(output.ScenarioName, 'Dinner');
    assert.deepEqual(output.ScenarioProperties, { 1: 50, 2: 100, 3: 70 });
    assert.equal(output.ScenariosChanged, false);
    assert.equal(output.ConfigurationVersion, versionBefore);
});

test('83 - SelectScenario meldet einen unbekannten Namen sichtbar', () => {
    const controller = new LightController({ scenarios: [] });
    const missing = controller.process({ Command: 'SelectScenario', ScenarioName: 'Fehlt' });
    assert.equal(missing.Event, 'scenario_not_found');
    assert.match(missing.CommandResult, /nicht gefunden/);
    assert.deepEqual(shortPress(controller).ActiveLights, [0]);
});

test('84 - SelectScenario öffnet den persistenten Szenariomodus', () => {
    const controller = new LightController({ scenarios: [
        { id: 'normal', name: 'Normal', outputs: [1, 0] },
        { id: 'dinner', name: 'Dinner', outputs: [0.5, 1] },
    ] });
    shortPress(controller);
    const output = controller.process({ Command: 'SelectScenario', ScenarioName: 'Dinner' });
    assert.equal(output.OperatingMode, 'scenario');
    assert.equal(output.PersistentStateChanged, true);
    assert.deepEqual(output.LedOutput.slice(0, 2), [0.5, 1]);
});

test('85 - erster kurzer Klick wartet ohne unerwünschte Schaltaktion', () => {
    const controller = new LightController({ scenarios: [
        { id: 'dinner', name: 'Dinner', outputs: [1] },
    ] });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Dinner' });
    press(controller, 0);
    const output = release(controller, 100);
    assert.equal(output.Event, 'short_press_pending');
    assert.equal(output.ClickFlushAt, 600);
    assert.equal(output.ModeOutputEnabled, true);
    assert.deepEqual(output.ActiveLights, [0]);
});

test('86 - einzelner Klick schaltet das ausgewählte Szenario nach 500 ms persistent aus', () => {
    const controller = new LightController({ scenarios: [
        { id: 'dinner', name: 'Dinner', outputs: [1] },
    ] });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Dinner' });
    press(controller, 0);
    release(controller, 100);
    const output = controller.process({ Command: 'FlushPendingClick' }, 600);
    assert.equal(output.Event, 'scenario_toggled_off');
    assert.equal(output.ModeOutputEnabled, false);
    assert.equal(output.PersistentStateChanged, true);
});

test('87 - Doppelklick wählt das nächste Szenario ohne vorherige Einzelklickwirkung', () => {
    const controller = new LightController({ scenarios: [
        { id: 'one', name: 'Eins', outputs: [1, 0] },
        { id: 'two', name: 'Zwei', outputs: [0, 1] },
    ] });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Eins' });
    press(controller, 0);
    const firstRelease = release(controller, 100);
    press(controller, 300);
    const secondRelease = release(controller, 400);
    assert.equal(firstRelease.ModeOutputEnabled, true);
    assert.equal(secondRelease.Event, 'scenario_double_selected');
    assert.equal(secondRelease.ScenarioName, 'Zwei');
    assert.deepEqual(secondRelease.ActiveLights, [1]);
    assert.equal(secondRelease.ClickFlushAt, null);
});

test('88 - wiederholte Doppelklicks durchlaufen die Szenarien zyklisch', () => {
    const controller = new LightController({ scenarios: [
        { id: 'one', name: 'Eins', outputs: [1, 0] },
        { id: 'two', name: 'Zwei', outputs: [0, 1] },
    ] });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Eins' });
    press(controller, 0); release(controller, 50); press(controller, 200); release(controller, 250);
    press(controller, 1000); release(controller, 1050); press(controller, 1200);
    const output = release(controller, 1250);
    assert.equal(output.ScenarioName, 'Eins');
});

test('89 - Langdruck verlässt den Szenariomodus und stellt den Normalbetrieb wieder her', () => {
    const controller = new LightController({ scenarios: [
        { id: 'normal', name: 'Normal', outputs: [1, 0] },
        { id: 'dinner', name: 'Dinner', outputs: [0, 1] },
    ] });
    shortPress(controller);
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Dinner' });
    press(controller, 1000);
    const output = release(controller, 3000);
    assert.equal(output.Event, 'scenario_mode_exited');
    assert.equal(output.OperatingMode, 'normal');
    assert.equal(output.ScenarioName, 'Normal');
});

test('90 - Langdruck im Normalbetrieb hält das komplette aktuelle Szenario fest', () => {
    const controller = new LightController();
    shortPress(controller);
    press(controller, 1000);
    const output = release(controller, 3000);
    assert.equal(output.Event, 'scenario_mode_entered');
    assert.equal(output.OperatingMode, 'scenario');
    assert.equal(output.ManualLightNumber, null);
    assert.deepEqual(output.ActiveLights, [0]);
});

test('91 - festgehaltener Ein-Aus-Zustand und Szenariomodus überleben eine neue Instanz', () => {
    const controller = new LightController();
    shortPress(controller);
    press(controller, 1000); press(controller, 3000); release(controller, 3100);
    shortPress(controller, 4000);
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.equal(restored.OperatingMode, 'scenario');
    assert.equal(restored.ScenarioIndex, 0);
    assert.equal(restored.ModeOutputEnabled, false);
});

test('92 - ausgeschalteter Szenariomodus überlebt eine neue Instanz', () => {
    const controller = new LightController({ scenarios: [
        { id: 'dinner', name: 'Dinner', outputs: [0.5, 1] },
    ] });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Dinner' });
    shortPress(controller);
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.equal(restored.OperatingMode, 'scenario');
    assert.equal(restored.ScenarioName, 'Dinner');
    assert.equal(restored.ModeOutputEnabled, false);
});

test('93 - Doppelklickzeit ist konfigurierbar', () => {
    const controller = new LightController({ doubleClickTimeMs: 350 });
    press(controller, 0);
    assert.equal(release(controller, 100).ClickFlushAt, 450);
    assert.equal(controller.getConfiguration().doubleClickTimeMs, 350);
});

test('94 - gedrückter Taster kündigt den Ultralang-Termin an', () => {
    const controller = new LightController();
    const output = press(controller, 1000);
    assert.equal(output.UltraLongFlushAt, 5000);
});

test('95 - Ultralang-Flush vor vier Sekunden bleibt wirkungslos', () => {
    const controller = new LightController();
    press(controller, 0);
    const output = controller.process({ Command: 'FlushUltraLongPress' }, 3999);
    assert.equal(output.Event, 'none');
    assert.equal(output.SendCommand, null);
});

test('96 - Ultralangdruck schaltet sofort alles aus und sendet den Commander-Befehl', () => {
    const controller = new LightController({ outputCount: 3 });
    controller.process({ Command: 'AllLightsOn' });
    press(controller, 0);
    const output = controller.process({ Command: 'FlushUltraLongPress' }, 4000);
    assert.equal(output.Event, 'all_lights_off_command');
    assert.equal(output.SendCommand, 'CommandAllLightsOff');
    assert.equal(output.PersistentStateChanged, true);
    assert.equal(output.ButtonTiming.CurrentDurationMs, 4000);
    assert.deepEqual(output.LedOutput, [0, 0, 0]);
});

test('97 - Ultralangdruck verlässt einen ausgewählten Szenariomodus', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [
        { id: 'dinner', name: 'Dinner', outputs: [0.5, 1] },
    ] });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Dinner' });
    press(controller, 0);
    const output = controller.process({ Command: 'FlushUltraLongPress' }, 4000);
    assert.equal(output.OperatingMode, 'normal');
    assert.equal(output.ScenarioName, null);
    assert.deepEqual(output.LedOutput, [0, 0]);
});

test('98 - Loslassen nach Ultralangdruck sendet den Commander-Befehl nicht doppelt', () => {
    const controller = new LightController();
    press(controller, 0);
    controller.process({ Command: 'FlushUltraLongPress' }, 4000);
    const output = release(controller, 4100);
    assert.equal(output.Event, 'button_released_after_ultra_long_action');
    assert.equal(output.SendCommand, null);
});

test('99 - Loslassen nach mehr als vier Sekunden ist ein sicherer Timer-Fallback', () => {
    const controller = new LightController();
    press(controller, 0);
    const output = release(controller, 4100);
    assert.equal(output.Event, 'all_lights_off_command');
    assert.equal(output.SendCommand, 'CommandAllLightsOff');
});

test('100 - Ultralangzeit ist konfigurierbar und bleibt größer als die Langdruckzeit', () => {
    const controller = new LightController({ holdTimeMs: 3000, ultraHoldTimeMs: 2500 });
    assert.equal(controller.ultraHoldTimeMs, 3001);
});

test('101 - getConfiguration enthält Ultralangzeit und Aktion als sichere Kopien', () => {
    const controller = new LightController({
        ultraHoldTimeMs: 4500,
        inputBindings: [{ ultraLongAction: { type: 'all-off-command' } }],
    });
    const configuration = controller.getConfiguration();
    configuration.inputBindings[0].ultraLongAction.type = 'none';
    assert.equal(configuration.ultraHoldTimeMs, 4500);
    assert.equal(controller.getConfiguration().inputBindings[0].ultraLongAction.type, 'all-off-command');
});

test('102 - Tasterzeiten enthalten Drück-, Loslasszeit und exakte Dauer', () => {
    const controller = new LightController();
    const pressed = press(controller, 1000);
    assert.deepEqual(pressed.ButtonTiming, {
        InputNumber: 1,
        Pressed: true,
        PressedAt: '1970-01-01T00:00:01.000Z',
        ReleasedAt: null,
        DurationMs: null,
        CurrentDurationMs: 0,
    });
    const held = press(controller, 1750);
    assert.equal(held.ButtonTiming.CurrentDurationMs, 750);
    const released = release(controller, 2200);
    assert.equal(released.ButtonTiming.Pressed, false);
    assert.equal(released.ButtonTiming.ReleasedAt, '1970-01-01T00:00:02.200Z');
    assert.equal(released.ButtonTiming.DurationMs, 1200);
});

test('103 - mehrere Eingänge liefern getrennte Betätigungszeiten', () => {
    const controller = new LightController({ inputCount: 2 });
    press(controller, 500, 100, [false, true]);
    const output = release(controller, 900, 100, [false, false]);
    assert.equal(output.InputTimings[0].PressedAt, null);
    assert.equal(output.InputTimings[1].DurationMs, 400);
});

test('104 - Szenario 7 bleibt bis zu einem Langdruck im Normalbetrieb', () => {
    const controller = new LightController();
    let output;
    for (let index = 0; index < 7; index += 1) output = shortPress(controller, index * 1000);
    assert.equal(output.ScenarioIndex, 6);
    assert.equal(output.Event, 'scenario_changed');
    assert.equal(output.OperatingMode, 'normal');
    assert.deepEqual(output.ActiveLights, [0, 1]);
});

test('105 - kurzer Druck schaltet nach der ersten Gruppe die nächste Gruppe weiter', () => {
    const controller = new LightController();
    for (let index = 0; index < 7; index += 1) shortPress(controller, index * 1000);
    const nextGroup = shortPress(controller, 8000);
    assert.equal(nextGroup.Event, 'scenario_changed');
    assert.equal(nextGroup.ScenarioIndex, 7);
    assert.equal(nextGroup.OperatingMode, 'normal');
    assert.deepEqual(nextGroup.ActiveLights, [0, 1, 2]);
});

test('106 - Langdruck hält Gruppe fest, Kurzdruck toggelt und weiterer Langdruck setzt fort', () => {
    const controller = new LightController();
    for (let index = 0; index < 7; index += 1) shortPress(controller, index * 1000);
    press(controller, 8000);
    const entered = release(controller, 10001);
    assert.equal(entered.Event, 'scenario_mode_entered');
    assert.equal(entered.OperatingMode, 'scenario');
    const switchedOff = shortPress(controller, 11000);
    assert.equal(switchedOff.Event, 'scenario_toggled_off');
    assert.deepEqual(switchedOff.ActiveLights, []);
    press(controller, 12000);
    const exited = release(controller, 14001);
    assert.equal(exited.Event, 'scenario_mode_exited');
    assert.equal(exited.OperatingMode, 'normal');
    assert.equal(exited.ScenarioIndex, 6);
    const next = shortPress(controller, 15000);
    assert.equal(next.ScenarioIndex, 7);
    assert.equal(next.OperatingMode, 'normal');
    assert.deepEqual(next.ActiveLights, [0, 1, 2]);
});

test('107 - per Langdruck festgehaltene ausgeschaltete Gruppe bleibt nach Neustart aus', () => {
    const controller = new LightController();
    for (let index = 0; index < 7; index += 1) shortPress(controller, index * 1000);
    press(controller, 8000); release(controller, 10001);
    shortPress(controller, 11000);
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.equal(restored.OperatingMode, 'scenario');
    assert.equal(restored.ScenarioIndex, 6);
    assert.equal(restored.ModeOutputEnabled, false);
    assert.deepEqual(restored.LedOutput, [0, 0, 0, 0, 0, 0]);
});

test('108 - AddOutput erweitert LEDs und Szenarien ohne bestehende Werte zu verlieren', () => {
    const controller = new LightController({ outputCount: 2, scenarios: [
        { id: 'dinner', name: 'Dinner', outputs: [0.5, 1] },
    ] });
    const output = controller.process({ Command: 'AddOutput' });
    assert.equal(output.Event, 'output_count_changed');
    assert.equal(output.OutputCount, 3);
    assert.equal(output.MaxOutputCount, 16);
    assert.deepEqual(output.ScenarioList.find((item) => item.ScenarioName === 'Dinner').ScenarioProperties,
        { 1: 50, 2: 100 });
    assert.ok(output.ScenarioList.some((item) => item.ScenarioName === 'LED 3'));
});

test('109 - dynamische LED-Anzahl und Szenarien überleben eine neue Instanz', () => {
    const controller = new LightController();
    controller.process({ Command: 'AddOutput' });
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.equal(restored.OutputCount, 7);
    assert.equal(restored.LedOutput.length, 7);
    assert.ok(restored.ScenarioList.some((item) =>
        item.ScenarioName === 'Szenario 7' && item.ScenarioProperties['7'] === 100));
});

test('110 - LED-Anzahl ist konsistent auf maximal 16 begrenzt', () => {
    const controller = new LightController({ outputCount: 16 });
    const output = controller.process({ Command: 'AddOutput' });
    assert.equal(output.Event, 'output_limit_reached');
    assert.equal(output.OutputCount, 16);
    assert.throws(() => new LightController({ outputCount: 17 }), /höchstens 16/);
});

test('111 - neue LED liegt vor allen Gruppenszenarien in der normalen Schaltfolge', () => {
    const controller = new LightController();
    controller.process({ Command: 'AddOutput' });
    let output;
    for (let index = 0; index < 7; index += 1) output = shortPress(controller, index * 1000);
    assert.equal(output.ScenarioIndex, 6);
    assert.equal(output.ScenarioName, 'Szenario 7');
    assert.deepEqual(output.ActiveLights, [6]);
    assert.equal(output.OperatingMode, 'normal');
});

test('112 - dynamische Gruppenszenarien berücksichtigen auch die hinzugefügte LED', () => {
    const controller = new LightController();
    const output = controller.process({ Command: 'AddOutput' });
    assert.equal(output.ScenarioCount, 13);
    assert.deepEqual(output.ScenarioList.at(-1).ScenarioProperties,
        { 1: 100, 2: 100, 3: 100, 4: 100, 5: 100, 6: 100, 7: 100 });
});

test('113 - wiederholtes Erweitern baut die Schaltfolge bis 16 vollständig dynamisch', () => {
    const controller = new LightController();
    for (let count = 7; count <= 16; count += 1) controller.process({ Command: 'AddOutput' });
    const output = controller.getOutput();
    assert.equal(output.OutputCount, 16);
    assert.equal(output.ScenarioCount, 31);
    for (let index = 0; index < 16; index += 1) {
        const scenario = output.ScenarioList[index];
        assert.deepEqual(scenario.ScenarioProperties, { [index + 1]: 100 });
    }
    assert.equal(Object.keys(output.ScenarioList.at(-1).ScenarioProperties).length, 16);
});

test('114 - eigene Szenarien bleiben beim dynamischen Neuaufbau unverändert', () => {
    const controller = new LightController();
    controller.process({
        Command: 'AddScenario', ScenarioName: 'Arbeit', ScenarioProperties: { 2: 30, 6: 80 },
    });
    const output = controller.process({ Command: 'AddOutput' });
    assert.deepEqual(output.ScenarioList.find((item) => item.ScenarioName === 'Arbeit').ScenarioProperties,
        { 2: 30, 6: 80 });
});

test('115 - gespeicherter v0.8.2-Stand wird beim nächsten Hinzufügen automatisch korrigiert', () => {
    const oldScenarios = createScenarios(6).map((activeLights, index) => ({
        id: `scenario-${index + 1}`,
        name: `Szenario ${index + 1}`,
        activeLights,
    }));
    oldScenarios.splice(6, 0, { id: 'led-7', name: 'LED 7', activeLights: [6] });
    const controller = new LightController({ outputCount: 7, scenarios: oldScenarios });
    const output = controller.process({ Command: 'AddOutput' });
    assert.equal(output.OutputCount, 8);
    assert.equal(output.ScenarioCount, 15);
    assert.deepEqual(output.ScenarioList[7].ScenarioProperties, { 8: 100 });
    assert.equal(Object.keys(output.ScenarioList.at(-1).ScenarioProperties).length, 8);
});

test('116 - gespeicherter 7-LED-Altstand wird bereits beim Laden vollständig neu sortiert', () => {
    const legacyScenarios = createScenarios(6).map((activeLights, index) => ({
        id: `scenario-${index + 1}`,
        name: `Szenario ${index + 1}`,
        activeLights,
    }));
    legacyScenarios.push({ id: 'led-7', name: 'LED 7', activeLights: [6] });
    const controller = new LightController({ outputCount: 7, scenarios: legacyScenarios });
    let output;
    for (let index = 0; index < 7; index += 1) output = shortPress(controller, index * 1000);
    assert.equal(output.ScenarioIndex, 6);
    assert.deepEqual(output.ActiveLights, [6]);
    assert.equal(output.ScenarioCount, 13);
});

test('117 - Migration erhält das aktive alte Gruppenszenario anhand seiner Ausgänge', () => {
    const legacyScenarios = createScenarios(6).map((activeLights, index) => ({
        id: `scenario-${index + 1}`,
        name: `Szenario ${index + 1}`,
        activeLights,
    }));
    legacyScenarios.push({ id: 'led-7', name: 'LED 7', activeLights: [6] });
    const controller = new LightController({
        outputCount: 7,
        scenarios: legacyScenarios,
        runtimeState: {
            operatingMode: 'scenario',
            modeOutputEnabled: true,
            scenarioId: 'scenario-7',
            normalScenarioId: 'scenario-7',
        },
    });
    const output = controller.getOutput();
    assert.deepEqual(output.ActiveLights, [0, 1]);
    assert.equal(output.ScenarioId, 'scenario-8');
    assert.equal(output.OperatingMode, 'scenario');
});

test('118 - RemoveOutput verkleinert LEDs und Gruppen dynamisch und persistent', () => {
    const controller = new LightController({ outputCount: 8 });
    const output = controller.process({ Command: 'RemoveOutput' });
    assert.equal(output.OutputCount, 7);
    assert.equal(output.ScenarioCount, 13);
    assert.deepEqual(output.ScenarioList[6].ScenarioProperties, { 7: 100 });
    assert.equal(Object.keys(output.ScenarioList.at(-1).ScenarioProperties).length, 7);
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.equal(restored.OutputCount, 7);
    assert.equal(restored.ScenarioCount, 13);
});

test('119 - RemoveOutput schützt die Mindestanzahl von einer LED', () => {
    const controller = new LightController({ outputCount: 1 });
    const output = controller.process({ Command: 'RemoveOutput' });
    assert.equal(output.Event, 'output_minimum_reached');
    assert.equal(output.OutputCount, 1);
});

test('120 - interne Schaltszenarien sind konfigurierbar, aber nicht löschbar', () => {
    const controller = new LightController();
    assert.throws(() => controller.process({
        Command: 'DeleteScenario', ScenarioName: 'Szenario 1',
    }), /Internes Schaltszenario/);
    const saved = controller.process({
        Command: 'SaveScenario', ScenarioName: 'Szenario 1', ScenarioProperties: { 2: 40 },
    });
    assert.equal(saved.Event, 'scenario_saved');
    assert.deepEqual(saved.ScenarioProperties, { 2: 40 });
    assert.deepEqual(saved.LedOutput, [0, 0.4, 0, 0, 0, 0]);
    assert.equal(saved.ScenarioList[0].ScenarioType, 'system');
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.deepEqual(restored.ScenarioList[0].ScenarioProperties, { 2: 40 });
});

test('121 - ClearAllScenarios erhält die dynamische 7-LED-Grundfolge', () => {
    const controller = new LightController({ outputCount: 7 });
    controller.process({
        Command: 'AddScenario', ScenarioName: 'Benutzer', ScenarioProperties: { 7: 25 },
    });
    const cleared = controller.process({ Command: 'ClearAllScenarios' });
    assert.equal(cleared.ScenarioCount, 13);
    let output;
    for (let index = 0; index < 7; index += 1) output = shortPress(controller, index * 1000);
    assert.deepEqual(output.ActiveLights, [6]);
});

test('122 - Normalbetrieb durchläuft für jede LED-Anzahl 1 bis 16 alle Einzel- und Gruppenszenarien', () => {
    for (let outputCount = 1; outputCount <= 16; outputCount += 1) {
        const controller = new LightController({ outputCount });
        const expectedSequence = createScenarios(outputCount);
        expectedSequence.forEach((activeLights, scenarioIndex) => {
            const output = shortPress(controller, scenarioIndex * 1000);
            assert.equal(output.OperatingMode, 'normal', `${outputCount} LEDs, Schritt ${scenarioIndex}`);
            assert.equal(output.ScenarioIndex, scenarioIndex, `${outputCount} LEDs, Schritt ${scenarioIndex}`);
            assert.deepEqual(output.ActiveLights, activeLights,
                `${outputCount} LEDs, Schritt ${scenarioIndex}`);
        });
        const wrapped = shortPress(controller, expectedSequence.length * 1000);
        assert.equal(wrapped.ScenarioIndex, 0, `${outputCount} LEDs, Rücksprung`);
        assert.deepEqual(wrapped.ActiveLights, [0], `${outputCount} LEDs, Rücksprung`);
    }
});

test('123 - Langdruck hält jedes aktuelle Szenario vollständig statt nur dessen erste LED', () => {
    const controller = new LightController({ outputCount: 4 });
    for (let index = 0; index < 5; index += 1) shortPress(controller, index * 1000);
    assert.deepEqual(controller.getOutput().ActiveLights, [0, 1]);
    press(controller, 6000);
    const entered = release(controller, 8001);
    assert.equal(entered.OperatingMode, 'scenario');
    assert.deepEqual(entered.ActiveLights, [0, 1]);
    assert.equal(shortPress(controller, 9000).ModeOutputEnabled, false);
    assert.deepEqual(controller.getOutput().ActiveLights, []);
});

test('124 - unbekanntes externes Szenario verändert den Zustand nicht und blockiert den Taster nie', () => {
    const controller = new LightController({ outputCount: 3 });
    const missing = controller.process({ Command: 'SelectScenario', ScenarioName: 'Nicht vorhanden' });
    assert.equal(missing.Event, 'scenario_not_found');
    assert.equal(missing.OperatingMode, 'normal');
    assert.deepEqual(shortPress(controller, 1000).ActiveLights, [0]);
    assert.deepEqual(shortPress(controller, 2000).ActiveLights, [1]);
});

test('125 - ungültige externe Select-Aktion fällt auf die normale Schaltfolge zurück', () => {
    const controller = new LightController({
        outputCount: 3,
        inputBindings: [{ shortAction: { type: 'select', scenarioId: 'fehlt' } }],
    });
    const first = shortPress(controller);
    assert.equal(first.Event, 'scenario_selection_recovered');
    assert.deepEqual(first.ActiveLights, [0]);
    assert.equal(first.ButtonPressed, false);
    assert.deepEqual(shortPress(controller, 1000).ActiveLights, [1]);
});

test('126 - gelöschte eigene Szenarien hinterlassen immer eine bedienbare Grundfolge', () => {
    const controller = new LightController({ outputCount: 4 });
    controller.process({
        Command: 'AddScenario', ScenarioName: 'Extern', ScenarioProperties: { 2: 40, 4: 80 },
    });
    controller.process({ Command: 'SelectScenario', ScenarioName: 'Extern' });
    const cleared = controller.process({ Command: 'ClearAllScenarios' });
    assert.equal(cleared.OperatingMode, 'normal');
    assert.equal(cleared.ScenarioCount, 7);
    assert.deepEqual(shortPress(controller, 1000).ActiveLights, [0]);
});

test('127 - fehlendes persistiertes Szenario wird sicher verlassen und der Taster bleibt bedienbar', () => {
    const controller = new LightController({
        outputCount: 3,
        runtimeState: {
            operatingMode: 'scenario',
            modeOutputEnabled: false,
            scenarioId: 'geloescht',
            normalScenarioId: 'ebenfalls-geloescht',
        },
    });
    const restored = controller.getOutput();
    assert.equal(restored.OperatingMode, 'normal');
    assert.equal(restored.ScenarioIndex, -1);
    assert.deepEqual(shortPress(controller).ActiveLights, [0]);
});

test('128 - ScenarioApply aktiviert das aktuell ausgewählte gespeicherte Szenario', () => {
    const controller = new LightController({ outputCount: 3 });
    controller.process({
        Command: 'AddScenario', ScenarioName: 'Arbeit', ScenarioProperties: { 1: 25, 3: 80 },
    });
    controller.process({ Command: 'AllLightsOff' });
    const applied = controller.process({ Command: 'ScenarioApply', ScenarioName: 'Arbeit' });
    assert.equal(applied.Event, 'scenario_applied');
    assert.equal(applied.ScenarioName, 'Arbeit');
    assert.equal(applied.OperatingMode, 'scenario');
    assert.deepEqual(applied.LedOutput, [0.25, 0, 0.8]);
    assert.equal(applied.PersistentStateChanged, true);
    const missing = controller.process({ Command: 'ScenarioApply', ScenarioName: 'Fehlt' });
    assert.equal(missing.Event, 'scenario_not_found');
});

test('129 - konfigurierte Grundszenarien bleiben beim Erweitern der LEDs erhalten', () => {
    const controller = new LightController({ outputCount: 6 });
    controller.process({
        Command: 'SaveScenario', ScenarioName: 'Szenario 7', ScenarioProperties: { 2: 25, 6: 60 },
    });
    const expanded = controller.process({ Command: 'AddOutput' });
    assert.equal(expanded.OutputCount, 7);
    assert.equal(expanded.ScenarioCount, 13);
    assert.deepEqual(expanded.ScenarioList[6].ScenarioProperties, { 7: 100 });
    assert.deepEqual(expanded.ScenarioList[7].ScenarioProperties, { 2: 25, 6: 60 });
    const restored = new LightController(controller.getConfiguration()).getOutput();
    assert.deepEqual(restored.ScenarioList[7].ScenarioProperties, { 2: 25, 6: 60 });
});


test('Einzelne LED schalten erhält Nachbarkanäle, Dimmung und gespeicherte Szenen',()=>{
 const controller=new LightController();
 controller.process({Command:'SaveScenario',ScenarioName:'Testlicht',ScenarioProperties:{1:20,2:60}});
 controller.process({Command:'SetDutyCycle',DutyCycle:50});
 const before=controller.getOutput();
 const set=(n,on)=>controller.process({Command:'SetLedPower',LedNumber:n,On:on});
 assert.deepEqual(set(2,false).LedOutput,[.1,0,0,0,0,0]);
 assert.deepEqual(set(3,true).LedOutput,[.1,0,.5,0,0,0]);
 assert.equal(set(3,true).PersistentStateChanged,false);
 assert.equal(set(7,true).Event,'led_power_invalid');
 const restored=new LightController(controller.getConfiguration());
 assert.deepEqual(restored.getLedOutput(),controller.getLedOutput());
 assert.deepEqual(set(2,true).LedOutput,[.1,.3,.5,0,0,0]);
 assert.deepEqual(controller.process({Command:'ScenarioApply',ScenarioName:'Testlicht'}).LedOutput,before.LedOutput);
 set(3,true);assert.ok(controller.process({Command:'AllLightsOff',KeepScenario:true}).LedOutput.every(v=>v===0));
 assert.deepEqual(controller.getScenarioList(),before.ScenarioList);
});
