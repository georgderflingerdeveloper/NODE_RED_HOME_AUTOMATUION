// name: eWeLink · Gerätestatus und Relais
// nodeId: sissi_ewelink_control
// flow: SISSIS ZIMMER · ZIGBEE
const devices = {
    bridge: env.get("SISSI_EWELINK_BRIDGE_ID"),
    button: env.get("SISSI_EWELINK_BUTTON_ID"),
    relay: env.get("SISSI_EWELINK_RELAY_ID"),
};
const appId = env.get("SISSI_EWELINK_APP_ID");
const token = env.get("SISSI_EWELINK_ACCESS_TOKEN");
const ids = Object.values(devices).filter(Boolean);
const configured = Boolean(appId && token && devices.relay && new Set(ids).size === ids.length);
const now = Date.now();
const state = context.get("room") || { devices: {}, light: null, lastUpdate: null };
const baseUrl = "https://eu-apia.coolkit.cc/v2/device/thing";
const relayReady = () => state.devices.relay === "online" && typeof state.light === "boolean" &&
    (!devices.bridge || state.devices.bridge === "online") && state.lastUpdate > now - 120000;
const status = () => {
    context.set("room", state);
    return { payload: {
        configured,
        devices: state.devices,
        light: state.light,
        updated: state.lastUpdate,
        pending: Boolean(state.target || state.request?.command),
        canSwitch: configured && !state.request && !(state.backoff > now) &&
            relayReady(),
        message: state.message || "",
    } };
};
const sendRequest = (kind, command) => {
    state.request = { id: msg._msgid, kind, command, started: now };
    return [status(), {
        _msgid: msg._msgid,
        sissiRequest: { id: msg._msgid, kind },
        method: "POST",
        url: kind === "write" ? baseUrl + "/status" : baseUrl,
        requestTimeout: 8000,
        followRedirects: false,
        headers: {
            "Content-Type": "application/json",
            "X-CK-Appid": appId,
            Authorization: "Bearer " + token,
        },
        payload: kind === "write"
            ? { type: 1, id: devices.relay, params: { switch: command } }
            : { thingList: ids.map(id => ({ itemType: 1, id })) },
    }];
};
const clearStatus = message => {
    state.devices = {};
    state.light = null;
    state.message = message;
};

if (!configured) {
    delete state.target;
    delete state.request;
    clearStatus(!appId || !token ? "eWeLink-Zugang fehlt. Das Lichtrelais benötigt eine Kontofreigabe."
        : "Die Geräte-ID des Lichtrelais fehlt oder ist mehrfach zugeordnet.");
    return [status(), null];
}

// Ein späterer Bedienbefehl ersetzt einen wartenden. Veraltete Befehle nicht nachholen.
if (state.target?.expires <= now) delete state.target;
const sendTarget = () => {
    const command = state.target.command;
    delete state.target;
    return sendRequest("write", command);
};

if (msg.sissiRequest) {
    const request = state.request;
    if (!request || msg.sissiRequest.id !== request.id || msg.sissiRequest.kind !== request.kind) {
        return null;
    }
    delete state.request;
    const response = msg.payload;
    const code = Number(msg.statusCode);
    if (code !== 200 || response?.error !== 0) {
        const serviceCode = Number(response?.error);
        const throttled = code === 429 || serviceCode === 429;
        state.backoff = now + (throttled ? 300000 : 60000);
        delete state.target;
        clearStatus(throttled ? "eWeLink begrenzt Anfragen. Neuer Versuch in fünf Minuten."
            : "eWeLink konnte den Vorgang nicht bestätigen.");
        return [status(), null];
    }
    if (request.kind === "write") {
        return sendRequest("read", request.command);
    }
    if (!Array.isArray(response.data?.thingList)) {
        delete state.target;
        clearStatus("eWeLink hat keine verwertbare Geräteliste geliefert.");
        return [status(), null];
    }

    const byId = new Map(response.data.thingList.map(item => [item.itemData?.deviceid, item.itemData]));
    for (const [role, id] of Object.entries(devices)) {
        const online = byId.get(id)?.online;
        state.devices[role] = online === true ? "online" : online === false ? "offline" : "unknown";
    }
    const relay = byId.get(devices.relay);
    const relaySwitch = relay?.online === true ? relay.params?.switch : undefined;
    state.light = relaySwitch === "on" ? true : relaySwitch === "off" ? false : null;
    state.lastUpdate = now;
    state.message = request.command && relaySwitch !== request.command
        ? "Der angeforderte Zustand wurde vom Relais noch nicht bestätigt."
        : (devices.bridge && state.devices.bridge === "unknown") || state.devices.relay === "unknown"
            ? "Bridge oder Relais wurde im eWeLink-Konto nicht gefunden."
            : state.devices.bridge === "offline" || state.devices.relay === "offline"
                ? "Bridge oder Relais wird von eWeLink als offline gemeldet."
                : state.light === null ? "Das Relais meldet keinen unterstützten Schaltzustand." : "";
    if (state.target && relayReady()) return sendTarget();
    delete state.target;
    return [status(), null];
}

if (state.request && now - state.request.started > 20000) {
    delete state.request;
    clearStatus("Zeitüberschreitung bei der eWeLink-Abfrage.");
}
if (state.backoff > now) return [status(), null];
if (msg.topic === "sissi/light" && typeof msg.payload === "boolean") {
    const command = msg.payload ? "on" : "off";
    // Wandschalter und App können den Zustand seit dem letzten Abruf geändert haben.
    if (state.request?.command === command) {
        delete state.target;
        return [status(), null];
    }
    state.target = {command, expires: now + 20000};
    if (state.request) return [status(), null];
    return relayReady() ? sendTarget() : sendRequest("read");
}
if (state.request) {
    return [status(), null];
}
if (msg.topic === "sissi/poll") {
    return sendRequest("read");
}
return [status(), null];
