PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY,
  observed_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  source TEXT NOT NULL,
  topic TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS telemetry_events_observed_at_idx ON telemetry_events(observed_at);
CREATE INDEX IF NOT EXISTS telemetry_events_topic_observed_at_idx ON telemetry_events(topic, observed_at);

CREATE TABLE IF NOT EXISTS tariff_slots (
  valid_from TEXT PRIMARY KEY,
  valid_until TEXT NOT NULL,
  provider TEXT NOT NULL,
  market_price_eur_mwh REAL,
  price_ct_kwh REAL NOT NULL,
  fetched_at TEXT NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tariff_slots_valid_until_idx ON tariff_slots(valid_until);

CREATE TABLE IF NOT EXISTS cost_intervals (
  interval_start TEXT PRIMARY KEY,
  interval_end TEXT NOT NULL,
  grid_import_kwh REAL,
  grid_export_kwh REAL,
  tariff_ct_kwh REAL,
  energy_cost_eur REAL,
  data_quality TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS daily_costs (
  day TEXT PRIMARY KEY,
  grid_import_kwh REAL,
  grid_export_kwh REAL,
  energy_cost_eur REAL,
  calculated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_state (
  source TEXT PRIMARY KEY,
  observed_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  status TEXT NOT NULL,
  error_text TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hourly_snapshots (
  interval_start TEXT PRIMARY KEY,
  interval_end TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  energy_status TEXT NOT NULL DEFAULT 'offline',
  weather_status TEXT NOT NULL DEFAULT 'offline',
  tariff_status TEXT NOT NULL DEFAULT 'offline',
  pv_energy_kwh REAL NOT NULL DEFAULT 0,
  house_consumption_kwh REAL NOT NULL DEFAULT 0,
  grid_import_kwh REAL NOT NULL DEFAULT 0,
  grid_export_kwh REAL NOT NULL DEFAULT 0,
  energy_cost_eur REAL NOT NULL DEFAULT 0,
  market_price_ct_kwh REAL,
  temperature_c REAL,
  cloud_cover_percent REAL,
  sunshine_percent REAL,
  precipitation_probability_percent REAL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  data_quality TEXT NOT NULL DEFAULT 'offline'
);
CREATE INDEX IF NOT EXISTS hourly_snapshots_interval_end_idx ON hourly_snapshots(interval_end);

CREATE TABLE IF NOT EXISTS solaredge_meter_readings (
  observed_at TEXT PRIMARY KEY,
  local_day TEXT NOT NULL,
  grid_import_total_kwh REAL NOT NULL,
  grid_export_total_kwh REAL NOT NULL,
  scale_factor INTEGER NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS solaredge_meter_readings_day_idx
  ON solaredge_meter_readings(local_day, observed_at);

CREATE TABLE IF NOT EXISTS solaredge_inverter_readings (
  observed_at TEXT PRIMARY KEY,
  local_day TEXT NOT NULL,
  pv_production_total_kwh REAL NOT NULL,
  scale_factor INTEGER NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS solaredge_inverter_readings_day_idx
  ON solaredge_inverter_readings(local_day, observed_at);

CREATE TABLE IF NOT EXISTS daily_energy_balance (
  day TEXT PRIMARY KEY,
  quality TEXT NOT NULL,
  baseline_observed_at TEXT,
  latest_observed_at TEXT,
  meter_pv_production_kwh REAL,
  meter_house_consumption_kwh REAL,
  integrated_pv_production_kwh REAL NOT NULL DEFAULT 0,
  integrated_house_consumption_kwh REAL NOT NULL DEFAULT 0,
  pv_difference_kwh REAL,
  house_difference_kwh REAL,
  fallback_pv_production_kwh REAL,
  fallback_house_consumption_kwh REAL,
  calculated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS daily_energy_balance_calculated_idx
  ON daily_energy_balance(calculated_at);

CREATE TABLE IF NOT EXISTS daily_energy_reconciliation (
  day TEXT PRIMARY KEY,
  quality TEXT NOT NULL,
  baseline_kind TEXT NOT NULL,
  baseline_observed_at TEXT,
  latest_observed_at TEXT,
  meter_import_kwh REAL,
  meter_export_kwh REAL,
  integrated_import_kwh REAL NOT NULL DEFAULT 0,
  integrated_export_kwh REAL NOT NULL DEFAULT 0,
  import_difference_kwh REAL,
  export_difference_kwh REAL,
  fallback_import_kwh REAL,
  fallback_export_kwh REAL,
  average_tariff_ct_kwh REAL,
  integrated_import_cost_eur REAL NOT NULL DEFAULT 0,
  import_comparison_cost_eur REAL,
  export_comparison_value_eur REAL,
  calculated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS daily_energy_reconciliation_calculated_idx
  ON daily_energy_reconciliation(calculated_at);

-- Manuelle Monatsabrechnung: separat von Messwerten, Geld als ganze Cent.
CREATE TABLE IF NOT EXISTS user_monthly_bills (
 month TEXT PRIMARY KEY,
 kwh_milli INTEGER NOT NULL,
 total_cents INTEGER NOT NULL,
 energy_cents INTEGER,
 note TEXT NOT NULL DEFAULT '',
 revision INTEGER NOT NULL,
 updated_at TEXT NOT NULL
);

-- Cloud-Messwerte separat halten: lokale Rohdaten werden niemals überschrieben.
CREATE TABLE IF NOT EXISTS solaredge_cloud_energy (
 site_id TEXT NOT NULL,
 interval_start TEXT NOT NULL,
 interval_end TEXT NOT NULL,
 metric TEXT NOT NULL CHECK(metric IN ('house','grid','pv','export')),
 kwh REAL NOT NULL CHECK(kwh>=0),
 fetched_at TEXT NOT NULL,
 PRIMARY KEY(site_id,interval_start,metric)
);
CREATE INDEX IF NOT EXISTS solaredge_cloud_energy_end_idx ON solaredge_cloud_energy(site_id,interval_end);
CREATE TABLE IF NOT EXISTS solaredge_cloud_state (
 site_id TEXT NOT NULL,
 name TEXT NOT NULL,
 value_json TEXT NOT NULL,
 PRIMARY KEY(site_id,name)
);
CREATE TABLE IF NOT EXISTS local_energy_coverage (
 interval_start TEXT PRIMARY KEY,
 covered_ms REAL NOT NULL DEFAULT 0
);

-- Leistungsstichprobe mindestens alle 60 Sekunden sowie bei Online/Offline-Wechsel.
-- Rohdaten bleiben getrennt von integrierten Energie- und Zählerwerten erhalten.
CREATE TABLE IF NOT EXISTS solar_power_samples (
 observed_at TEXT PRIMARY KEY,
 received_at TEXT NOT NULL,
 online INTEGER NOT NULL CHECK(online IN (0,1)),
 pv_power_w REAL,
 house_consumption_w REAL,
 grid_import_w REAL,
 grid_export_w REAL,
 raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS smartmeter_samples (
  observed_at TEXT PRIMARY KEY,
  voltage_l1 REAL, voltage_l2 REAL, voltage_l3 REAL,
  current_l1 REAL, current_l2 REAL, current_l3 REAL,
  frequency REAL, grid_power REAL,
  power_l1 REAL, power_l2 REAL, power_l3 REAL
);

CREATE TABLE IF NOT EXISTS wallbox_sessions (
  id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, last_seen TEXT NOT NULL, ended_at TEXT,
  duration_s INTEGER NOT NULL, energy_kwh REAL NOT NULL, incomplete INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS wallbox_one_open ON wallbox_sessions((1)) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS wallbox_sessions_start ON wallbox_sessions(started_at);

CREATE TABLE IF NOT EXISTS wallbox_samples (
  observed_at TEXT PRIMARY KEY, state INTEGER NOT NULL, phases INTEGER NOT NULL,
  limit_a REAL NOT NULL, offered_a REAL NOT NULL, duration_s INTEGER NOT NULL,
  energy_kwh REAL NOT NULL, previous_kwh REAL NOT NULL, penultimate_kwh REAL NOT NULL,
  temperature_c REAL NOT NULL, error_code INTEGER NOT NULL, power_kw REAL,
  session_id INTEGER REFERENCES wallbox_sessions(id)
);

CREATE INDEX IF NOT EXISTS wallbox_samples_session ON wallbox_samples(session_id, observed_at);
CREATE TABLE IF NOT EXISTS wallbox_session_details (
  session_id INTEGER PRIMARY KEY REFERENCES wallbox_sessions(id),
  vehicle TEXT NOT NULL CHECK (vehicle IN ('Hyundai','MG','Offen')),
  app_kwh REAL CHECK (app_kwh IS NULL OR (vehicle='Hyundai' AND app_kwh>=0)),
  revision INTEGER NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wallbox_energy_deltas (
  id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES wallbox_sessions(id),
  from_at TEXT NOT NULL, to_at TEXT NOT NULL, kwh REAL NOT NULL CHECK(kwh>0)
);
CREATE INDEX IF NOT EXISTS wallbox_delta_session ON wallbox_energy_deltas(session_id);
CREATE INDEX IF NOT EXISTS wallbox_delta_time ON wallbox_energy_deltas(to_at);
CREATE TABLE IF NOT EXISTS wallbox_price_parts (
  delta_id INTEGER NOT NULL REFERENCES wallbox_energy_deltas(id), from_at TEXT NOT NULL, to_at TEXT NOT NULL,
  local_day TEXT NOT NULL, kwh REAL NOT NULL, ct_kwh REAL,
  cost_eur REAL GENERATED ALWAYS AS (kwh * ct_kwh / 100.0) STORED,
  PRIMARY KEY(delta_id,from_at)
);
CREATE INDEX IF NOT EXISTS wallbox_parts_day ON wallbox_price_parts(local_day);

CREATE TABLE IF NOT EXISTS wallbox_start_counters (
  session_id INTEGER PRIMARY KEY REFERENCES wallbox_sessions(id),
  energy_kwh REAL NOT NULL, duration_s INTEGER NOT NULL
);

CREATE VIEW IF NOT EXISTS wallbox_charge_list AS
SELECT s.*, COALESCE(v.vehicle,'Offen') AS vehicle, v.app_kwh, COALESCE(v.revision,0) AS revision, v.updated_at,
  CASE WHEN v.vehicle IS NULL THEN 'open' WHEN v.revision=0 THEN 'default' ELSE 'manual' END AS vehicle_source,
  COALESCE(SUM(p.kwh) FILTER (WHERE p.ct_kwh IS NOT NULL),0) AS priced_kwh,
  COALESCE(SUM(p.cost_eur),0) AS partial_eur,
  CASE WHEN ABS(s.energy_kwh - COALESCE(SUM(p.kwh) FILTER (WHERE p.ct_kwh IS NOT NULL),0)) < 0.000001
       THEN COALESCE(SUM(p.cost_eur),0) END AS cost_eur
FROM wallbox_sessions s
LEFT JOIN wallbox_session_details v ON v.session_id=s.id
LEFT JOIN wallbox_energy_deltas d ON d.session_id=s.id
LEFT JOIN wallbox_price_parts p ON p.delta_id=d.id
GROUP BY s.id;

CREATE TABLE IF NOT EXISTS load_device (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, room TEXT NOT NULL DEFAULT '', channel TEXT UNIQUE,
 kind TEXT NOT NULL, since INTEGER NOT NULL, opening_hours REAL NOT NULL DEFAULT 0,
 UNIQUE(room,name)
);
CREATE TABLE IF NOT EXISTS load_rating (
 id INTEGER PRIMARY KEY, device INTEGER NOT NULL REFERENCES load_device(id), at INTEGER NOT NULL,
 watts REAL NOT NULL, source TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'GESCHÄTZT'
);
CREATE INDEX IF NOT EXISTS load_rating_device ON load_rating(device,at);
CREATE TABLE IF NOT EXISTS load_run (
 id INTEGER PRIMARY KEY, device INTEGER NOT NULL REFERENCES load_device(id), program TEXT NOT NULL DEFAULT '',
 start INTEGER NOT NULL, end INTEGER, state TEXT NOT NULL, source TEXT NOT NULL, hours_label TEXT NOT NULL,
 energy_label TEXT NOT NULL DEFAULT 'GESCHÄTZT', phase INTEGER, wh REAL, signature TEXT,
 interference INTEGER, auto_light INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS load_run_period ON load_run(device,start,end);
CREATE UNIQUE INDEX IF NOT EXISTS load_one_recording ON load_run(device) WHERE state='recording';
CREATE TABLE IF NOT EXISTS load_segment (
 run INTEGER NOT NULL REFERENCES load_run(id), start INTEGER NOT NULL, end INTEGER NOT NULL,
 watts REAL NOT NULL, label TEXT NOT NULL DEFAULT 'GESCHÄTZT', PRIMARY KEY(run,start)
);

CREATE TABLE IF NOT EXISTS gallery_config(id INTEGER PRIMARY KEY CHECK(id=1),area TEXT NOT NULL DEFAULT 'oben',mode TEXT NOT NULL DEFAULT 'sequenziell',seconds INTEGER NOT NULL DEFAULT 90,scheduled INTEGER NOT NULL DEFAULT 0,start_time TEXT NOT NULL DEFAULT '19:00',end_time TEXT NOT NULL DEFAULT '22:30',last_window TEXT,manual_override INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO gallery_config(id) VALUES(1);
CREATE TABLE IF NOT EXISTS gallery_phone(id INTEGER PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS gallery_teach(id INTEGER PRIMARY KEY,start INTEGER NOT NULL,end INTEGER,place TEXT NOT NULL,phone INTEGER REFERENCES gallery_phone(id));
CREATE TABLE IF NOT EXISTS gallery_step(id INTEGER PRIMARY KEY,teach INTEGER NOT NULL REFERENCES gallery_teach(id),at INTEGER NOT NULL,mask INTEGER NOT NULL,rating TEXT,temperature REAL,temp_at INTEGER,temp_source TEXT);
CREATE INDEX IF NOT EXISTS gallery_step_teach ON gallery_step(teach,at);
CREATE TABLE IF NOT EXISTS gallery_sample(id INTEGER PRIMARY KEY,step INTEGER NOT NULL REFERENCES gallery_step(id),phone INTEGER NOT NULL REFERENCES gallery_phone(id),at INTEGER NOT NULL,received INTEGER NOT NULL,kind TEXT NOT NULL,value REAL,latitude REAL,longitude REAL,accuracy REAL,UNIQUE(step,phone,kind,at));
CREATE INDEX IF NOT EXISTS gallery_sample_step ON gallery_sample(step,at);
CREATE INDEX IF NOT EXISTS gallery_sample_phone_at ON gallery_sample(phone,at);

CREATE TABLE IF NOT EXISTS load_group_member (
 device INTEGER NOT NULL REFERENCES load_device(id), member INTEGER NOT NULL REFERENCES load_device(id),
 PRIMARY KEY(device,member)
);
CREATE TABLE IF NOT EXISTS load_cloud (
 run INTEGER PRIMARY KEY REFERENCES load_run(id), status TEXT NOT NULL DEFAULT 'waiting',
 detail TEXT NOT NULL DEFAULT '', phases TEXT, watts REAL, wh REAL, finished INTEGER, on_confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS load_cloud_status ON load_cloud(status);

CREATE TABLE IF NOT EXISTS load_removed (
 run INTEGER PRIMARY KEY REFERENCES load_run(id), previous_state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS load_rating_origin (
 rating INTEGER PRIMARY KEY REFERENCES load_rating(id), run INTEGER NOT NULL REFERENCES load_run(id)
);
CREATE VIEW IF NOT EXISTS load_active_rating AS
 SELECT a.* FROM load_rating a LEFT JOIN load_rating_origin o ON o.rating=a.id
 LEFT JOIN load_removed t ON t.run=o.run WHERE t.run IS NULL;

CREATE TABLE IF NOT EXISTS load_night (
 id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO load_night(id) VALUES(1);
CREATE TABLE IF NOT EXISTS load_night_excluded (device INTEGER PRIMARY KEY REFERENCES load_device(id));
CREATE TABLE IF NOT EXISTS load_night_run (
 run INTEGER PRIMARY KEY REFERENCES load_run(id), device INTEGER NOT NULL REFERENCES load_device(id),
 night TEXT NOT NULL, canceled INTEGER NOT NULL DEFAULT 0, UNIQUE(night,device)
);
CREATE TABLE IF NOT EXISTS load_match (
 run INTEGER PRIMARY KEY REFERENCES load_run(id), device INTEGER NOT NULL REFERENCES load_device(id),
 measured_end INTEGER NOT NULL, similarity REAL, watts REAL, detail TEXT NOT NULL, correct INTEGER
);
CREATE INDEX IF NOT EXISTS load_match_feedback ON load_match(device,correct);
CREATE TABLE IF NOT EXISTS load_period_hint(
 id INTEGER PRIMARY KEY, start INTEGER NOT NULL, end INTEGER NOT NULL, note TEXT NOT NULL,
 UNIQUE(start,end,note)
);
CREATE INDEX IF NOT EXISTS load_hint_period ON load_period_hint(end,start);

-- Preserve the device ID high-water mark even after removing the last device.
CREATE TABLE IF NOT EXISTS load_catalog_state (
 id INTEGER PRIMARY KEY CHECK(id=1), last_device INTEGER NOT NULL, last_run INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS load_device_icon (
 device INTEGER PRIMARY KEY REFERENCES load_device(id), icon TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS load_training_device ON load_run(device,end DESC) WHERE state='learned';
CREATE TABLE IF NOT EXISTS load_pattern_phases (
 run INTEGER PRIMARY KEY REFERENCES load_run(id), phases TEXT NOT NULL
);

-- Price a complete run independently of the date filter used by the dashboard.
CREATE TABLE IF NOT EXISTS load_run_bill (
 run INTEGER PRIMARY KEY REFERENCES load_run(id) ON DELETE CASCADE,
 energy_wh REAL, priced_wh REAL, cost_eur REAL, price_state TEXT NOT NULL, calculated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS load_bill_queue (run INTEGER PRIMARY KEY REFERENCES load_run(id) ON DELETE CASCADE);
CREATE TRIGGER IF NOT EXISTS load_bill_new AFTER INSERT ON load_run WHEN NEW.end IS NOT NULL BEGIN
 INSERT OR IGNORE INTO load_bill_queue VALUES(NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS load_bill_changed AFTER UPDATE OF start,end,wh,state ON load_run WHEN NEW.end IS NOT NULL BEGIN
 INSERT OR IGNORE INTO load_bill_queue VALUES(NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS load_bill_segment AFTER INSERT ON load_segment BEGIN
 INSERT OR IGNORE INTO load_bill_queue VALUES(NEW.run);
END;
CREATE INDEX IF NOT EXISTS load_run_start ON load_run(start DESC,id DESC);
CREATE VIEW IF NOT EXISTS load_device_history AS
 SELECT r.id,r.device,d.name,d.room,r.start,r.end,r.program,r.state,r.source,r.wh,
 CASE WHEN r.end>r.start THEN r.wh*3600000./(r.end-r.start) END AS watts,
 CASE WHEN q.run IS NULL THEN b.cost_eur END AS cost_eur,
 CASE WHEN q.run IS NULL THEN b.priced_wh END AS priced_wh,
 CASE WHEN q.run IS NOT NULL OR b.run IS NULL THEN 'pending' ELSE b.price_state END AS price_state,
 b.calculated_at,m.similarity FROM load_run r JOIN load_device d ON d.id=r.device
 LEFT JOIN load_run_bill b ON b.run=r.id LEFT JOIN load_bill_queue q ON q.run=r.id
 LEFT JOIN load_match m ON m.run=r.id
 WHERE r.end IS NOT NULL AND r.state IN ('automatic','confirmed','observed','learned','saved','candidate');

CREATE TABLE IF NOT EXISTS load_analysis_job (
 id INTEGER PRIMARY KEY, started INTEGER NOT NULL, finished INTEGER, task TEXT NOT NULL, service TEXT NOT NULL,
 status TEXT NOT NULL, detail TEXT NOT NULL, run INTEGER, range_start INTEGER, range_end INTEGER,
 credits REAL CHECK(credits>=0), budget_bp INTEGER CHECK(budget_bp>=0)
);
-- Basis points refer to the device-analysis allowance since this ledger was created.
CREATE TRIGGER IF NOT EXISTS load_analysis_limit BEFORE INSERT ON load_analysis_job
 WHEN NEW.budget_bp>0 AND (SELECT coalesce(sum(budget_bp),0) FROM load_analysis_job WHERE budget_bp>0)+NEW.budget_bp>1000
 BEGIN SELECT RAISE(ABORT,'10 % Gerätebudget ausgeschöpft'); END;
CREATE INDEX IF NOT EXISTS load_analysis_charge ON load_analysis_job(budget_bp) WHERE budget_bp>0;
CREATE TABLE IF NOT EXISTS load_scan_state (
 id INTEGER PRIMARY KEY CHECK(id=1), profile_key TEXT NOT NULL, through_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS load_analysis_time ON load_analysis_job(started DESC,id DESC);
CREATE INDEX IF NOT EXISTS load_analysis_run ON load_analysis_job(run,task) WHERE run IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS load_analysis_charge_fixed BEFORE UPDATE OF credits,budget_bp ON load_analysis_job
 WHEN NEW.credits IS NOT OLD.credits OR NEW.budget_bp IS NOT OLD.budget_bp
 BEGIN SELECT RAISE(ABORT,'Erfasster Creditverbrauch ist unveränderlich'); END;

CREATE TABLE IF NOT EXISTS load_meter_sample (
 device INTEGER NOT NULL REFERENCES load_device(id) ON DELETE CASCADE,
 at INTEGER NOT NULL, kwh REAL NOT NULL CHECK(kwh>=0),
 PRIMARY KEY(device,at)
) WITHOUT ROWID;
