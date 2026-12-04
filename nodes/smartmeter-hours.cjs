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

function createHouseBalance(db) {
  const production = counterHours(db, 'solaredge_inverter_readings', 'pv_production_total_kwh');
  const feedIn = counterHours(db, 'solaredge_meter_readings', 'grid_export_total_kwh');
  return {
    read(start, gridImport) {
      if (!Number.isFinite(gridImport) || gridImport < 0) return null;
      const pv = production.readHour(start);
      const exported = feedIn.readHour(start);
      if (pv === null || exported === null) return null;
      const house = pv + gridImport - exported;
      return house >= 0 ? house : null;
    },
    invalidateMeter: feedIn.invalidate,
    invalidateInverter: production.invalidate,
  };
}

module.exports = {createMeterHours, createHouseBalance};
