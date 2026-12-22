//! Dynamische XN300-Stationen. Steckplätze und Kanäle beginnen bei 1.
#![forbid(unsafe_code)]
use serde::Serialize;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Instant,
};
mod manual;
mod protocol;
pub use manual::{Bench, Manual, Shutdown};
use protocol::Bus;

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, Serialize)]
pub enum Error {
    #[error("Kein Modul an Platz {0}")]
    MissingModule(usize),
    #[error("Kanal {channel} fehlt an Platz {slot}")]
    MissingChannel { slot: usize, channel: usize },
    #[error("Unbekannter Modultyp {0}")]
    Unsupported(u16),
    #[error("Kein digitaler Ausgang an Platz {0}")]
    NotDigitalOutput(usize),
    #[error("USB: {0}")]
    Transport(String),
    #[error("Ungültiges Telegramm: {0}")]
    Protocol(&'static str),
    #[error("Bestückung oder Rackkennung geändert")]
    Changed,
    #[error("Handbetrieb gesperrt: {0}")]
    Blocked(&'static str),
    #[error("Zeitüberwachung abgelaufen")]
    Watchdog,
    #[error("Sitzung beendet")]
    Closed,
    #[error("Ausgänge nicht bestätigt aus: {0}")]
    Unconfirmed(Box<Error>),
}
/// Genau ein vollständiges EasyCom-Telegramm pro Austausch, ohne Wiederholung.
pub trait Transport {
    /// Erforderliche Buspause vor Beginn der USB-Zeitmessung.
    fn before_exchange(&mut self) {}
    fn exchange(&mut self, frame: &[u8]) -> Result<Vec<u8>>;
}
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    pub calls: u64,
    pub failures: u64,
    pub last_us: u64,
    pub min_us: u64,
    pub max_us: u64,
    pub mean_us: f64,
}
#[derive(Clone, Default)]
pub struct Metrics(Arc<Mutex<BTreeMap<String, Timing>>>);
impl Metrics {
    pub fn snapshot(&self) -> BTreeMap<String, Timing> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn measure<T>(&self, key: &str, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let start = Instant::now();
        let result = f();
        let us = start.elapsed().as_micros().min(u64::MAX as u128) as u64;
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let a = map.entry(key.into()).or_default();
        a.calls = a.calls.saturating_add(1);
        a.failures = a.failures.saturating_add(result.is_err() as u64);
        a.last_us = us;
        a.max_us = a.max_us.max(us);
        a.min_us = if a.calls == 1 { us } else { a.min_us.min(us) };
        a.mean_us += (us as f64 - a.mean_us) / a.calls as f64;
        result
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind")]
pub enum Value {
    DI {
        value: bool,
    },
    DO {
        setpoint: bool,
    },
    AI {
        raw: i16,
        value: Option<i16>,
        wire_break: bool,
    },
    AO {
        setpoint: i16,
    },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Module {
    pub slot: usize,
    pub id: u16,
    pub serial: String,
    pub model: String,
    pub channels: Vec<Value>,
    pub diagnostic: u16,
    pub raw: Vec<u8>,
}
impl Module {
    pub fn channel(&self, channel: usize) -> Result<Value> {
        if self.channels.is_empty() {
            return Err(Error::Unsupported(self.id));
        }
        self.channels
            .get(channel.wrapping_sub(1))
            .cloned()
            .ok_or(Error::MissingChannel {
                slot: self.slot,
                channel,
            })
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Snapshot {
    pub gateway: &'static str,
    pub serial: String,
    pub modules: Vec<Module>,
    pub planned: Vec<u16>,
    pub mismatch: Vec<usize>,
    pub error: u16,
    pub manual: bool,
    #[serde(skip)]
    actual: Vec<u8>,
    #[serde(skip)]
    project: Vec<u8>,
}
impl Snapshot {
    pub fn module(&self, slot: usize) -> Result<&Module> {
        self.modules
            .get(slot.wrapping_sub(1))
            .filter(|m| m.slot == slot)
            .ok_or(Error::MissingModule(slot))
    }
    pub fn read(&self, slot: usize, channel: usize) -> Result<Value> {
        self.module(slot)?.channel(channel)
    }
}
/// Eine exklusive Verbindung je Rack. Keine globale Rackauswahl.
pub struct Rack<T> {
    bus: Bus<T>,
    state: Snapshot,
}
impl<T: Transport> Rack<T> {
    pub fn connect(transport: T) -> Result<Self> {
        Self::with_metrics(transport, Metrics::default())
    }
    pub fn with_metrics(transport: T, metrics: Metrics) -> Result<Self> {
        let mut bus = Bus {
            transport,
            metrics: metrics.clone(),
        };
        let state = metrics.measure("connect", || bus.scan())?;
        Ok(Self { bus, state })
    }
    pub fn metrics(&self) -> Metrics {
        self.bus.metrics.clone()
    }
    pub fn snapshot(&self) -> &Snapshot {
        &self.state
    }
    /// Bestückungsänderungen explizit durch erneutes Verbinden übernehmen.
    pub fn refresh(&mut self) -> Result<&Snapshot> {
        self.metrics().measure("refresh", || {
            let next = self.bus.scan()?;
            if self.state.actual != next.actual {
                return Err(Error::Changed);
            }
            self.state = next;
            Ok(())
        })?;
        Ok(&self.state)
    }
    /// Frische USB-Abfrage mit Bestückungsprüfung. Ein fehlender Platz erzeugt keinen USB-Zugriff.
    pub fn read(&mut self, slot: usize, channel: usize) -> Result<Value> {
        self.metrics()
            .measure("read", || self.read_point(slot, channel))
    }
    /// Prüft Rack und Projekt einmal pro Abfrage. Nur die benötigten
    /// Prozessdaten neu lesen, ohne den gespeicherten Vollscan zu ersetzen.
    pub fn check_idle(&mut self, slots: &[usize]) -> Result<()> {
        self.bus.check_layout(&self.state)?;
        if self.bus.config(2)? != self.state.project
            || !self.state.mismatch.is_empty()
            || self.bus.active()?
            || self.bus.number(0x1001, 0)? != 0
        {
            return Err(Error::Changed);
        }
        for &slot in slots {
            let mut module = self.state.module(slot)?.clone();
            self.bus.sample(&mut module)?;
            if module.diagnostic != 0 {
                return Err(Error::Blocked("Moduldiagnose"));
            }
        }
        Ok(())
    }

    pub fn sample_module(&mut self, slot: usize) -> Result<Module> {
        let mut module = self.state.module(slot)?.clone();
        self.bus.check_layout(&self.state)?;
        self.bus.sample(&mut module)?;
        Ok(module)
    }
    fn read_point(&mut self, slot: usize, channel: usize) -> Result<Value> {
        self.state.read(slot, channel)?;
        self.sample_module(slot)?.channel(channel)
    }
}

#[cfg(test)]
mod tests;
