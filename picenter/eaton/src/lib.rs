//! Küchenrack an PICENTER2. Nur die beiden Eingänge am ersten 16DI-Modul lesen.
#![forbid(unsafe_code)]
use xn300_usb::{Error, Module, Rack, Result, Transport, Value};

pub const SERIAL: &str = "05317113";
pub const MODULES: [u16; 6] = [8020, 8020, 8018, 8008, 8020, 8020];

pub fn connect<T: Transport>(transport: T) -> Result<Rack<T>> {
    let rack = Rack::connect(transport)?;
    validate(rack.snapshot())?;
    Ok(rack)
}

fn validate(image: &xn300_usb::Snapshot) -> Result<()> {
    if image.serial != SERIAL
        || !image.mismatch.is_empty()
        || !image.modules.iter().map(|m| m.id).eq(MODULES)
    {
        return Err(Error::Changed);
    }
    if image.manual {
        return Err(Error::Blocked("Eaton im Handbetrieb"));
    }
    // Nur ein isolierter Spannungsfehler erlaubt die reine Tasterdiagnose.
    if !matches!(image.error, 0 | 4) {
        return Err(Error::Blocked("Eaton meldet Gatewayfehler"));
    }
    Ok(())
}

#[path = "../../../raspi-kitchen-center/src/licht.rs"]
pub mod licht;

use licht::{Befehl, Licht, befehl};
use serde_json::json;
use std::{
    io::{self, BufRead},
    sync::mpsc::{self, TryRecvError},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub enum Reading {
    Verified([bool; 2]),
    VoltageFault(bool),
}

pub trait Station {
    fn sample(&mut self, check: bool, previous: Option<bool>) -> Result<Reading>;
}

impl<T: Transport> Station for Rack<T> {
    fn sample(&mut self, check: bool, previous: Option<bool>) -> Result<Reading> {
        if self.snapshot().error == 4 {
            if check {
                validate(self.refresh()?)?;
            }
            if self.snapshot().error == 4 {
                return Ok(Reading::VoltageFault(signals(self.sample_module(1)?)?[0]));
            }
        }
        let values = signals(self.sample_module(1)?)?;
        // Auch kurz vor der Übernahme einer neuen Flanke die Freigabe prüfen.
        if check || (values[0] && previous == Some(false)) {
            self.check_idle(&[])?;
        }
        Ok(Reading::Verified(values))
    }
}

// Diese Anzeige hat keinen Zugriff auf Licht, Schaltbefehle oder Ausgangsdaten.
struct Diagnostic {
    raw: bool,
    stable: bool,
    since: Instant,
    presses: u64,
}

impl Diagnostic {
    fn new(level: bool, now: Instant) -> Self {
        Self {
            raw: level,
            stable: level,
            since: now,
            presses: 0,
        }
    }

    fn observe(&mut self, level: bool, now: Instant) -> bool {
        if level != self.raw {
            self.since = now;
            self.raw = level;
        }
        if level == self.stable || now.duration_since(self.since) < Duration::from_millis(30) {
            return false;
        }
        self.stable = level;
        self.presses += u64::from(level);
        true
    }

    fn message(&self) -> String {
        let level = if self.stable { "gedrückt" } else { "frei" };
        format!(
            "Eaton Spannungsfehler (0x1001, Bit 2) · DI1 {level} · Impulse {} · Automatik gesperrt",
            self.presses
        )
    }
}

fn signals(module: Module) -> Result<[bool; 2]> {
    if module.id != 8020 || module.slot != 1 || module.diagnostic != 0 {
        return Err(Error::Changed);
    }
    match (module.channel(1)?, module.channel(2)?) {
        (Value::DI { value: a }, Value::DI { value: b }) => Ok([a, b]),
        _ => Err(Error::Changed),
    }
}

#[derive(Default)]
struct Center {
    light: Licht,
    input: Option<[bool; 2]>,
    paused: bool,
    synced: bool,
    generation: u64,
}

impl Center {
    fn reset(&mut self, paused: bool) {
        self.light.getrennt();
        self.input = None;
        self.synced = false;
        self.paused = paused;
        self.generation += 1;
    }

    fn sample(&mut self, now: u64, input: [bool; 2]) {
        self.input = Some(input);
        if self.synced {
            self.light.messen(now, input[0], input[1]);
        }
    }

    fn command(&mut self, now: u64, text: &str) -> bool {
        match text {
            "IDLE" => {
                self.reset(true);
                return true;
            }
            "RUN" => {
                self.reset(false);
                return true;
            }
            _ => {}
        }
        let Some([a, b]) = self.input else {
            return false;
        };
        if self.paused {
            return false;
        }
        if let Some(sync) = text.strip_prefix("SYNC ") {
            let Some((id, mask)) = sync.split_once(' ') else {
                return false;
            };
            let Ok(mask @ 0..=127) = mask.parse::<u8>() else {
                return false;
            };
            if id.parse() != Ok(self.generation) || self.synced {
                return false;
            }
            // Erste Messung ist ein Startpegel. Weder Tastendruck noch Nachlauf aus der Testzeit übernehmen.
            self.light.messen(now, a, b);
            self.light.soll = std::array::from_fn(|i| mask & (1 << i) != 0);
            self.synced = true;
            return true;
        }
        if self.synced
            && let Some(cmd) = befehl(text)
            && cmd != Befehl::Status
        {
            self.light.zentral(cmd);
            return true;
        }
        false
    }

    fn mode(&self) -> &'static str {
        if self.paused {
            "IDLE"
        } else if self.synced {
            "ACTIVE"
        } else if self.input.is_some() {
            "SYNC"
        } else {
            "OFFLINE"
        }
    }
}

// Nur eine lokale Pipe zu Node-RED. Keine Netzverbindung und keine Eaton-Ausgabefunktion.
pub fn run<S: Station>(open: impl Fn() -> Result<S>) {
    let (tx, rx) = mpsc::sync_channel(4);
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(|line| line.ok()) {
            if line.len() > 160 || tx.send((Instant::now(), line)).is_err() {
                break;
            }
        }
    });
    let mut center = Center::default();
    let mut station = None;
    let mut diagnostic: Option<Diagnostic> = None;
    let start = Instant::now();
    let mut retry = start;
    let mut check = start;
    let mut heartbeat = start;
    let mut error = String::new();
    loop {
        let cycle = Instant::now();
        let before = (
            center.mode(),
            center.light.soll,
            center.light.signale(),
            center.light.aus_um,
        );
        let mut reply = None;
        let mut ok = true;
        match rx.try_recv() {
            Err(TryRecvError::Disconnected) => break,
            Ok((sent, line)) => {
                if let Some((id, text)) = line.split_once(' ') {
                    reply = id.parse::<u32>().ok();
                    ok = reply.is_some()
                        && sent.elapsed() < Duration::from_millis(500)
                        && center.command(start.elapsed().as_millis() as u64, text);
                    if ok && (text == "IDLE" || text == "RUN") {
                        station = None;
                        diagnostic = None;
                        retry = cycle;
                        check = cycle;
                        error.clear();
                    }
                }
            }
            _ => {}
        }
        if !center.paused && cycle >= retry {
            let sample = (|| {
                if station.is_none() {
                    station = Some(open()?);
                }
                station
                    .as_mut()
                    .unwrap()
                    .sample(cycle >= check, center.input.map(|x| x[0]))
            })();
            match sample {
                Ok(Reading::VoltageFault(level)) => {
                    if diagnostic.is_none() {
                        center.reset(false);
                        diagnostic = Some(Diagnostic::new(level, cycle));
                        error.clear();
                    }
                    let monitor = diagnostic.as_mut().unwrap();
                    if monitor.observe(level, cycle) || error.is_empty() {
                        error = monitor.message();
                    }
                    if cycle >= check {
                        check = cycle + Duration::from_secs(2);
                    }
                }
                Ok(Reading::Verified(values)) => {
                    diagnostic = None;
                    if cycle >= check {
                        check = cycle + Duration::from_secs(1);
                    }
                    center.sample(start.elapsed().as_millis() as u64, values);
                    error.clear();
                }
                Err(e) => {
                    center.reset(false);
                    station = None;
                    diagnostic = None;
                    error = match e {
                        Error::Blocked(reason) => reason.to_owned(),
                        _ => e.to_string(),
                    };
                    retry = Instant::now() + Duration::from_secs(2);
                    check = retry;
                }
            }
        }
        let light = &center.light;
        if reply.is_some()
            || cycle >= heartbeat
            || before != (center.mode(), light.soll, light.signale(), light.aus_um)
        {
            let now = start.elapsed().as_millis() as u64;
            let at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            println!(
                "{}",
                json!({"modus":center.mode(),"ok":ok,"reply":reply,"at":at,"generation":center.generation,
                "rack":SERIAL,"fehler":error,"soll":light.soll,"namen":licht::NAMEN,
                "di1":light.signale().map(|x|x[0]),"di2":light.signale().map(|x|x[1]),
                "druecke":light.druecke,"bewegungen":light.bewegungen,"zeile":light.spur.1,"ereignis":light.spur.0,
                "rest_ms":light.aus_um.map(|t|t.saturating_sub(now))})
            );
            heartbeat = cycle + Duration::from_millis(300);
        }
        thread::sleep(Duration::from_millis(15).saturating_sub(cycle.elapsed()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnostic_ignores_initial_high_and_contact_bounce() {
        let start = Instant::now();
        let mut d = Diagnostic::new(true, start);
        for (ms, level) in [
            (0, true),
            (60, false),
            (65, true),
            (70, false),
            (101, false),
            (120, true),
            (128, false),
            (140, true),
            (171, true),
            (500, true),
        ] {
            d.observe(level, start + Duration::from_millis(ms));
        }
        assert_eq!(d.presses, 1);
        assert!(d.stable);
    }

    #[test]
    fn test_ends_timer_and_held_input_does_not_trigger() {
        let mut c = Center::default();
        c.sample(0, [false, false]);
        assert!(c.command(0, "SYNC 0 0"));
        for t in [10, 40, 120, 150, 240, 270] {
            c.sample(t, [!(120..200).contains(&t), false]);
        }
        assert_eq!(c.light.aus_um, Some(120270));
        assert!(c.command(300, "IDLE"));
        assert!(!c.command(350, "Alles ein"));
        assert!(c.command(360, "RUN"));
        c.sample(370, [true, false]);
        assert!(!c.command(370, "SYNC 0 0"));
        assert!(c.command(370, "SYNC 2 2"));
        c.sample(130000, [true, false]);
        assert_eq!(
            c.light.soll,
            [false, true, false, false, false, false, false]
        );
        assert_eq!(c.light.druecke, 2);
        for t in [130010, 130050, 130060, 130100] {
            c.sample(t, [t >= 130060, false]);
        }
        assert_eq!(c.light.soll, [false; 7]);
        assert_eq!(c.light.druecke, 3);
    }
}
