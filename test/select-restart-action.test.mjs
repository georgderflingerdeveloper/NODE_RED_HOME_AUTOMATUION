import assert from "node:assert/strict";
import test from "node:test";
import { runFunctionNode } from "./helpers/function-node-harness.mjs";

test("Dashboard controls pass only fixed actions to the HAP helper", async () => {
    for (const [action, payload, expected] of [
        ["get", null, {payload:"status", socketid:"browser"}],
        ["manual", "unused", {payload:"manual"}],
        ["automatic", false, {payload:"disable"}],
        ["automatic", true, {payload:"enable"}],
        ["automatic", "false", null], ["unknown", null, null],
    ]) {
        const msg = {topic:"homematic-ip/restart/"+action, payload, socketid:"browser", kill:true};
        const {result} = await runFunctionNode("hmip_restart_action", {msg});
        assert.deepEqual(result, expected);
    }
});
