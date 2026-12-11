// name: HAP offline bestätigen
// nodeId: hmip_reboot_check
// flow: HOMEMATIC IP
if (msg.topic !== "homematic-ip/state") return null;
const { cloudConnected, lastSuccess, intervalMs } = msg.payload;
if (cloudConnected === undefined) return null;
if (cloudConnected !== false || !Number.isSafeInteger(lastSuccess)) {
    context.set("offline", null);
    return null;
}

const pollInterval = Number.isSafeInteger(intervalMs) && intervalMs >= 600_000 ? intervalMs : 600_000;
let offline = context.get("offline");
if (offline && lastSuccess <= offline.last) return null;
if (!offline || lastSuccess - offline.last > 1.5 * pollInterval) {
    offline = { first: lastSuccess, count: 0 };
}
offline.last = lastSuccess;
offline.count += 1;

// Bei langen Abrufabständen ist bereits die erste ausdrückliche HAP-Meldung verwertbar.
const requiredReports = Math.ceil(1_800_000 / pollInterval);
const confirmed = offline.count >= requiredReports &&
    lastSuccess - offline.first >= (requiredReports - 1) * pollInterval;
context.set("offline", offline);
// The helper enforces the hour after a command. An unsuccessful LAN check can retry on the next fresh report.
return confirmed ? {payload: "auto"} : null;
