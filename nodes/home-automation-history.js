const chargeBilling = require("./wallbox-billing.cjs");
const wallbox = require("./wallbox.cjs");
const smartmeter = require("./smartmeter.cjs");
const { readTrend, trendRequest } = require("./solar-trend.cjs");
const { streamExport, historyStatus } = require("./solar-history-export.cjs");
const { createCloudStore, effectiveRows, compareSources, METRICS } = require("./solaredge-cloud.cjs");
const { monthRange, saveBill, readBill } = require("./monthly-bills.cjs");
const { parseRange, calculateRange, addGridShare } = require("./energy-range.cjs");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { localDay, reconcileSolarEdgeDailyEnergy } = require("./reconcile-solaredge-daily-energy.cjs");

const SENSITIVE_KEY = /password|secret|token|authorization|cookie|credential|api[_-]?key/i;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SOURCE_FRESHNESS_MS = {
  energy: 2 * 60 * 1000,
  solaredgeMeter: 10 * 60 * 1000,
  solaredgeInverterEnergy: 10 * 60 * 1000,
  weather: 2 * HOUR_MS,
  tariff: 70 * 60 * 1000,
};

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SENSITIVE_KEY.test(key))
        .map(([key, item]) => [key, sanitize(item)])
    );
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

function asIso(value, fallback = Date.now()) {
  const date = new Date(value ?? fallback);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(fallback).toISOString();
}

function hourStartIso(value) {
  const date = new Date(value);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function sortDashboardRows(rows) {
  return [...rows].sort((left, right) => String(left.key).localeCompare(String(right.key)));
}

module.exports = function registerHistoryStore(RED) {
  let activeDatabasePath = null, loadRuntime, galleryRuntime;
  const gallery=require('./gallery-http.cjs');
  if(RED.httpNode?.post)gallery.register(RED.httpNode,()=>galleryRuntime);
  const loads=require('./load-devices.cjs');
  if(RED.httpNode?.post)loads.register(RED.httpNode,()=>loadRuntime);
  if (RED.httpNode?.get) {
    for (const format of ['csv','md']) {
      RED.httpNode.get('/home-automation/solar/export.'+format, (request,response) => {
        if(!activeDatabasePath) return response.status(503).json({error:'Historie nicht verfügbar.'});
        return streamExport(activeDatabasePath,request,response,format);
      });
    }
    RED.httpNode.get('/home-automation/solar/trend', (request,response) => {
      if(!activeDatabasePath) return response.status(503).json({error:'Historie nicht verfügbar.'});
      try { trendRequest(request.query); }
      catch(error) { return response.status(400).json({error:error.message}); }
      try { response.set('Cache-Control','no-store'); response.json(readTrend(activeDatabasePath,request.query)); }
      catch { response.status(500).json({error:'Trenddaten konnten nicht gelesen werden.'}); }
    });
    for (const [name, source] of Object.entries({smartmeter, wallbox})) {
      RED.httpNode.get('/home-automation/' + name, (request, response) => {
        if (!activeDatabasePath) return response.status(503).json({error: 'Messarchiv nicht verfügbar.'});
        let spec, db;
        try { spec = source.trendQuery(request.query); }
        catch (error) { return response.status(400).json({error: error.message}); }
        try {
          db = new DatabaseSync(activeDatabasePath, {readOnly: true});
          response.set('Cache-Control', 'no-store').json(source.readDashboard(db, spec));
        } catch {
          response.status(500).json({error: 'Messarchiv nicht lesbar.'});
        } finally { db?.close(); }
      });
    }
    RED.httpNode.post?.('/home-automation/wallbox/sessions/:id', require('express').json({limit:'4kb'}), (req,res)=>{
      if (!activeDatabasePath) return res.status(503).json({error:'Messarchiv nicht verfügbar.'});
      const origin=req.headers.origin;
      if (!req.is('application/json') || (origin && !['http://'+req.get('host'),'https://'+req.get('host')].includes(origin)))
        return res.status(403).json({error:'Ungültiger Aufruf.'});
      let db;
      try {
        db=new DatabaseSync(activeDatabasePath);
        db.exec('PRAGMA busy_timeout=3000');
        res.json(chargeBilling.saveDetails(db,Number(req.params.id),req.body));
      } catch(e){res.status(e.status || 500).json({error:e.status ? e.message : 'Speichern fehlgeschlagen.'});}
      finally{db?.close();}
    });
    for (const asset of ['meter-trend.mjs','meter-dashboard.css']) {
      RED.httpNode.get('/home-automation/' + asset, (_request,response) => {
        response.set('Cache-Control','no-cache').sendFile(path.join(__dirname,asset));
      });
    }
    RED.httpNode.get('/home-automation/solar/history-status', (_request,response) => {
      if(!activeDatabasePath) return response.status(503).json({error:'Historie nicht verfügbar.'});
      try { response.set('Cache-Control','no-store'); response.json(historyStatus(activeDatabasePath)); }
      catch { response.status(500).json({error:'Historienstatus nicht lesbar.'}); }
    });
  }
  function HistoryStoreNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const relativePath = config.databasePath || "projects/NODE_RED_HOME_AUTOMATION_SOLAR/data/home-automation.sqlite";
    const databasePath = path.resolve(RED.settings.userDir, relativePath);
    const backupDirectory = path.join(path.dirname(databasePath), "backups");
    const retentionDays = Math.max(1, Number(config.backupRetention || 31));

    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.mkdirSync(backupDirectory, { recursive: true });
    const database = new DatabaseSync(databasePath);
    database.exec(fs.readFileSync(path.join(__dirname, "home-automation-history.schema.sql"), "utf8"));

    // Vertragliche Fixpreise haben keinen Börsenkurs. Alte Archive behalten alle Tarifzeilen.
    if (database.prepare("PRAGMA table_info(tariff_slots)").all().some(c => c.name === "market_price_eur_mwh" && c.notnull)) {
      database.exec(`BEGIN IMMEDIATE;
        ALTER TABLE tariff_slots RENAME TO tariff_slots_old;
        CREATE TABLE tariff_slots(valid_from TEXT PRIMARY KEY, valid_until TEXT NOT NULL,
          provider TEXT NOT NULL, market_price_eur_mwh REAL, price_ct_kwh REAL NOT NULL,
          fetched_at TEXT NOT NULL, raw_json TEXT NOT NULL);
        INSERT INTO tariff_slots SELECT * FROM tariff_slots_old;
        DROP TABLE tariff_slots_old;
        CREATE INDEX tariff_slots_valid_until_idx ON tariff_slots(valid_until);
        COMMIT;`);
    }
    const billing = chargeBilling.createBilling(database);
    const writeWallbox = wallbox.createSampleWriter(database,billing);
    const readWallboxFraction = chargeBilling.createWallboxShareReader(database);
    const lastWallbox = database.prepare('SELECT observed_at,state,error_code FROM wallbox_samples ORDER BY observed_at DESC LIMIT 1');
    node.latestWallboxStatus = () => lastWallbox.get();
    const writeSmartmeter = smartmeter.createSampleWriter(database);
    loads.initialize(database);
    const monitor=loads.lightMonitor(database,message=>node.warn(message),{
      notify:message=>node.send({topic:'load/night/notice',payload:message})
    });
    const loadCloud=loads.cloudWorker(database,message=>node.warn(message));
    loadRuntime={db:database,monitor};
    const recognition=loads.background(database,loadRuntime,message=>node.warn(message));
    const galleryService=gallery.runtime(database,RED.settings.userDir,message=>node.warn(message));
    galleryRuntime=galleryService;
    node.stopGallery = () => galleryService.manager.command({action:'stop'});
    node.voiceGallery = async (on,learnedId) => {
      const current = galleryService.manager.voiceState();
      if (current.active === 'teach') throw Error('Ein Galerie-Lernlauf ist aktiv.');
      if (!on) return node.stopGallery();
      if (current.active === 'effect' && current.learnedId === learnedId) return;
      if (current.active) await node.stopGallery();
      return galleryService.manager.command({action:'effect',learnedId});
    };
    node.galleryVoiceOptions = () => galleryService.manager.voiceState().learned;
    const insights=require('./load-insights.cjs');
    let lastRecognition=0;
    activeDatabasePath = databasePath;
    const insertPowerSample = database.prepare(`INSERT OR IGNORE INTO solar_power_samples
      (observed_at,received_at,online,pv_power_w,house_consumption_w,grid_import_w,grid_export_w,raw_json)
      VALUES (?,?,?,?,?,?,?,?)`);
    let lastPowerSampleMs = null;
    let lastPowerOnline = null;
    const powerNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;

    const cloud = createCloudStore(database, {
      siteId: config.cloudSiteId || process.env.SOLAREDGE_SITE_ID || '',
      apiKey: node.credentials?.cloudApiKey || process.env.SOLAREDGE_API_KEY || '',
      auto: config.cloudAuto !== false,
    });
    let cloudClosed = false;
    const coverageRead=database.prepare('SELECT * FROM local_energy_coverage WHERE interval_start>=? AND interval_start<?');
    const coverageWrite=database.prepare('INSERT OR REPLACE INTO local_energy_coverage(interval_start,covered_ms) VALUES (?,?)');
    const localRowsFor=(from,to)=>database.prepare('SELECT * FROM hourly_snapshots WHERE interval_start<? AND interval_end>? ORDER BY interval_start').all(to,from);
    function coverageFor(from,to){return new Map(coverageRead.all(from,to).map(r=>[r.interval_start,r.covered_ms]));}
    const {createMeterHours, createHouseBalance, createPowerFallback} = require('./smartmeter-hours.cjs');
    const meterHours = createMeterHours(database);
    const powerFallback = createPowerFallback(database);
    const houseBalance = createHouseBalance(database);
    function mergedRows(from,to,local=localRowsFor(from,to)){
      return effectiveRows(local,cloud.rows(Date.parse(from),Date.parse(to)),coverageFor(new Date(Math.floor(Date.parse(from)/HOUR_MS)*HOUR_MS).toISOString(),to),
        meterHours.read(Date.parse(from),Date.parse(to)),houseBalance,powerFallback,{from:Date.parse(from),to:Date.parse(to)});
    }
    loadRuntime.houseUsage=(from,to)=>require('./load-ledger.cjs').houseUsage(
      mergedRows(new Date(Math.floor(from/HOUR_MS)*HOUR_MS).toISOString(),new Date(to).toISOString()),from,to);
    function measuredRange(range, includeTrend=false, includeSplit=false){
      const from=new Date(range.from).toISOString(),to=new Date(range.to).toISOString();
      const tariffs=database.prepare('SELECT * FROM tariff_slots WHERE valid_from<? AND valid_until>? ORDER BY valid_from').all(to,from);
      return calculateRange(mergedRows(from,to),tariffs,range,includeTrend,includeSplit ? readWallboxFraction : undefined);
    }
    function rangeResult(range){
      return {...measuredRange(range,true,true),cloud:cloud.status()};
    }
    function compareCosts(comparison,range){
      const from=new Date(range.from).toISOString(),to=new Date(range.to).toISOString();
      const tariffs=database.prepare('SELECT * FROM tariff_slots WHERE valid_from<? AND valid_until>? ORDER BY valid_from').all(to,from);
      const result={};
      for(const metric of ['grid','house']){
        const key=METRICS[metric],pairs=comparison.intervals.filter(i=>i.metrics[metric].localValid&&i.metrics[metric].cloudKwh!==null);
        const calculate=source=>calculateRange(pairs.map(i=>({interval_start:i.from,interval_end:i.to,[key]:i.metrics[metric][source+'Kwh'],source_by_metric:{[metric]:source==='local'?'local':'cloud'}})),tariffs,range).metrics[metric];
        result[metric]={local:calculate('local'),cloud:calculate('cloud')};
      }
      return result;
    }
    async function refreshCloud(){
      const end=Date.now(),days=Math.max(1,Math.min(366,Number(config.cloudLookbackDays)||7));
      await cloud.sync(end-days*DAY_MS,end);
    }
    // No network activity until credentials exist. One serialized, cached sync every six hours.
    let cloudTimer=null,cloudStart=null;
    if(cloud.status().auto){cloudStart=setTimeout(()=>{if(!cloudClosed)refreshCloud().catch(()=>{});},15000);cloudStart.unref?.();cloudTimer=setInterval(()=>{if(!cloudClosed)refreshCloud().catch(()=>{});},6*HOUR_MS);cloudTimer.unref?.();}

    const insertEvent = database.prepare(`
      INSERT INTO telemetry_events (observed_at, received_at, source, topic, event_type, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertTariff = database.prepare(`
      INSERT OR REPLACE INTO tariff_slots
        (valid_from, valid_until, provider, market_price_eur_mwh, price_ct_kwh, fetched_at, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const queryEvents = database.prepare(`
      SELECT id, observed_at, received_at, source, topic, event_type, payload_json
      FROM telemetry_events
      WHERE observed_at >= COALESCE(?, observed_at)
        AND observed_at <= COALESCE(?, observed_at)
        AND topic = COALESCE(?, topic)
      ORDER BY observed_at DESC
      LIMIT ?
    `);
    const upsertSource = database.prepare(`
      INSERT INTO source_state (source, observed_at, received_at, status, error_text, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        observed_at = excluded.observed_at,
        received_at = excluded.received_at,
        status = excluded.status,
        error_text = excluded.error_text,
        payload_json = excluded.payload_json
    `);
    const selectSources = database.prepare(`
      SELECT source, observed_at, received_at, status, error_text, payload_json
      FROM source_state
      ORDER BY source
    `);
    const selectSource = database.prepare(`
      SELECT source, observed_at, received_at, status, error_text, payload_json
      FROM source_state WHERE source = ?
    `);
    const selectTariffAt = database.prepare(`
      SELECT valid_from, valid_until, provider, market_price_eur_mwh, price_ct_kwh, fetched_at, raw_json
      FROM tariff_slots
      WHERE valid_from <= ? AND valid_until > ?
      ORDER BY valid_from DESC
      LIMIT 1
    `);
    const selectSnapshot = database.prepare(`
      SELECT * FROM hourly_snapshots WHERE interval_start = ?
    `);
    const upsertSnapshot = database.prepare(`
      INSERT INTO hourly_snapshots (
        interval_start, interval_end, captured_at,
        energy_status, weather_status, tariff_status,
        pv_energy_kwh, house_consumption_kwh, grid_import_kwh, grid_export_kwh,
        energy_cost_eur, market_price_ct_kwh,
        temperature_c, cloud_cover_percent, sunshine_percent,
        precipitation_probability_percent, sample_count, data_quality
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(interval_start) DO UPDATE SET
        interval_end = excluded.interval_end,
        captured_at = excluded.captured_at,
        energy_status = excluded.energy_status,
        weather_status = excluded.weather_status,
        tariff_status = excluded.tariff_status,
        pv_energy_kwh = excluded.pv_energy_kwh,
        house_consumption_kwh = excluded.house_consumption_kwh,
        grid_import_kwh = excluded.grid_import_kwh,
        grid_export_kwh = excluded.grid_export_kwh,
        energy_cost_eur = excluded.energy_cost_eur,
        market_price_ct_kwh = excluded.market_price_ct_kwh,
        temperature_c = excluded.temperature_c,
        cloud_cover_percent = excluded.cloud_cover_percent,
        sunshine_percent = excluded.sunshine_percent,
        precipitation_probability_percent = excluded.precipitation_probability_percent,
        sample_count = excluded.sample_count,
        data_quality = excluded.data_quality
    `);
    const querySnapshots = database.prepare(`
      SELECT * FROM hourly_snapshots
      WHERE interval_start >= ? AND interval_start < ?
      ORDER BY interval_start
    `);
    const queryTariffs = database.prepare(`
      SELECT valid_from, valid_until, provider, market_price_eur_mwh, price_ct_kwh, fetched_at
      FROM tariff_slots
      WHERE valid_from >= ? AND valid_from < ?
      ORDER BY valid_from
    `);
    const insertSolarEdgeReading = database.prepare(`
      INSERT OR REPLACE INTO solaredge_meter_readings
        (observed_at, local_day, grid_import_total_kwh, grid_export_total_kwh, scale_factor, raw_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const selectSolarEdgeReadingsForDay = database.prepare(`
      SELECT * FROM solaredge_meter_readings WHERE local_day = ? ORDER BY observed_at
    `);
    const selectPreviousSolarEdgeReading = database.prepare(`
      SELECT * FROM solaredge_meter_readings
      WHERE local_day < ? ORDER BY observed_at DESC LIMIT 1
    `);
    const insertSolarEdgeInverterReading = database.prepare(`
      INSERT OR REPLACE INTO solaredge_inverter_readings
        (observed_at, local_day, pv_production_total_kwh, scale_factor, raw_json)
      VALUES (?, ?, ?, ?, ?)
    `);
    const selectSolarEdgeInverterReadingsForDay = database.prepare(`
      SELECT * FROM solaredge_inverter_readings WHERE local_day = ? ORDER BY observed_at
    `);
    const selectPreviousSolarEdgeInverterReading = database.prepare(`
      SELECT * FROM solaredge_inverter_readings
      WHERE local_day < ? ORDER BY observed_at DESC LIMIT 1
    `);
    const upsertDailyReconciliation = database.prepare(`
      INSERT INTO daily_energy_reconciliation (
        day, quality, baseline_kind, baseline_observed_at, latest_observed_at,
        meter_import_kwh, meter_export_kwh, integrated_import_kwh, integrated_export_kwh,
        import_difference_kwh, export_difference_kwh, fallback_import_kwh, fallback_export_kwh,
        average_tariff_ct_kwh, integrated_import_cost_eur,
        import_comparison_cost_eur, export_comparison_value_eur, calculated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET
        quality = excluded.quality,
        baseline_kind = excluded.baseline_kind,
        baseline_observed_at = excluded.baseline_observed_at,
        latest_observed_at = excluded.latest_observed_at,
        meter_import_kwh = excluded.meter_import_kwh,
        meter_export_kwh = excluded.meter_export_kwh,
        integrated_import_kwh = excluded.integrated_import_kwh,
        integrated_export_kwh = excluded.integrated_export_kwh,
        import_difference_kwh = excluded.import_difference_kwh,
        export_difference_kwh = excluded.export_difference_kwh,
        fallback_import_kwh = excluded.fallback_import_kwh,
        fallback_export_kwh = excluded.fallback_export_kwh,
        average_tariff_ct_kwh = excluded.average_tariff_ct_kwh,
        integrated_import_cost_eur = excluded.integrated_import_cost_eur,
        import_comparison_cost_eur = excluded.import_comparison_cost_eur,
        export_comparison_value_eur = excluded.export_comparison_value_eur,
        calculated_at = excluded.calculated_at
    `);
    const selectDailyReconciliations = database.prepare(`
      SELECT * FROM daily_energy_reconciliation ORDER BY day
    `);
    const upsertDailyEnergyBalance = database.prepare(`
      INSERT INTO daily_energy_balance (
        day, quality, baseline_observed_at, latest_observed_at,
        meter_pv_production_kwh, meter_house_consumption_kwh,
        integrated_pv_production_kwh, integrated_house_consumption_kwh,
        pv_difference_kwh, house_difference_kwh,
        fallback_pv_production_kwh, fallback_house_consumption_kwh, calculated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET
        quality = excluded.quality,
        baseline_observed_at = excluded.baseline_observed_at,
        latest_observed_at = excluded.latest_observed_at,
        meter_pv_production_kwh = excluded.meter_pv_production_kwh,
        meter_house_consumption_kwh = excluded.meter_house_consumption_kwh,
        integrated_pv_production_kwh = excluded.integrated_pv_production_kwh,
        integrated_house_consumption_kwh = excluded.integrated_house_consumption_kwh,
        pv_difference_kwh = excluded.pv_difference_kwh,
        house_difference_kwh = excluded.house_difference_kwh,
        fallback_pv_production_kwh = excluded.fallback_pv_production_kwh,
        fallback_house_consumption_kwh = excluded.fallback_house_consumption_kwh,
        calculated_at = excluded.calculated_at
    `);
    const selectDailyEnergyBalance = database.prepare(`
      SELECT * FROM daily_energy_balance WHERE day = ?
    `);

    const todayCounterBalance = database.prepare(`
      SELECT b.meter_house_consumption_kwh AS houseKwh, r.meter_import_kwh AS gridKwh,
        min(b.latest_observed_at,r.latest_observed_at) AS observedAt
      FROM daily_energy_balance b JOIN daily_energy_reconciliation r USING(day)
      WHERE b.day=$day AND b.quality='anchored' AND r.quality='anchored'
        AND b.baseline_observed_at BETWEEN $earliest AND $midnight
        AND r.baseline_observed_at BETWEEN $earliest AND $midnight
        AND abs(unixepoch(b.latest_observed_at)-unixepoch(r.latest_observed_at))<=90
    `);

    let energyAccumulator = null;
    let lastEnergySourceWriteMs = 0;
    let lastEnergyOnlineState = null;

    function parsedSource(source) {
      const row = selectSource.get(source);
      if (!row) return null;
      return { ...row, payload: JSON.parse(row.payload_json) };
    }

    function sourceStatus(source, nowMs = Date.now()) {
      const row = parsedSource(source);
      const freshness = SOURCE_FRESHNESS_MS[source] || HOUR_MS;
      const ageMs = row ? Math.max(0, nowMs - new Date(row.observed_at).getTime()) : null;
      const online = Boolean(row) && row.status === "online" && Number.isFinite(ageMs) && ageMs <= freshness;
      return {
        source,
        status: online ? "online" : "offline",
        observedAt: row?.observed_at || null,
        receivedAt: row?.received_at || null,
        ageMinutes: ageMs === null ? null : Math.round(ageMs / 6000) / 10,
        error: online ? "" : (row?.error_text || (row ? "Daten veraltet" : "Noch keine Daten empfangen")),
        payload: row?.payload || null,
      };
    }

    function storeSource(source, payload, observedAt, online, errorText = "") {
      const receivedAt = new Date().toISOString();
      upsertSource.run(
        source,
        observedAt,
        receivedAt,
        online ? "online" : "offline",
        online ? "" : String(errorText || "Quelle offline"),
        JSON.stringify(payload)
      );
    }

    function accumulatorFor(timestampMs) {
      const intervalStart = hourStartIso(timestampMs);
      if (energyAccumulator?.intervalStart === intervalStart) return energyAccumulator;
      if (energyAccumulator) persistEnergyAccumulator();
      const existing = selectSnapshot.get(intervalStart);
      energyAccumulator = {
        intervalStart,
        intervalEnd: new Date(new Date(intervalStart).getTime() + HOUR_MS).toISOString(),
        pvWh: finite(existing?.pv_energy_kwh) * 1000,
        houseWh: finite(existing?.house_consumption_kwh) * 1000,
        importWh: finite(existing?.grid_import_kwh) * 1000,
        exportWh: finite(existing?.grid_export_kwh) * 1000,
        costEur: finite(existing?.energy_cost_eur),
        sampleCount: finite(existing?.sample_count),
        last: null,
        coveredMs: database.prepare('SELECT covered_ms FROM local_energy_coverage WHERE interval_start=?').get(intervalStart)?.covered_ms || 0,
        coverageKnown: !existing || !!database.prepare('SELECT covered_ms FROM local_energy_coverage WHERE interval_start=?').get(intervalStart),
      };
      return energyAccumulator;
    }

    function integrateEnergy(payload) {
      const timestampMs = new Date(payload.timestamp ?? payload.UpdatedAt ?? Date.now()).getTime();
      const sampleTimeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
      const accumulator = accumulatorFor(sampleTimeMs);
      const online = payload.OnlineFlag !== false && !payload.OfflineFlag;
      const sample = {
        timestampMs: sampleTimeMs,
        online,
        pvW: Math.max(0, finite(payload.PvPowerWatt)),
        houseW: Math.max(0, finite(payload.HouseConsumptionWatt)),
        importW: Math.max(0, finite(payload.GridImportWatt)),
        exportW: Math.max(0, finite(payload.FeedInWatt ?? payload.ExcessPowerWatt)),
      };
      const previous = accumulator.last;
      if (previous && previous.online && sample.online) {
        const elapsedHours = (sample.timestampMs - previous.timestampMs) / HOUR_MS;
        if (elapsedHours > 0 && elapsedHours <= 5 / 60) {
          accumulator.coveredMs += elapsedHours * HOUR_MS;
          const trapezoidWh = (left, right) => ((left + right) / 2) * elapsedHours;
          accumulator.pvWh += trapezoidWh(previous.pvW, sample.pvW);
          accumulator.houseWh += trapezoidWh(previous.houseW, sample.houseW);
          const importWh = trapezoidWh(previous.importW, sample.importW);
          accumulator.importWh += importWh;
          accumulator.exportWh += trapezoidWh(previous.exportW, sample.exportW);
          const tariff = selectTariffAt.get(asIso(sample.timestampMs), asIso(sample.timestampMs));
          if (tariff) accumulator.costEur += (importWh / 1000) * (finite(tariff.price_ct_kwh) / 100);
        }
      }
      accumulator.last = sample;
      accumulator.sampleCount += 1;
      return { online, observedAt: asIso(sampleTimeMs) };
    }

    function persistEnergyAccumulator() {
      if (!energyAccumulator) return null;
      const nowMs = Date.now();
      const energy = sourceStatus("energy", nowMs);
      const weather = sourceStatus("weather", nowMs);
      const tariff = selectTariffAt.get(energyAccumulator.intervalStart, energyAccumulator.intervalStart)
        || selectTariffAt.get(new Date().toISOString(), new Date().toISOString());
      const tariffOnline = Boolean(tariff) && nowMs - new Date(tariff.fetched_at).getTime() <= SOURCE_FRESHNESS_MS.tariff;
      const weatherPayload = weather.payload || {};
      const quality = energy.status === "online" && tariffOnline
        ? (weather.status === "online" ? "complete" : "weather_offline")
        : "offline";
      upsertSnapshot.run(
        energyAccumulator.intervalStart,
        energyAccumulator.intervalEnd,
        new Date().toISOString(),
        energy.status,
        weather.status,
        tariffOnline ? "online" : "offline",
        energyAccumulator.pvWh / 1000,
        energyAccumulator.houseWh / 1000,
        energyAccumulator.importWh / 1000,
        energyAccumulator.exportWh / 1000,
        energyAccumulator.costEur,
        tariff?.price_ct_kwh ?? null,
        weatherPayload.Current?.TemperatureC ?? null,
        weatherPayload.Current?.CloudCoverPercent ?? null,
        weatherPayload.ActualSunshineLastHourPercent ?? weatherPayload.ActualSunshineLastHour ?? null,
        weatherPayload.ForecastNext6Hours?.[0]?.PrecipitationProbabilityPercent ?? null,
        energyAccumulator.sampleCount,
        quality
      );
      if(energyAccumulator.coverageKnown)coverageWrite.run(energyAccumulator.intervalStart,energyAccumulator.coveredMs);
      return selectSnapshot.get(energyAccumulator.intervalStart);
    }

    function roughDayRange(day) {
      const center = new Date(`${day}T12:00:00Z`).getTime();
      return {
        from: new Date(center - 36 * HOUR_MS).toISOString(),
        to: new Date(center + 36 * HOUR_MS).toISOString(),
      };
    }

    function calculateDailyReconciliation(day) {
      persistEnergyAccumulator();
      const readings = selectSolarEdgeReadingsForDay.all(day);
      if (!readings.length) return null;
      const productionReadings = selectSolarEdgeInverterReadingsForDay.all(day);
      const roughRange = roughDayRange(day);
      const snapshots = querySnapshots.all(roughRange.from, roughRange.to)
        .filter((row) => localDay(row.interval_start) === day);
      const tariffs = queryTariffs.all(roughRange.from, roughRange.to)
        .filter((row) => localDay(row.valid_from) === day);
      const integrated = snapshots.reduce((totals, row) => ({
        pvProductionKWh: totals.pvProductionKWh + finite(row.pv_energy_kwh),
        houseConsumptionKWh: totals.houseConsumptionKWh + finite(row.house_consumption_kwh),
        gridImportKWh: totals.gridImportKWh + finite(row.grid_import_kwh),
        gridExportKWh: totals.gridExportKWh + finite(row.grid_export_kwh),
        gridImportCostEur: totals.gridImportCostEur + finite(row.energy_cost_eur),
      }), { pvProductionKWh: 0, houseConsumptionKWh: 0, gridImportKWh: 0, gridExportKWh: 0, gridImportCostEur: 0 });
      const tariffValues = tariffs.map((row) => Number(row.price_ct_kwh)).filter(Number.isFinite);
      const averageTariffCtPerKWh = integrated.gridImportKWh > 0
        ? integrated.gridImportCostEur / integrated.gridImportKWh * 100
        : tariffValues.length
          ? tariffValues.reduce((sum, value) => sum + value, 0) / tariffValues.length
          : null;
      const result = reconcileSolarEdgeDailyEnergy({
        day,
        firstReading: readings[0],
        previousReading: selectPreviousSolarEdgeReading.get(day),
        lastReading: readings.at(-1),
        firstProductionReading: productionReadings[0],
        previousProductionReading: selectPreviousSolarEdgeInverterReading.get(day),
        lastProductionReading: productionReadings.at(-1),
        integrated,
        averageTariffCtPerKWh,
      });
      upsertDailyReconciliation.run(
        result.day,
        result.quality,
        result.baselineKind,
        result.baselineObservedAt,
        result.latestObservedAt,
        result.meterImportKWh,
        result.meterExportKWh,
        result.integratedImportKWh,
        result.integratedExportKWh,
        result.importDifferenceKWh,
        result.exportDifferenceKWh,
        result.fallbackImportKWh,
        result.fallbackExportKWh,
        result.averageTariffCtPerKWh,
        result.integratedImportCostEur,
        result.importComparisonCostEur,
        result.exportComparisonValueEur,
        new Date().toISOString()
      );
      upsertDailyEnergyBalance.run(
        result.day,
        result.quality,
        result.productionBaselineObservedAt,
        result.productionLatestObservedAt,
        result.meterPvProductionKWh,
        result.meterHouseConsumptionKWh,
        result.integratedPvProductionKWh,
        result.integratedHouseConsumptionKWh,
        result.pvDifferenceKWh,
        result.houseDifferenceKWh,
        result.fallbackPvProductionKWh,
        result.fallbackHouseConsumptionKWh,
        new Date().toISOString()
      );
      return result;
    }

    function reconciliationFromRow(row) {
      if (!row) return null;
      const balance = selectDailyEnergyBalance.get(row.day);
      return {
        day: row.day,
        quality: row.quality,
        baselineKind: row.baseline_kind,
        baselineObservedAt: row.baseline_observed_at,
        latestObservedAt: row.latest_observed_at,
        meterImportKWh: row.meter_import_kwh,
        meterExportKWh: row.meter_export_kwh,
        integratedImportKWh: row.integrated_import_kwh,
        integratedExportKWh: row.integrated_export_kwh,
        importDifferenceKWh: row.import_difference_kwh,
        exportDifferenceKWh: row.export_difference_kwh,
        fallbackImportKWh: row.fallback_import_kwh,
        fallbackExportKWh: row.fallback_export_kwh,
        averageTariffCtPerKWh: row.average_tariff_ct_kwh,
        integratedImportCostEur: row.integrated_import_cost_eur,
        importComparisonCostEur: row.import_comparison_cost_eur,
        exportComparisonValueEur: row.export_comparison_value_eur,
        energyBalanceAvailable: ["anchored", "estimated-boundary"].includes(row.quality),
        meterPvProductionKWh: balance?.meter_pv_production_kwh ?? null,
        meterHouseConsumptionKWh: balance?.meter_house_consumption_kwh ?? null,
        integratedPvProductionKWh: balance?.integrated_pv_production_kwh ?? 0,
        integratedHouseConsumptionKWh: balance?.integrated_house_consumption_kwh ?? 0,
        pvDifferenceKWh: balance?.pv_difference_kwh ?? null,
        houseDifferenceKWh: balance?.house_difference_kwh ?? null,
        fallbackPvProductionKWh: balance?.fallback_pv_production_kwh ?? null,
        fallbackHouseConsumptionKWh: balance?.fallback_house_consumption_kwh ?? null,
        calculatedAt: row.calculated_at,
      };
    }

    function periodRange(period, anchorValue) {
      const anchor = new Date(anchorValue || Date.now());
      const year = anchor.getFullYear();
      const month = anchor.getMonth();
      const day = anchor.getDate();
      let from;
      let to;
      if (period === "day") {
        from = new Date(year, month, day);
        to = new Date(year, month, day + 1);
      } else if (period === "year") {
        from = new Date(year, 0, 1);
        to = new Date(year + 1, 0, 1);
      } else {
        from = new Date(year, month, 1);
        to = new Date(year, month + 1, 1);
      }
      return { from: from.toISOString(), to: to.toISOString() };
    }

    let cachedDailySummary;
    function dailySummary(now) {
      const cutoff = Math.floor(now / HOUR_MS) * HOUR_MS;
      if (cachedDailySummary?.cutoff === cutoff && now < cachedDailySummary.refreshAt) {
        return cachedDailySummary.value;
      }
      const midnight = new Date(periodRange("day", now).from);
      const duration = cutoff - midnight.getTime();
      const samples = [];
      for (let offset = 0; duration > 0 && offset <= 7; offset++) {
        const start = new Date(midnight);
        start.setDate(start.getDate() - offset);
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        if (start.getTime() + duration > end.getTime()) continue;
        samples.push(measuredRange({ from: start.getTime(), to: start.getTime() + duration },false,offset === 0).metrics);
      }
      function indicator(metric, field, coverage) {
        const today = samples[0]?.[metric];
        const amount = today?.[field] ?? null;
        const previous = samples.slice(1).map(sample => sample[metric])
          .filter(item => item[coverage] === 100 && Number.isFinite(item[field]));
        const average = previous.length ? previous.reduce((total, item) => total + item[field], 0) / previous.length : null;
        let level = "unknown";
        if (amount !== null && today[coverage] === 100 && previous.length >= 3) {
          const margin = Math.abs(average) * 0.2;
          level = amount < average - margin ? "cheap" : amount > average + margin ? "expensive" : "medium";
        }
        return { amount, average, days: previous.length, partial: amount !== null && today[coverage] < 100, level };
      }
      const value = {
        untilLocal: new Date(cutoff).toLocaleTimeString("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" }),
        house: indicator("house", "kwh", "coveragePercent"),
        cost: indicator("grid", "costEur", "pricedCoveragePercent"),
        split: samples[0]?.grid.split,
        meter: samples[0]?.meter,
        meterFillKwh: samples[0]?.grid.sources.meterKwh,
        houseFillKwh: samples[0]?.house.sources.meterKwh,
      };
      cachedDailySummary = { cutoff, refreshAt: now + 5 * 60000, value };
      return value;
    }

    let cachedMonthlySummary;
    function monthlySummary(now) {
      const cutoff = Math.floor(now / HOUR_MS) * HOUR_MS;
      if (cachedMonthlySummary?.cutoff === cutoff && now < cachedMonthlySummary.refreshAt) {
        return cachedMonthlySummary.value;
      }
      const from = Date.parse(periodRange("month", now).from);
      const metrics = cutoff > from ? measuredRange({ from, to: cutoff },false,true).metrics : null;
      const value = {
        untilLocal: new Date(cutoff).toLocaleString("de-AT", {
          timeZone: "Europe/Vienna", day: "2-digit", month: "2-digit", year: "numeric",
          hour: "2-digit", minute: "2-digit",
        }),
        elapsedHours: (cutoff-from)/HOUR_MS,
        split: metrics?.grid.split,
        gridPriceCtKwh: metrics?.grid.priceCtKwh ?? null,
        houseKwh: metrics?.house.kwh ?? null,
        houseCoverage: metrics?.house.coveragePercent ?? 0,
        gridCostEur: metrics?.grid.costEur ?? null,
        meter: metrics?.meter,
        meterFillKwh: metrics?.grid.sources.meterKwh,
        houseFillKwh: metrics?.house.sources.meterKwh,
        costCoverage: metrics?.grid.pricedCoveragePercent ?? 0,
      };
      cachedMonthlySummary = { cutoff, refreshAt: now + 5 * 60000, value };
      return value;
    }

    function buildDashboard(request = {}) {
      persistEnergyAccumulator();
      const period = ["day", "month", "year"].includes(request.period) ? request.period : "month";
      const range = periodRange(period, request.anchor);
      const snapshots = mergedRows(range.from, range.to, querySnapshots.all(range.from, range.to));
      const cloudState=cloud.status();
      const tariffRows = queryTariffs.all(range.from, range.to);
      const keyFormatter = period === "day"
        ? new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" })
        : period === "year"
          ? new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", month: "long" })
          : new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", weekday: "short", day: "2-digit", month: "2-digit" });
      const groups = new Map();
      const periodSplit = {};
      const groupKey = (intervalStart) => period === "day"
        ? intervalStart
        : period === "year"
          ? new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit" }).format(new Date(intervalStart))
          : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(intervalStart));
      const observedIntervalGroupKey = (intervalStart) => period === "day" ? localDay(intervalStart) : groupKey(intervalStart);
      const recordedGroupKeys = new Set([
        ...snapshots.map((row) => observedIntervalGroupKey(row.interval_start)),
        ...tariffRows.map((row) => observedIntervalGroupKey(row.valid_from)),
      ]);
      const getGroup = (intervalStart) => {
        const key = groupKey(intervalStart);
        const group = groups.get(key) || {
          key,
          label: keyFormatter.format(new Date(intervalStart)),
          pvEnergyKWh: 0,
          houseConsumptionKWh: 0,
          gridImportKWh: 0,
          gridExportKWh: 0,
          energyCostEur: 0,
          gridImportCostEur: 0,
          temperatures: [],
          sunshine: [],
          offlineCount: 0,
          weatherOfflineCount: 0,
          energyOfflineCount: 0,
          tariffOfflineCount: 0,
          recordedHourCount: 0,
          gridCostHourCount: 0,
          gridPricedKWh: 0,
          split: {},
          cloudHourCount: 0,
          meterHourCount: 0,
          balanceHourCount: 0,
          hours: [],
        };
        groups.set(key, group);
        return group;
      };
      for (const row of snapshots) {
        const sourceValues=Object.values(row.source_by_metric||{}),cloudUsed=sourceValues.includes('cloud');
        let pricedMetrics=null;
        const meterUsed = ["meter","meter-power"].includes(row.source_by_metric.grid);
        const balanceUsed = ["balance","balance-power"].includes(row.source_by_metric.house);
        if(cloudUsed || meterUsed || balanceUsed || row.tariff_status !== 'online'){
          const tariffs=database.prepare('SELECT * FROM tariff_slots WHERE valid_from<? AND valid_until>? ORDER BY valid_from').all(row.interval_end,row.interval_start);
          const m=calculateRange([row],tariffs,{from:Date.parse(row.interval_start),to:Date.parse(row.interval_end)}).metrics;
          pricedMetrics=m;row.energy_cost_eur=m.grid.costEur;row.market_price_ct_kwh=m.house.priceCtKwh??m.grid.priceCtKwh??(tariffs.length===1?tariffs[0].price_ct_kwh:null);
          row.energy_status=sourceValues.includes('missing')?'partial':'online';
          row.tariff_status=m.grid.pricedCoveragePercent===100 || m.house.pricedCoveragePercent===100 ? 'online':'offline';
        }
        const group = getGroup(row.interval_start);
        const tariffCtPerKWh = row.market_price_ct_kwh===null||row.market_price_ct_kwh===undefined?null:Number(row.market_price_ct_kwh);
        const effectiveValue=(metric,key)=>row.source_by_metric?.[metric]==='missing'?null:(typeof row[key]==='number'?row[key]:null);
        const houseConsumptionKWh=effectiveValue('house','house_consumption_kwh');
        const gridImportKWh=effectiveValue('grid','grid_import_kwh');
        const consumptionCostEur = pricedMetrics?pricedMetrics.house.costEur:houseConsumptionKWh!==null&&Number.isFinite(tariffCtPerKWh)
          ? houseConsumptionKWh * (tariffCtPerKWh / 100)
          : null;
        group.pvEnergyKWh += finite(effectiveValue('pv','pv_energy_kwh'));
        group.houseConsumptionKWh += finite(houseConsumptionKWh);
        group.gridImportKWh += finite(gridImportKWh);
        group.gridExportKWh += finite(effectiveValue('export','grid_export_kwh'));
        group.energyCostEur += finite(consumptionCostEur);
        group.gridImportCostEur += gridImportKWh===null?0:finite(row.energy_cost_eur);
        if (gridImportKWh !== null && Number.isFinite(row.energy_cost_eur)) {
          group.gridCostHourCount += 1;
          group.gridPricedKWh += pricedMetrics ? pricedMetrics.grid.pricedKwh : gridImportKWh;
        }
        if (gridImportKWh !== null) {
          const fraction = readWallboxFraction(row);
          for (const split of [group.split, periodSplit]) {
            addGridShare(split,'Kwh',gridImportKWh,fraction);
            addGridShare(split,'Eur',row.energy_cost_eur,fraction);
          }
        }
        group.recordedHourCount += 1;
        if(cloudUsed)group.cloudHourCount += 1;
        if(meterUsed)group.meterHourCount += 1;
        if(balanceUsed)group.balanceHourCount += 1;
        if (Number.isFinite(row.temperature_c)) group.temperatures.push(Number(row.temperature_c));
        if (Number.isFinite(row.sunshine_percent)) group.sunshine.push(Number(row.sunshine_percent));
        const costsComplete = pricedMetrics
          ? pricedMetrics.house.complete && pricedMetrics.grid.complete
          : consumptionCostEur !== null && gridImportKWh !== null && Number.isFinite(row.energy_cost_eur);
        if (!costsComplete) group.offlineCount += 1;
        if (row.weather_status !== "online") group.weatherOfflineCount += 1;
        if (row.energy_status !== "online") group.energyOfflineCount += 1;
        if (row.tariff_status !== "online") group.tariffOfflineCount += 1;
        group.hours.push({
          intervalStart: row.interval_start,
          sourceByMetric: row.source_by_metric,
          cloudSupplemented: cloudUsed,
          time: new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" }).format(new Date(row.interval_start)),
          gridImportKWh,
          houseConsumptionKWh,
          energyCostEur: consumptionCostEur,
          gridImportCostEur: gridImportKWh===null?null:row.energy_cost_eur,
          tariffCtPerKWh,
          temperatureC: row.temperature_c,
          status: costsComplete ? "vollständig" : "unvollständig",
          meterSupplemented: meterUsed || balanceUsed,
          weatherStatus: row.weather_status,
          energyStatus: row.energy_status,
          tariffStatus: row.tariff_status,
          recorded: true,
        });
      }
      for (const tariffRow of tariffRows) {
        const group = getGroup(tariffRow.valid_from);
        const existingHour = group.hours.find((hour) => hour.intervalStart === tariffRow.valid_from);
        if (existingHour) {
          if (!Number.isFinite(Number(existingHour.tariffCtPerKWh))) {
            existingHour.tariffCtPerKWh = Number(tariffRow.price_ct_kwh);
          }
          continue;
        }
        group.hours.push({
          intervalStart: tariffRow.valid_from,
          time: new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" }).format(new Date(tariffRow.valid_from)),
          gridImportKWh: null,
          houseConsumptionKWh: null,
          energyCostEur: null,
          gridImportCostEur: null,
          tariffCtPerKWh: Number(tariffRow.price_ct_kwh),
          temperatureC: null,
          status: new Date(tariffRow.valid_from).getTime() > Date.now() ? "geplant" : "keine Messdaten",
          weatherStatus: "ausstehend",
          energyStatus: "ausstehend",
          tariffStatus: "online",
          recorded: false,
        });
      }
      const expectedUntil = Math.min(Date.parse(range.to), Date.now());
      for (let start = Date.parse(range.from); start + HOUR_MS <= expectedUntil; start += HOUR_MS) {
        const intervalStart = new Date(start).toISOString();
        if (!recordedGroupKeys.has(observedIntervalGroupKey(intervalStart))) continue;
        const group = getGroup(intervalStart);
        const hour = group.hours.find((item) => item.intervalStart === intervalStart);
        if (hour?.recorded) continue;
        if (hour) {
          hour.incomplete = true;
          hour.status = "keine Messdaten";
        } else {
          group.hours.push({
            intervalStart,
            time: new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" }).format(new Date(intervalStart)),
            gridImportKWh: null,
            houseConsumptionKWh: null,
            energyCostEur: null,
            gridImportCostEur: null,
            tariffCtPerKWh: null,
            temperatureC: null,
            status: "keine Messdaten",
            weatherStatus: "ausstehend",
            energyStatus: "ausstehend",
            tariffStatus: "ausstehend",
            recorded: false,
            incomplete: true,
          });
        }
        group.offlineCount += 1;
      }
      const reconciliations = selectDailyReconciliations.all()
        .filter((row) => {
          const instant = new Date(`${row.day}T12:00:00Z`).getTime();
          return instant >= new Date(range.from).getTime() - DAY_MS && instant < new Date(range.to).getTime() + DAY_MS;
        })
        .map(reconciliationFromRow);
      const reconciliationByDay = new Map(reconciliations.map((item) => [item.day, item]));
      const rows = sortDashboardRows([...groups.values()].map((group) => ({
        ...group,
        reconciliation: period === "month" ? reconciliationByDay.get(group.key) || null : null,
        hours: group.hours.sort((left, right) => left.intervalStart.localeCompare(right.intervalStart)),
        averageTemperatureC: group.temperatures.length
          ? group.temperatures.reduce((sum, value) => sum + value, 0) / group.temperatures.length
          : null,
        averageSunshinePercent: group.sunshine.length
          ? group.sunshine.reduce((sum, value) => sum + value, 0) / group.sunshine.length
          : null,
        temperatures: undefined,
        sunshine: undefined,
      })));
      const diagnostics = ["energy", "solaredgeMeter", "solaredgeInverterEnergy", "weather", "tariff"].map((source) => sourceStatus(source));
      const tariff = diagnostics.find((item) => item.source === "tariff");
      const energy = diagnostics.find((item) => item.source === "energy");
      const priceCtPerKWh = tariff?.payload?.priceCtPerKWh ?? null;
      const gridImportWatt = finite(energy?.payload?.GridImportWatt);
      const houseConsumptionWatt = finite(energy?.payload?.HouseConsumptionWatt);
      const now = Date.now();
      const midnight = periodRange("day", now).from;
      const counterBalance = todayCounterBalance.get({day: localDay(now), midnight,
        earliest: new Date(Date.parse(midnight) - 3 * 60000).toISOString()});
      const priceEurPerKWh = priceCtPerKWh === null ? null : priceCtPerKWh / 100;
      return {
        schemaVersion: 1,
        dailySummary: dailySummary(now),
        todayCounterBalance: counterBalance ?? null,
        monthlySummary: monthlySummary(Date.now()),
        cloud: cloudState,
        generatedAt: new Date().toISOString(),
        period,
        range,
        totals: {
          split: periodSplit,
          pvEnergyKWh: rows.reduce((sum, row) => sum + row.pvEnergyKWh, 0),
          houseConsumptionKWh: rows.reduce((sum, row) => sum + row.houseConsumptionKWh, 0),
          gridImportKWh: rows.reduce((sum, row) => sum + row.gridImportKWh, 0),
          gridExportKWh: rows.reduce((sum, row) => sum + row.gridExportKWh, 0),
          energyCostEur: rows.reduce((sum, row) => sum + row.energyCostEur, 0),
          gridImportCostEur: rows.reduce((sum, row) => sum + row.gridImportCostEur, 0),
          meterImportKWh: reconciliations.reduce((sum, row) => sum + finite(row.meterImportKWh), 0),
          meterExportKWh: reconciliations.reduce((sum, row) => sum + finite(row.meterExportKWh), 0),
          meterPvProductionKWh: reconciliations.reduce((sum, row) => sum + finite(row.meterPvProductionKWh), 0),
          meterHouseConsumptionKWh: reconciliations.reduce((sum, row) => sum + finite(row.meterHouseConsumptionKWh), 0),
          fallbackImportKWh: reconciliations.reduce((sum, row) => sum + finite(row.fallbackImportKWh), 0),
          fallbackExportKWh: reconciliations.reduce((sum, row) => sum + finite(row.fallbackExportKWh), 0),
          fallbackPvProductionKWh: reconciliations.reduce((sum, row) => sum + finite(row.fallbackPvProductionKWh), 0),
          fallbackHouseConsumptionKWh: reconciliations.reduce((sum, row) => sum + finite(row.fallbackHouseConsumptionKWh), 0),
          importComparisonCostEur: reconciliations.reduce((sum, row) => sum + finite(row.importComparisonCostEur), 0),
          exportComparisonValueEur: reconciliations.reduce((sum, row) => sum + finite(row.exportComparisonValueEur), 0),
        },
        live: {
          provider: tariff?.payload?.provider,
          tariffType: tariff?.payload?.tariffType,
          priceCtPerKWh,
          gridImportWatt,
          houseConsumptionWatt,
          pvPowerWatt: finite(energy?.payload?.PvPowerWatt),
          energyValuePerHourEur: priceEurPerKWh === null ? null : (houseConsumptionWatt / 1000) * priceEurPerKWh,
          gridImportCostPerHourEur: priceEurPerKWh === null ? null : (gridImportWatt / 1000) * priceEurPerKWh,
        },
        rows,
        reconciliations,
        latestReconciliation: reconciliations.at(-1) || null,
        diagnostics: diagnostics.map(({ payload, ...item }) => item),
        databasePath,
      };
    }

    function createBackup() {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const target = path.join(backupDirectory, `home-automation-${stamp}.sqlite`);
      database.prepare("VACUUM INTO ?").run(target);
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      for (const entry of fs.readdirSync(backupDirectory)) {
        const candidate = path.join(backupDirectory, entry);
        if (entry.endsWith(".sqlite") && fs.statSync(candidate).mtimeMs < cutoff) fs.rmSync(candidate);
      }
      return target;
    }

    node.status({ fill: "green", shape: "dot", text: "SQLite bereit" });
    node.on("input", (msg, send, done) => {
      try {
        if (msg.topic === "history/source/device-meter") {
          loads.recordMeter(database,msg.payload);
          done();
          return;
        }
        if (msg.topic === "history/source/wallbox") {
          writeWallbox(msg.payload, new Date().toISOString());
          done();
          return;
        }
        if (msg.topic === "history/source/smartmeter") {
          const observedAt = new Date().toISOString();
          writeSmartmeter(msg.payload, observedAt);
          powerFallback.invalidate(observedAt);
          if(Date.now()-lastRecognition>=60000){
            lastRecognition=Date.now();recognition.live(lastRecognition);
            insights.analyzeLight(database,lastRecognition);
            loadRuntime.analyzedAt=lastRecognition;
          }
          done();
          return;
        }
        if (msg.topic === "history/backup") {
          const backupPath = createBackup();
          msg.history = { action: "backup", databasePath, backupPath };
          node.status({ fill: "green", shape: "dot", text: "Backup erstellt" });
          send(msg);
          done();
          return;
        }

        if (msg.topic === "history/query") {
          const request = msg.payload || {};
          const rows = queryEvents.all(request.from || null, request.to || null, request.topic || null, Math.min(Number(request.limit) || 500, 5000));
          msg.payload = rows.map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
          msg.history = { action: "query", rowCount: msg.payload.length, databasePath };
          send(msg);
          done();
          return;
        }

        if (msg.topic === "history/dashboard" && ['bill-load','bill-save'].includes(msg.payload?.action)) {
          const request={...msg.payload};let bill,range;
          try{bill=request.action==='bill-save'?saveBill(database,request.bill):readBill(database,request.month);range=parseRange(monthRange(bill.month));}
          catch(error){msg.payload={requestId:request.requestId,error:error.message};msg.topic='history/bill/result';send(msg);done();return;}
          const answer=()=>{
            if(cloudClosed){done();return;}
            let comparison;try{comparison=rangeResult(range);}catch(error){comparison={error:error.message};}
            msg.payload={requestId:request.requestId,bill,comparison};msg.topic='history/bill/result';send(msg);done();
          };
          const to=Math.min(range.to,Date.now());
          if(cloud.status().configured&&to>range.from)cloud.sync(range.from,to).then(answer,()=>answer());else answer();
          return;
        }

        if (msg.topic === 'history/dashboard' && msg.payload?.action === 'solar-status') {
          msg.topic='history/solar/result';msg.payload={requestId:msg.payload.requestId,cloud:cloud.status()};send(msg);done();return;
        }
        if (msg.topic === 'history/dashboard' && ['range','solar-compare','solar-sync'].includes(msg.payload?.action)) {
          const request={...msg.payload},isRange=request.action==='range';
          msg.topic=isRange?'history/range/result':'history/solar/result';
          let range;
          try{range=parseRange(request);if(range.to>Date.now())throw Error('Bitte einen abgeschlossenen Zeitraum wählen.');}
          catch(error){msg.payload={requestId:request.requestId,error:error.message};send(msg);done();return;}
          const answer=()=>{
            if(cloudClosed){done();return;}
            try{
              if(isRange)msg.payload={...rangeResult(range),requestId:request.requestId};
              else{
                const from=new Date(range.from).toISOString(),to=new Date(range.to).toISOString();
                const comparison=compareSources(localRowsFor(from,to),cloud.rows(range.from,range.to),range,coverageFor(from,to),meterHours.read(range.from,range.to),houseBalance,powerFallback);
                msg.payload={...comparison,costComparison:compareCosts(comparison,range),effective:rangeResult(range),cloud:cloud.status(),requestId:request.requestId};
              }
            }catch(error){msg.payload={requestId:request.requestId,error:error.message};}
            send(msg);done();
          };
          if(cloud.status().configured)cloud.sync(range.from,range.to).then(answer,()=>answer());else answer();
          return;
        }

        if (msg.topic === "history/dashboard") {
          const request={...(msg.payload||{})};
          const answer=()=>{
            if(cloudClosed){done();return;}
            try{
              msg.payload=buildDashboard(request);msg.topic='history/dashboard/result';
              msg.history={action:'dashboard',rowCount:msg.payload.rows.length,databasePath};
              node.status({fill:'green',shape:'dot',text:'Dashboard aktualisiert'});send(msg);done();
            }catch(error){done(error);}
          };
          if(cloud.status().auto){
            const period=['day','month','year'].includes(request.period)?request.period:'month',range=periodRange(period,request.anchor);
            const from=Date.parse(range.from),to=Math.min(Date.parse(range.to),Date.now());
            if(to>from)cloud.sync(from,to).then(answer,()=>answer());else answer();
          }else answer();
          return;
        }

        if (msg.topic === "history/hourly-snapshot") {
          const snapshot = persistEnergyAccumulator();
          msg.payload = snapshot;
          msg.history = { action: "hourly-snapshot", intervalStart: snapshot?.interval_start || null, databasePath };
          node.status({ fill: snapshot ? "green" : "yellow", shape: snapshot ? "dot" : "ring", text: snapshot ? "Stundendaten aktualisiert" : "Noch keine Energiedaten" });
          send(msg);
          done();
          return;
        }

        const payload = sanitize(msg.payload);
        const observedAt = payload?.timestamp || payload?.fetchedAt || payload?.validFrom || new Date().toISOString();
        const receivedAt = new Date().toISOString();

        if (msg.topic === "history/source/energy") {
          const energyState = integrateEnergy(payload || {});
          const sampleMs = Date.parse(energyState.observedAt);
          if(lastPowerSampleMs === null || sampleMs-lastPowerSampleMs >= 60000 || lastPowerOnline !== energyState.online) {
            const reading = field => energyState.online ? powerNumber(field) : null;
            insertPowerSample.run(energyState.observedAt,new Date().toISOString(),Number(energyState.online),
              reading(payload?.PvPowerWatt),reading(payload?.HouseConsumptionWatt),
              reading(payload?.GridImportWatt),reading(payload?.FeedInWatt ?? payload?.ExcessPowerWatt),JSON.stringify(payload || {}));
            lastPowerSampleMs=sampleMs; lastPowerOnline=energyState.online;
          }
          const errorText = payload?.OfflineReason || payload?.ErrorReason || "";
          const stateChanged = lastEnergyOnlineState !== energyState.online;
          if (stateChanged || Date.now() - lastEnergySourceWriteMs >= 60_000) {
            storeSource("energy", payload, energyState.observedAt, energyState.online, errorText);
            lastEnergySourceWriteMs = Date.now();
          }
          lastEnergyOnlineState = energyState.online;
          msg.history = { action: "source", source: "energy", status: energyState.online ? "online" : "offline", databasePath };
          node.status({ fill: energyState.online ? "green" : "red", shape: energyState.online ? "dot" : "ring", text: `Energie ${energyState.online ? "online" : "offline"}` });
          send(msg);
          done();
          return;
        }

        if (msg.topic === "history/source/solaredge-meter-totals") {
          const observedAt = asIso(payload?.observedAt || payload?.timestamp);
          const importTotal = Number(payload?.gridImportTotalKWh);
          const exportTotal = Number(payload?.gridExportTotalKWh);
          const scaleFactor = Number(payload?.scaleFactor);
          if (!Number.isFinite(importTotal) || !Number.isFinite(exportTotal) || importTotal < 0 || exportTotal < 0) {
            throw new Error("Ungültige SolarEdge-Gesamtenergie");
          }
          const day = localDay(observedAt);
          insertSolarEdgeReading.run(observedAt, day, importTotal, exportTotal, scaleFactor, JSON.stringify(payload));
          meterHours.invalidate(observedAt);
          houseBalance.invalidateMeter(observedAt);
          storeSource("solaredgeMeter", payload, observedAt, true);
          const reconciliation = calculateDailyReconciliation(day);
          const previousDay = localDay(new Date(observedAt).getTime() - DAY_MS);
          if (previousDay !== day && selectSolarEdgeReadingsForDay.all(previousDay).length) calculateDailyReconciliation(previousDay);
          msg.topic = "history/solaredge-meter-totals/result";
          msg.payload = reconciliation;
          msg.history = { action: "daily-energy-reconciliation", day, databasePath };
          node.status({ fill: "green", shape: "dot", text: `SolarEdge-Tagesanker ${day}` });
          send(msg);
          done();
          return;
        }

        if (msg.topic === "history/source/solaredge-inverter-total") {
          const observedAt = asIso(payload?.observedAt || payload?.timestamp);
          const productionTotal = Number(payload?.pvProductionTotalKWh);
          const scaleFactor = Number(payload?.scaleFactor);
          if (!Number.isFinite(productionTotal) || productionTotal < 0) {
            throw new Error("Ungültige SolarEdge-PV-Gesamtenergie");
          }
          const day = localDay(observedAt);
          insertSolarEdgeInverterReading.run(observedAt, day, productionTotal, scaleFactor, JSON.stringify(payload));
          houseBalance.invalidateInverter(observedAt);
          storeSource("solaredgeInverterEnergy", payload, observedAt, true);
          const reconciliation = calculateDailyReconciliation(day);
          const priorDay = localDay(new Date(observedAt).getTime() - DAY_MS);
          if (priorDay !== day && selectSolarEdgeReadingsForDay.all(priorDay).length) calculateDailyReconciliation(priorDay);
          msg.topic = "history/solaredge-inverter-total/result";
          msg.payload = reconciliation;
          msg.history = { action: "daily-energy-balance", day, databasePath };
          node.status({ fill: "green", shape: "dot", text: `SolarEdge-PV-Zähler ${day}` });
          send(msg);
          done();
          return;
        }

        if (msg.topic === "history/source/weather") {
          const online = payload?.ActiveFlag === true && payload?.WeatherServiceStatusText !== "NICHT AKTIV";
          storeSource("weather", payload, asIso(payload?.UpdatedAt), online, payload?.ErrorReason);
          msg.history = { action: "source", source: "weather", status: online ? "online" : "offline", databasePath };
          node.status({ fill: online ? "green" : "red", shape: online ? "dot" : "ring", text: `Wetter ${online ? "online" : "offline"}` });
          send(msg);
          done();
          return;
        }

        const result = insertEvent.run(
          asIso(observedAt),
          receivedAt,
          String(msg.source || "node-red"),
          String(msg.topic || "telemetry/unknown"),
          String(msg.eventType || "telemetry"),
          JSON.stringify(payload)
        );

        if (msg.topic === "energy/tariff/current" || (msg.topic === "aWATTar/tariff/current" && payload?.validFrom && payload?.validUntil)) {
          database.exec("SAVEPOINT tariff_update");
          try {
            if (msg.topic === "energy/tariff/current") {
              database.prepare("DELETE FROM tariff_slots WHERE provider='Energie AG' AND valid_from>=?").run(hourStartIso(payload.fetchedAt));
            }
            const slots = Array.isArray(payload.slots) && payload.slots.length ? payload.slots : [payload];
            let earliest, latest;
            for (const slot of slots) {
              if (!slot?.validFrom || !slot?.validUntil || !Number.isFinite(Number(slot.priceCtPerKWh))) continue;
              if (slot.provider === "Energie AG") {
                database.prepare("DELETE FROM tariff_slots WHERE valid_from>=? AND valid_from<? AND provider='aWATTar'")
                  .run(slot.validFrom, slot.validUntil);
              }
              if (!earliest || slot.validFrom<earliest) earliest=slot.validFrom;
              if (!latest || slot.validUntil>latest) latest=slot.validUntil;
              insertTariff.run(
                slot.validFrom,
                slot.validUntil,
                slot.provider || payload.provider || "aWATTar",
                slot.marketPriceEurPerMWh ?? null,
                slot.priceCtPerKWh,
                payload.fetchedAt || receivedAt,
                JSON.stringify(slot)
              );
            }
            if (earliest && latest) {
              billing.reprice(earliest,latest);
              require('./load-ledger.cjs').reprice(database,Date.parse(earliest),Date.parse(latest));
            }
            storeSource("tariff", payload, asIso(payload.fetchedAt || payload.validFrom), payload.online !== false);
            database.exec("RELEASE tariff_update");
          } catch (e) {
            database.exec("ROLLBACK TO tariff_update; RELEASE tariff_update");
            throw e;
          }
        }

        msg.history = { action: "stored", eventId: Number(result.lastInsertRowid), databasePath };
        node.status({ fill: "green", shape: "dot", text: "Ereignis gespeichert" });
        send(msg);
        done();
      } catch (error) {
        node.status({ fill: "red", shape: "ring", text: "SQLite-Fehler" });
        done(error);
      }
    });
    node.on("close", () => {
      cloudClosed=true;clearTimeout(cloudStart);clearInterval(cloudTimer);cloud.close();
      persistEnergyAccumulator();
      if(activeDatabasePath === databasePath) activeDatabasePath=null;
      galleryService.close();if(galleryRuntime===galleryService)galleryRuntime=null;
      recognition.close();loadCloud.close();monitor.close();if(loadRuntime?.db===database)loadRuntime=null;
      database.close();
    });
  }

  RED.nodes.registerType("home-automation-history", HistoryStoreNode, {credentials:{cloudApiKey:{type:'password'}}});
};

module.exports.sortDashboardRows = sortDashboardRows;
