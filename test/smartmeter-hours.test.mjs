import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMeterHours} from '../nodes/smartmeter-hours.cjs';
import {effectiveRows} from '../nodes/solaredge-cloud.cjs';
import {calculateRange} from '../nodes/energy-range.cjs';

const start = Date.parse('2026-10-25T00:00:00Z');
const hour = 3600000;
const iso = offset => new Date(start + offset).toISOString();
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE solaredge_meter_readings(observed_at TEXT PRIMARY KEY, grid_import_total_kwh REAL)');
  const insert = db.prepare('INSERT OR REPLACE INTO solaredge_meter_readings VALUES (?,?)');
  const meter = createMeterHours(db);
  return {db, meter, add(offset,kwh) { insert.run(iso(offset),kwh); meter.invalidate(iso(offset)); }};
}

test('Versetzte Grenzen, echte Null, fehlende Grenze und innere Zählerrücksetzung', () => {
  const {db,meter,add} = fixture();
  for (const [offset,kwh] of [[-15000,3],[15000,5],[hour,8],[2*hour,8],[3*hour+90000,10],[4*hour,11]]) add(offset,kwh);
  const read = () => [...meter.read(start,start+4*hour).values()];
  assert.deepEqual(read(),[4,0]);
  add(hour/2,1);
  assert.deepEqual(read(),[0]);
  db.close();
});

test('Netzbezug je Stunde genau einmal, separate Referenz für beide Wiener 02-Uhr-Stunden', () => {
  const {db,meter,add} = fixture();
  [50,53,57,62].forEach((value,i)=>add(i*hour,value));
  const rows = [{interval_start:iso(0),interval_end:iso(hour),grid_import_kwh:2,house_consumption_kwh:5,sample_count:60,energy_status:'online'}];
  const cloud = [{start:start+2*hour,end:start+3*hour,metric:'grid',kwh:1}];
  const range = {from:start,to:start+3*hour};
  const merged = effectiveRows(rows,cloud,new Map(),meter.read(range.from,range.to));
  assert.deepEqual(merged.map(row=>row.source_by_metric.grid),['local','meter','cloud']);
  const tariffs = [20,-10,30].map((price,i)=>({valid_from:iso(i*hour),valid_until:iso((i+1)*hour),price_ct_kwh:price}));
  const {metrics} = calculateRange(merged,tariffs,range);
  assert.equal(metrics.grid.kwh,7);
  assert.equal(metrics.grid.sources.meterKwh,4);
  assert.equal(metrics.grid.costEur,0.3);
  assert.equal(metrics.house.kwh,5);
  assert.equal(metrics.meter.kwh,12);
  assert.equal(metrics.meter.costEur,1.7);
  assert.equal(metrics.meter.pricedCoveragePercent,100);
  db.close();
});

test('Hausverbrauch füllt nur Lücken mit vollständiger Bilanz und erkennt nachgereichte Zählerwerte', async () => {
  const {createHouseBalance} = await import('../nodes/smartmeter-hours.cjs');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE solaredge_inverter_readings(observed_at TEXT PRIMARY KEY, pv_production_total_kwh REAL)');
  db.exec('CREATE TABLE solaredge_meter_readings(observed_at TEXT PRIMARY KEY, grid_export_total_kwh REAL)');
  const pv = db.prepare('INSERT INTO solaredge_inverter_readings VALUES (?,?)');
  const feedIn = db.prepare('INSERT INTO solaredge_meter_readings VALUES (?,?)');
  for (let i=0; i<=3; i++) feedIn.run(iso(i*hour), i);
  for (let i=0; i<=2; i++) pv.run(iso(i*hour), i*3);
  const balance = createHouseBalance(db);
  const grid = new Map([0,1,2].map(i=>[iso(i*hour),2]));
  const cloud = [{start,end:start+hour,metric:'house',kwh:6}];
  const rows = () => effectiveRows([],cloud,new Map(),grid,balance);
  assert.deepEqual(rows().map(r=>r.source_by_metric.house), ['cloud','balance','missing']);
  assert.equal(rows()[1].house_consumption_kwh,4);
  pv.run(iso(3*hour),10);
  balance.invalidateInverter(iso(3*hour));
  assert.equal(rows()[2].house_consumption_kwh,5);
  db.close();
});
