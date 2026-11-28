import assert from "node:assert/strict";
import test from "node:test";
import { runFunctionNode } from "./helpers/function-node-harness.mjs";

const envValues = {
    SISSI_EWELINK_APP_ID: "test-app",
    SISSI_EWELINK_ACCESS_TOKEN: "test-token",
    SISSI_EWELINK_BRIDGE_ID: "bridge-id",
    SISSI_EWELINK_BUTTON_ID: "button-id",
    SISSI_EWELINK_RELAY_ID: "relay-id",
};

async function step(msg, previous, env = envValues) {
    return runFunctionNode("sissi_ewelink_control", {
        msg,
        contextValues: { room: previous?.context.get("room") },
        envValues: env,
    });
}

function reply(previous, value, statusCode = 200, env = envValues) {
    const request = previous.result[1];
    return step({
        _msgid: request._msgid,
        sissiRequest: request.sissiRequest,
        payload: value,
        statusCode,
    }, previous, env);
}

function deviceList(light) {
    return {
        error: 0,
        data: { thingList: [
            { itemData: { deviceid: "bridge-id", online: true } },
            { itemData: { deviceid: "button-id", online: false } },
            { itemData: { deviceid: "relay-id", online: true, params: { switch: light } } },
        ] },
    };
}

test("room stays locked without eWeLink credentials or a confirmed relay state", async () => {
    const click = { _msgid: "click", topic: "sissi/light", payload: true };
    for (const env of [{}, envValues]) {
        const { result: [ui, api] } = await step(click, undefined, env);
        assert.equal(ui.payload.light, null);
        assert.equal(ui.payload.canSwitch, false);
        if (env === envValues) assert.equal(api.sissiRequest.kind, "read");
        else assert.equal(api, null);
    }
});

test("a command addresses only the relay and waits for its reported state", async () => {
    const poll = await step({ _msgid: "poll", topic: "sissi/poll" });
    const confirmed = await reply(poll, deviceList("off"));
    const [ui] = confirmed.result;
    assert.deepEqual(ui.payload.devices, { bridge: "online", button: "offline", relay: "online" });
    assert.equal(ui.payload.canSwitch, true);
    assert.equal(ui.payload.light, false);
    assert.doesNotMatch(JSON.stringify(ui), /test-token/);

    const click = await step({ _msgid: "click", topic: "sissi/light", payload: true }, confirmed);
    assert.deepEqual(click.result[1].payload, { type: 1, id: "relay-id", params: { switch: "on" } });
    assert.equal(click.result[0].payload.light, false);
    assert.equal(click.result[0].payload.pending, true);
    const duplicate = await step({ _msgid: "duplicate", topic: "sissi/light", payload: true }, click);
    assert.equal(duplicate.result[1], null);

    const readback = await reply(click, { error: 0 });
    assert.equal(readback.result[0].payload.light, false);
    const updated = await reply(readback, deviceList("on"));
    assert.equal(updated.result[0].payload.light, true);
    assert.equal(updated.result[0].payload.pending, false);
});

test("throttling clears the confirmed state and pauses requests", async () => {
    const poll = await step({ _msgid: "poll", topic: "sissi/poll" });
    const response = await reply(poll, { error: 429 }, 429);
    assert.equal(response.result[0].payload.canSwitch, false);
    assert.equal(response.result[0].payload.light, null);
    assert.match(response.result[0].payload.message, /fünf Minuten/);
    const retry = await step({ _msgid: "retry", topic: "sissi/poll" }, response);
    assert.equal(retry.result[1], null);
});

test("Alles Aus während einer Statusabfrage sendet Aus auch bei zwischengespeichertem Aus", async () => {
    const poll = await step({_msgid: "poll", topic: "sissi/poll"});
    const click = await step({_msgid: "all-off", topic: "sissi/light", payload: false}, poll);
    assert.equal(click.result[1], null);
    const pending = await step({...poll.result[1], statusCode: 200, payload: deviceList("off")}, click);
    assert.deepEqual(pending.result[1].payload, {type: 1, id: "relay-id", params: {switch: "off"}});
    const readback = await reply(pending, {error: 0});
    const confirmed = await reply(readback, deviceList("off"));
    assert.equal(confirmed.result[0].payload.pending, false);
    assert.equal(confirmed.result[0].payload.light, false);
});

test("Ein erreichbares Relais lässt sich ohne Taster- und Bridge-ID einzeln schalten", async () => {
    const env = {...envValues, SISSI_EWELINK_BRIDGE_ID: "", SISSI_EWELINK_BUTTON_ID: ""};
    const click = await step({_msgid: "off", topic: "sissi/light", payload: false}, undefined, env);
    assert.deepEqual(click.result[1].payload.thingList, [{itemType: 1, id: "relay-id"}]);
    const response = {error: 0, data: {thingList: deviceList("on").data.thingList.slice(-1)}};
    const pending = await reply(click, response, 200, env);
    assert.equal(pending.result[1].payload.params.switch, "off");
    assert.equal(pending.result[0].payload.devices.bridge, "unknown");
});

test("Alles Aus während eines Einschaltbefehls wird nach dem Rücklesen ausgeführt", async () => {
    const poll = await step({_msgid: "poll", topic: "sissi/poll"});
    const confirmed = await reply(poll, deviceList("off"));
    const on = await step({_msgid: "on", topic: "sissi/light", payload: true}, confirmed);
    const off = await step({_msgid: "off", topic: "sissi/light", payload: false}, on);
    const readback = await step({...on.result[1], statusCode: 200, payload: {error: 0}}, off);
    const writeOff = await reply(readback, deviceList("on"));
    assert.equal(writeOff.result[1].payload.params.switch, "off");
});
