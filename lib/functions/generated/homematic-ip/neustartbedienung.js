// name: Neustartbedienung
// nodeId: hmip_restart_action
// flow: HOMEMATIC IP
const topic = msg.topic;
if (topic === "homematic-ip/restart/get") {
    return {payload: "status", socketid: msg.socketid};
}
if (topic === "homematic-ip/restart/manual") return {payload: "manual"};
if (topic === "homematic-ip/restart/automatic" && typeof msg.payload === "boolean") {
    return {payload: msg.payload ? "enable" : "disable"};
}
return null;
