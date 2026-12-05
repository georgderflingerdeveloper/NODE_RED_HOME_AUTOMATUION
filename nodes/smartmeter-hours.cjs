'use strict';

const HOUR = 3600000;
// Allow short reconnects at the boundary, but never spread a long outage across tariffs.
const MARGIN = 3 * 60000;
const iso = time => new Date(time).toISOString();

function boundaryValue(boundary, previous, time, kwh) {
  if (time === boundary) return kwh;
  if (previous && previous.time < boundary && boundary < time && time - previous.time <= MARGIN) {
    return previous.kwh + (kwh - previous.kwh) * (boundary - previous.time) / (time - previous.time);
  }
}

function counterHours(db, table, column) {
  const limits = db.prepare(`SELECT
    (SELECT MIN(observed_at) FROM ${table}) AS first,
    (SELECT MAX(observed_at) FROM ${table}) AS last`);
  const select = db.prepare(`SELECT observed_at, ${column} AS kwh
    FROM ${table} WHERE observed_at BETWEEN ? AND ? ORDER BY observed_at`);
  const cache = new Map();

  function delta(start) {
    const end = start + HOUR;
    let previous, first, last;
    for (const row of select.iterate(iso(start - MARGIN), iso(end + MARGIN))) {
      const time = Date.parse(row.observed_at);
      const kwh = row.kwh;
      if (!Number.isFinite(kwh) || kwh < 0) return null;
      if (previous && time > start && kwh < previous.kwh) return null;
      if (first === undefined) first = boundaryValue(start, previous, time, kwh);
      if (time >= end) last = boundaryValue(end, previous, time, kwh);
      if (time >= end) break;
      previous = {time, kwh};
    }
    return Number.isFinite(first) && Number.isFinite(last) ? last - first : null;
  }

  function readHour(start) {
    if (!cache.has(start)) {
      if (cache.size >= 24 * 367) cache.delete(cache.keys().next().value);
      cache.set(start, delta(start));
    }
    return cache.get(start);
  }

  return {
    readHour,
    read(from, to) {
      const {first, last} = limits.get();
      const result = new Map();
      if (!first) return result;
      const start = Math.max(Math.floor(from / HOUR) * HOUR, Math.ceil(Date.parse(first) / HOUR) * HOUR);
      const end = Math.min(Math.ceil(to / HOUR) * HOUR, Date.parse(last), Date.now());
      for (let t = start; t + HOUR <= end; t += HOUR) {
        const kwh = readHour(t);
        if (kwh !== null) result.set(iso(t), kwh);
      }
      return result;
    },
    invalidate(observedAt) {
      const time = Date.parse(observedAt);
      for (let t = Math.floor((time - MARGIN) / HOUR) * HOUR; t <= time + MARGIN; t += HOUR) cache.delete(t);
    },
  };
}

function createMeterHours(db) {
  return counterHours(db, 'solaredge_meter_readings', 'grid_import_total_kwh');
}

// A signed power trace can bridge a missing import counter only when it covers the whole hour.
function createPowerFallback(db) {
  const maxGap = 90000;
  const limits = db.prepare('SELECT (SELECT MIN(observed_at) FROM smartmeter_samples) AS first, (SELECT MAX(observed_at) FROM smartmeter_samples) AS last');
  const select = db.prepare('SELECT observed_at, grid_power FROM smartmeter_samples WHERE observed_at BETWEEN ? AND ? ORDER BY observed_at');
  const cache = new Map();

  function integrate(start) {
    const end = start + HOUR;
    let previous, covered = 0, wattMs = 0;
    for (const row of select.iterate(iso(start-maxGap), iso(end+maxGap))) {
      const time = Date.parse(row.observed_at);
      const power = row.grid_power;
      if (previous && Number.isFinite(previous.power) && Number.isFinite(power) && time-previous.time <= maxGap) {
        const a = Math.max(start,previous.time), b = Math.min(end,time);
        if (b > a) {
          const slope = (power-previous.power)/(time-previous.time);
          const left = -(previous.power+slope*(a-previous.time));
          const right = -(previous.power+slope*(b-previous.time));
          const positive = Math.max(0,left) + Math.max(0,right);
          // When flow reverses, only the part on the import side contributes.
          const fraction = left*right < 0 ? positive/(Math.abs(left)+Math.abs(right)) : 1;
          wattMs += positive * (b-a) * fraction / 2;
          covered += b-a;
        }
      }
      if (time >= end) break;
      previous = {time,power};
    }
    return covered === HOUR ? wattMs/(1000*HOUR) : null;
  }

  return {
    fill(from,to,needsGrid,accept) {
      const {first,last} = limits.get();
      if (!first) return;
      const start = Math.max(Math.floor(from/HOUR),Math.ceil(Date.parse(first)/HOUR))*HOUR;
      const end = Math.min(Math.ceil(to/HOUR)*HOUR, Date.parse(last), Date.now());
      for (let t=start; t+HOUR<=end; t+=HOUR) {
        const key = iso(t);
        if (!needsGrid(key)) continue;
        if (!cache.has(t)) {
          if (cache.size >= 24*367) cache.delete(cache.keys().next().value);
          cache.set(t,integrate(t));
        }
        if (cache.get(t) !== null) accept(key,cache.get(t));
      }
    },
    invalidate(observedAt) {
      const time = Date.parse(observedAt);
      for (let t=Math.floor((time-maxGap)/HOUR)*HOUR; t<=time+maxGap; t+=HOUR) cache.delete(t);
    }
  };
}

function createHouseBalance(db) {
  const production = counterHours(db, 'solaredge_inverter_readings', 'pv_production_total_kwh');
  const feedIn = counterHours(db, 'solaredge_meter_readings', 'grid_export_total_kwh');
  return {
    read(start, gridImport, measuredPv, measuredExport) {
      if (!Number.isFinite(gridImport) || gridImport < 0) return null;
      const pv = production.readHour(start) ?? measuredPv;
      const exported = feedIn.readHour(start) ?? measuredExport;
      if (!Number.isFinite(pv) || !Number.isFinite(exported)) return null;
      const house = pv + gridImport - exported;
      return house >= 0 ? house : null;
    },
    invalidateMeter: feedIn.invalidate,
    invalidateInverter: production.invalidate,
  };
}

module.exports = {createMeterHours, createHouseBalance, createPowerFallback};
