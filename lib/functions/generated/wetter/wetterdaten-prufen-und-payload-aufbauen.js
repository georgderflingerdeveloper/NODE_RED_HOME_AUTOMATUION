// name: Wetterdaten prüfen und Payload aufbauen
// nodeId: weather_parse
// flow: WETTER
// Open-Meteo-Antwort in eine stabile Steuerungs-Payload umwandeln
// Reject invalid HTTP responses or missing forecast payloads early.
if (Number(msg.statusCode) !== 200 || !msg.payload || !msg.payload.hourly) {
    return [null, { payload: { reason: "HTTP- oder Datenfehler", statusCode: msg.statusCode } }];
}

// Extract the hourly and daily forecast sections needed for the control payload.
const data = msg.payload;
const hourly = data.hourly;
const times = Array.isArray(hourly.time) ? hourly.time : [];
const sunshine = Array.isArray(hourly.sunshine_duration) ? hourly.sunshine_duration : [];
const temperatures = Array.isArray(hourly.temperature_2m) ? hourly.temperature_2m : [];
const clouds = Array.isArray(hourly.cloud_cover) ? hourly.cloud_cover : [];
// Alle Mengen gelten für die am Zeitstempel endende Stunde.
const amount = value => Number.isFinite(value) && value >= 0 ? value : null;
const hourlyPrecipitation = index => {
    const rain = amount(hourly.rain?.[index]);
    const showers = amount(hourly.showers?.[index]);
    const probability = hourly.precipitation_probability?.[index];
    return {
        PrecipitationProbabilityPercent: Number.isFinite(probability) ? clampPercent(probability) : null,
        RainIncludingShowersMm: rain === null || showers === null ? null : rain + showers,
        SnowfallCm: amount(hourly.snowfall?.[index])
    };
};
const weatherCodes = Array.isArray(hourly.weather_code) ? hourly.weather_code : [];
const daily = data.daily || {};
const dailyDates = Array.isArray(daily.time) ? daily.time : [];
const sunrises = Array.isArray(daily.sunrise) ? daily.sunrise : [];
const sunsets = Array.isArray(daily.sunset) ? daily.sunset : [];

// Refuse to continue if the forecast data is incomplete or not aligned.
if (!times.length || times.length !== sunshine.length || !dailyDates.length || dailyDates.length !== sunrises.length || dailyDates.length !== sunsets.length) {
    return [null, { payload: { reason: "Unvollständige Wetterdaten" } }];
}

// Clamp percentages to a safe 0..100 range.
const clampPercent = value => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));

const asDate = value => new Date(typeof value === "number" ? value * 1000 : value);
const localStamp = new Intl.DateTimeFormat("sv-SE", {timeZone:"Europe/Vienna",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const localText = value => localStamp.format(asDate(value)).replace(" ", "T");
const solarDateKeys = sunrises.map((rise, i) => rise == null ? String(dailyDates[i]).slice(0,10) : localText(rise).slice(0,10));
// Resolve the sunrise and sunset timestamps for a given forecast date.
const solarTimesForDate = timeValue => {
    const dateIndex = solarDateKeys.indexOf(localText(timeValue).slice(0, 10));
    if (dateIndex < 0) return null;
    return {
        sunrise: asDate(sunrises[dateIndex]),
        sunset: asDate(sunsets[dateIndex])
    };
};

// Build a normalized hourly interval ending at the given timestamp.
const hourIntervalEndingAt = timeValue => {
    const end = asDate(timeValue);
    return {
        start: new Date(end.getTime() - 60 * 60 * 1000),
        end
    };
};

// Format a timestamp as a compact hour label such as 08:00.
const formatHour = value => localText(value).slice(11,13) + ":00";

// Create a human-readable label for the weather interval.
const intervalLabel = timeValue => {
    const interval = hourIntervalEndingAt(timeValue);
    return formatHour(interval.start) + "–" + formatHour(interval.end);
};

// Calculate how many seconds of daylight overlap the selected hour.
const daylightSecondsForInterval = timeValue => {
    const interval = hourIntervalEndingAt(timeValue);
    const solarTimes = solarTimesForDate(timeValue);
    if (!solarTimes) return 0;
    const overlapStart = Math.max(interval.start.getTime(), solarTimes.sunrise.getTime());
    const overlapEnd = Math.min(interval.end.getTime(), solarTimes.sunset.getTime());
    return Math.max(0, Math.round((overlapEnd - overlapStart) / 1000));
};

// Sonnenscheindauer ist eine Stundensumme, keine Gegenwahrscheinlichkeit zur Bewölkung.
// Immer durch 3600 teilen: 20 Minuten Sonne ergeben 33 %, auch vor Sonnenuntergang.
const sunshineSeconds = (seconds, timeValue) => Math.min(Number(seconds), daylightSecondsForInterval(timeValue), 3600);
const sunshinePercent = (seconds, timeValue) => clampPercent(sunshineSeconds(seconds, timeValue) / 3600 * 100);

// Determine the current hour as the reference point for historical and future forecasts.
const now = (data.current?.time ? asDate(data.current.time) : new Date());
const currentHour = new Date(now);
currentHour.setTime(Math.floor(+now/3600000)*3600000);

// Convert forecast timestamps into Date objects for reliable comparisons.
const parsedTimes = times.map(asDate);

// Track the last forecast hour that is already at or before the current hour.
let lastHourIndex = -1;
for (let index = 0; index < parsedTimes.length; index += 1) {
    if (parsedTimes[index] <= currentHour) lastHourIndex = index;
}

// Select the next six hourly slots after the current time for the forecast summary.
const futureIndexes = parsedTimes
    .map((time, index) => ({ time, index }))
    .filter(item => item.time > currentHour)
    .slice(0, 6);

// Abort if there is no valid historical hour or no valid upcoming forecast window.
if (lastHourIndex < 0 || futureIndexes.length < 1) {
    return [null, { payload: { reason: "Keine passende Stundenprognose" } }];
}

// Fehlende/ungültige Sonnendauer nicht als wolkenlosen Himmel oder 0 % ausgeben.
const selectedIndexes = [lastHourIndex, ...futureIndexes.map(item => item.index)];
if (selectedIndexes.some(index => typeof sunshine[index] !== "number" || !Number.isFinite(sunshine[index]) || sunshine[index] < 0 || sunshine[index] > 3600)) {
    return [null, { payload: { reason: "Ungültige oder fehlende Sonnenscheindauer" } }];
}

// Use the first future hour as the main decision point for solar expectations.
const nextHourIndex = futureIndexes[0].index;
const nextMorningIndex = parsedTimes.findIndex(time => time > now && formatHour(time) === "06:00");
const actualSunshineLastHour = sunshinePercent(sunshine[lastHourIndex], times[lastHourIndex]);
const expectedNextHour = sunshinePercent(sunshine[nextHourIndex], times[nextHourIndex]);
const estimatedTemperatureNextMorning = nextMorningIndex >= 0 && Number.isFinite(Number(temperatures[nextMorningIndex]))
    ? Number(temperatures[nextMorningIndex])
    : null;
const forecastNext6Hours = futureIndexes.map(item => ({
    Time: typeof times[item.index] === "number" ? item.time.toISOString() : times[item.index],
    TimeLabel: intervalLabel(times[item.index]),
    SunshineSeconds: sunshineSeconds(sunshine[item.index], times[item.index]),
    SunshineMinutes: Math.round(sunshineSeconds(sunshine[item.index], times[item.index]) / 60 * 10) / 10,
    SunshinePercent: sunshinePercent(sunshine[item.index], times[item.index]),
    DaylightSeconds: daylightSecondsForInterval(times[item.index]),
    IsDaylight: daylightSecondsForInterval(times[item.index]) > 0,
    TemperatureC: Number(temperatures[item.index]) || 0,
    CloudCoverPercent: clampPercent(clouds[item.index]),
    ...hourlyPrecipitation(item.index),
    WeatherCode: Number(weatherCodes[item.index]) || 0
}));
const numeric = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const dashboardHours = times.map((value,i) => {
    const duration = numeric(sunshine[i]);
    const seconds = duration !== null && duration >= 0 && duration <= 3600 ? sunshineSeconds(duration,value) : null;
    return {StartEpoch: +parsedTimes[i]-3600000, SunshinePercent: seconds===null?null:clampPercent(seconds/36),
        SunshineMinutes:seconds===null?null:Math.round(seconds/6)/10, TemperatureC:numeric(temperatures[i]),
        CloudCoverPercent:numeric(clouds[i]), ...hourlyPrecipitation(i),
        IsDaylight: daylightSecondsForInterval(value)>0};
});
const todayIndex=solarDateKeys.indexOf(localText(now).slice(0,10));
const expectedNext6Hours = clampPercent(forecastNext6Hours.reduce((sum, item) => sum + item.SunshineSeconds, 0) / (forecastNext6Hours.length * 3600) * 100);
const expectedThresholdPercent = 10;
const sunPowerExpected = expectedNextHour >= expectedThresholdPercent;
const activeFlag = true;
flow.set("WeatherRetryCount", 0);

msg.payload = {
    SchemaVersion: 1,
    WeatherService: "Open-Meteo",
    SunshinePercentageBasis: "full-hour",
    CloudCoverTimeBasis: "interval-end",
    CurrentForecastIntervalLabel: intervalLabel(times[nextHourIndex]),
    ForecastIntervalCount: forecastNext6Hours.length,
    WeatherServiceStatusText: "AKTIV",
    ActiveFlag: activeFlag,
    ActiveFlagf: activeFlag,
    DataStaleFlag: false,
    HasLastKnownValues: true,
    UpdatedAt: new Date().toISOString(),
    UpdatedAtText: new Date().toLocaleString("de-AT"),
    Location: {
        Name: "Reindlmühl bei Altmünster am Traunsee",
        Latitude: Number(data.latitude),
        Longitude: Number(data.longitude),
        Timezone: data.timezone || "Europe/Vienna"
    },
    Current: {
        Time: data.current?.time ? (typeof data.current.time === "number" ? now.toISOString() : data.current.time) : "",
        TemperatureC: Number(data.current?.temperature_2m) || 0,
        CloudCoverPercent: clampPercent(data.current?.cloud_cover),
        WeatherCode: Number(data.current?.weather_code) || 0,
        IsDay: Number(data.current?.is_day) === 1
    },
    ActualSunshineLastHour: actualSunshineLastHour,
    ActualSunshineLastHourPercent: actualSunshineLastHour,
    ExpectedPercentSunshineNextHour: expectedNextHour,
    ExpectetPercentSunshineNextHour: expectedNextHour,
    ExpectedPercentSunshineNext6Hours: expectedNext6Hours,
    SunPowerExpected: sunPowerExpected,
    SunPowerExpectedText: sunPowerExpected ? "JA · laufendes Stundenintervall" : "NEIN",
    SunPowerExpectedForHours: 1,
    SunPowerExpectedUntil: forecastNext6Hours[0].Time,
    ExpectedSunshineThresholdPercent: expectedThresholdPercent,
    SunriseToday: sunrises[todayIndex] ? localText(sunrises[todayIndex]) : "",
    SunsetToday: sunsets[todayIndex] ? localText(sunsets[todayIndex]) : "",
    DashboardHours: dashboardHours,
    EstimatedTemperatureNextMorning: estimatedTemperatureNextMorning,
    ForecastNext6Hours: forecastNext6Hours
};
msg.payload.DashboardText =
    "Standort: Reindlmühl | Dienst: " + msg.payload.WeatherServiceStatusText +
    " | Temperatur: " + msg.payload.Current.TemperatureC + " Grad C" +
    " | Sonnenscheindauer letzte Modellstunde: " + msg.payload.ActualSunshineLastHour + "%" +
    " | Sonnenscheindauer laufende Stunde: " + msg.payload.ExpectedPercentSunshineNextHour + "%" +
    " | Sonnenscheindauer angezeigte Intervalle: " + msg.payload.ExpectedPercentSunshineNext6Hours + "%" +
    " | Sonnenschein erwartet (keine PV-Leistungsprognose): " + msg.payload.SunPowerExpectedText +
    " | Aktualisiert: " + msg.payload.UpdatedAtText;
return [msg, null];
