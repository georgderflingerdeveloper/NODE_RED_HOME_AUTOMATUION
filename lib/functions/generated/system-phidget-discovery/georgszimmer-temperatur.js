// name: Georgszimmer Temperatur
// nodeId: gz_temperature
// flow: SYSTEM · Phidget Discovery
if (msg.topic !== "phidgets/io" || !Number.isSafeInteger(msg.payload?.emittedAt)) return null;
const now = msg.payload.emittedAt;
const sensor = msg.payload.rows.find(row => row.serial === "800330" && row.port === 0 &&
    row.index === 0 && row.className === "TemperatureSensor" && row.server === "hub5000");
const clock = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23"
});
function periodAt(time) {
    const [date, hour] = clock.format(time).split(" ");
    return {date, name: Number(hour) < 6 ? "night" : "day"};
}
const limits = {day: {min: 18, max: 26}, night: {min: 16, max: 24}};
const period = periodAt(now);
const state = context.get("temperatures", "file") || {};
const fresh = sensor?.quality === "live" && Number.isFinite(sensor.value) &&
    Number.isSafeInteger(sensor.lastRead) && sensor.lastRead <= now && now - sensor.lastRead <= 10000;
let warning = null;
if (fresh && sensor.lastRead > (state.lastRead || 0)) {
    const sample = periodAt(sensor.lastRead);
    const range = state[sample.name];
    const value = sensor.value;
    if (!range || range.date !== sample.date) {
        state[sample.name] = {date: sample.date, min: value, max: value};
    } else {
        range.min = Math.min(range.min, value);
        range.max = Math.max(range.max, value);
    }
    state.value = value;
    state.lastRead = sensor.lastRead;
    const {min, max} = limits[sample.name];
    const status = value < min ? "zu kalt" : value > max ? "zu warm" : "im Bereich";
    if (status !== "im Bereich" && status !== state.status) {
        warning = {topic: "Georgszimmer", payload: "Georgszimmer " + status + " · " +
            value.toLocaleString("de-AT") + " °C · " + (sample.name === "night" ? "Nacht" : "Tag") +
            " " + min + "–" + max + " °C"};
    }
    state.status = status;
    context.set("temperatures", state, "file");
}
const previousDate = new Date(Date.parse(period.date + "T12:00:00Z") - 86400000).toISOString().slice(0, 10);
const dayDate = period.name === "night" ? previousDate : period.date;
const payload = {
    fresh, status: fresh ? state.status : "Kein aktueller Messwert",
    value: state.value ?? sensor?.value ?? null, lastRead: state.lastRead ?? sensor?.lastRead ?? null,
    day: state.day?.date === dayDate ? state.day : null, dayDate,
    night: state.night?.date === period.date ? state.night : null, nightDate: period.date,
    limits
};
return [{payload}, warning];
