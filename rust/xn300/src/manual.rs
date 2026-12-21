//! Der USB-Besitzer überwacht auch dann, wenn der Aufrufer ausbleibt.
use super::*;
use std::{
    sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    thread::{self, JoinHandle},
    time::Duration,
};

pub enum Bench {
    SupervisedUnloadedCanDisconnected,
    /// Zusätzlich die nur simulierte 16DO-Codierung am isolierten Prüfstand zulassen.
    Experimental16DoSupervisedUnloadedCanDisconnected,
}
#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Shutdown {
    pub off_acknowledged: bool,
    pub zero_before_stop: bool,
    pub stopped: bool,
    pub zero_after_stop: bool,
    /// Ohne verdrahteten Rückmeldekontakt ist keine Aussage möglich.
    pub contacts_off: Option<bool>,
}
impl Shutdown {
    pub fn confirmed(&self) -> bool {
        self.off_acknowledged && self.zero_before_stop && self.stopped && self.zero_after_stop
    }
}
enum Command {
    Set(usize, usize, bool),
    Read(usize, usize),
    Check,
}
type Request = (Command, SyncSender<Result<Option<Value>>>);
type Outcome = Arc<Mutex<Option<Shutdown>>>;
pub struct Manual {
    tx: Option<SyncSender<Request>>,
    worker: Option<JoinHandle<Result<()>>>,
    metrics: Metrics,
    report: Outcome,
    error: Option<Error>,
}
impl Manual {
    pub fn metrics(&self) -> Metrics {
        self.metrics.clone()
    }
    pub fn shutdown_report(&self) -> Option<Shutdown> {
        self.report
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    fn finish(&mut self) -> Result<()> {
        self.tx.take();
        if let Some(worker) = self.worker.take() {
            let result = worker
                .join()
                .unwrap_or(Err(Error::Unconfirmed(Box::new(Error::Closed))));
            self.error = result.err();
        }
        self.error.clone().map_or(Ok(()), Err)
    }
    fn issue(&mut self, cmd: Command) -> Result<Option<Value>> {
        let (tx, rx) = mpsc::sync_channel(1);
        if let Some(sender) = &self.tx
            && sender.send((cmd, tx)).is_ok()
            && let Ok(reply) = rx.recv()
        {
            return reply;
        }
        self.finish()?;
        Err(Error::Closed)
    }
    /// Ein Fehler beendet die Sitzung. Keine alten Aufträge nach einem Neustart.
    pub fn set(&mut self, slot: usize, channel: usize, on: bool) -> Result<()> {
        self.metrics().measure("set", || {
            self.issue(Command::Set(slot, channel, on)).map(|_| ())
        })
    }
    pub fn read(&mut self, slot: usize, channel: usize) -> Result<Value> {
        self.metrics().measure("read", || {
            self.issue(Command::Read(slot, channel))?
                .ok_or(Error::Closed)
        })
    }
    pub fn heartbeat(&mut self) -> Result<()> {
        self.metrics()
            .measure("heartbeat", || self.issue(Command::Check).map(|_| ()))
    }
    pub fn stop(&mut self) -> Result<Shutdown> {
        self.metrics().measure("stop", || {
            self.finish()?;
            self.shutdown_report().ok_or(Error::Closed)
        })
    }
}
impl Drop for Manual {
    fn drop(&mut self) {
        let _ = self.finish();
    }
}

impl<T: Transport + Send + 'static> Rack<T> {
    pub fn start_manual(self, serial: &str, bench: Bench) -> Result<Manual> {
        self.metrics().measure("start", || {
            self.start_worker(serial, Duration::from_secs(5), bench)
        })
    }
    pub(super) fn start_worker(
        mut self,
        serial: &str,
        timeout: Duration,
        bench: Bench,
    ) -> Result<Manual> {
        if self.state.serial != serial {
            return Err(Error::Changed);
        }
        self.refresh()?;
        let expected = preflight(&self.state)?;
        if self.state.modules.iter().any(|m| m.id == 8005)
            && matches!(bench, Bench::SupervisedUnloadedCanDisconnected)
        {
            return Err(Error::Blocked(
                "16DO nur für ausdrücklich freigegebene Prüfstandstests",
            ));
        }
        let metrics = self.metrics();
        let report = Outcome::default();
        let sink = report.clone();
        let (tx, rx) = mpsc::sync_channel(0);
        let (ready, started) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("xn300".into())
            .spawn(move || {
                let mut session = Owner {
                    rack: self,
                    expected,
                };
                let result = session.run(rx, ready, timeout);
                let stop = session.rack.metrics().measure("shutdown", || {
                    let report = session.shutdown();
                    let ok = report.confirmed();
                    *sink.lock().unwrap_or_else(|e| e.into_inner()) = Some(report);
                    if ok {
                        Ok(())
                    } else {
                        Err(Error::Unconfirmed(Box::new(
                            result.clone().err().unwrap_or(Error::Closed),
                        )))
                    }
                });
                stop.and(result)
            })
            .map_err(|e| Error::Transport(e.to_string()))?;
        let mut handle = Manual {
            tx: Some(tx),
            worker: Some(worker),
            metrics,
            report,
            error: None,
        };
        if started.recv().is_err() {
            handle.finish()?;
            return Err(Error::Closed);
        }
        Ok(handle)
    }
}
fn preflight(s: &Snapshot) -> Result<BTreeMap<usize, u16>> {
    if s.manual || s.error != 0 || !s.mismatch.is_empty() {
        return Err(Error::Blocked(
            "Modus, Fehlerregister oder Soll-Ist-Abweichung",
        ));
    }
    let mut masks = BTreeMap::new();
    for m in &s.modules {
        match m.id {
            8018 | 8005 => {
                masks.insert(m.slot, 0);
            }
            8008 | 8020 | 8013 => {}
            _ => return Err(Error::Unsupported(m.id)),
        }
        if matches!(m.id, 8018 | 8005 | 8013) && m.raw.iter().any(|b| *b != 0) {
            return Err(Error::Blocked("Aktiver Ausgang oder Diagnose"));
        }
    }
    if masks.is_empty() {
        return Err(Error::Blocked("Keine digitalen Ausgänge"));
    }
    Ok(masks)
}
struct Owner<T> {
    rack: Rack<T>,
    expected: BTreeMap<usize, u16>,
}
impl<T: Transport> Owner<T> {
    fn control(&mut self, data: &[u8]) -> Result<()> {
        let reply = self.rack.bus.command(data)?;
        if reply.len() < 4
            || reply[2] != data[7]
            || reply[3] != 0
            || u16::from_le_bytes([reply[0], reply[1]]) as usize != reply.len()
        {
            return Err(Error::Protocol("Schaltquittung"));
        }
        Ok(())
    }
    fn mode(&mut self, on: bool) -> Result<()> {
        self.control(&[32, 0, 0x34, 0, 0, 5, 0, 0x21, 0, if on { 255 } else { 0 }])?;
        for i in 0..4 {
            if i > 0 {
                thread::sleep(Duration::from_millis(25))
            }
            if self.rack.bus.active()? == on {
                return Ok(());
            }
        }
        Err(Error::Protocol("Handbetrieb nicht bestätigt"))
    }
    fn write_mask(&mut self, slot: usize, mask: u16) -> Result<()> {
        let [lo, hi] = mask.to_le_bytes();
        match self.rack.state.module(slot)?.id {
            8018 if mask <= 15 => self.control(&[
                32, 0, 0x34, 0, 0, 10, 0, 0x20, 0, slot as u8, 0, 1, 0, 255, lo,
            ]),
            8005 => self.control(&[
                32, 0, 0x34, 0, 0, 12, 0, 0x20, 0, slot as u8, 0, 2, 0, 255, 255, lo, hi,
            ]),
            _ => Err(Error::NotDigitalOutput(slot)),
        }
    }
    fn verify(&mut self, slot: usize, wanted: u16, previous: u16) -> Result<()> {
        let mut m = self.rack.state.module(slot)?.clone();
        for i in 0..4 {
            if i > 0 {
                thread::sleep(Duration::from_millis(25))
            }
            self.rack.bus.sample(&mut m)?;
            if m.diagnostic != 0 {
                return Err(Error::Blocked("Ausgangsdiagnose"));
            }
            let actual = u16::from_le_bytes([m.raw[0], m.raw.get(1).copied().unwrap_or(0)]);
            if actual == wanted {
                return Ok(());
            }
            if actual != previous {
                break;
            }
        }
        Err(Error::Protocol("Abweichender Sollwert"))
    }
    fn supervise(&mut self) -> Result<()> {
        let bus = &mut self.rack.bus;
        if !bus.active()? || bus.number(0x1001, 0)? != 0 {
            return Err(Error::Blocked("Gatewayfehler oder Modusverlust"));
        }
        bus.check_layout(&self.rack.state)?;
        if bus.config(2)? != self.rack.state.project {
            return Err(Error::Changed);
        }
        for mut m in self
            .rack
            .state
            .modules
            .iter()
            .filter(|m| m.id == 8013)
            .cloned()
        {
            bus.sample(&mut m)?;
            if m.raw.iter().any(|&v| v != 0) {
                return Err(Error::Blocked("Analogausgang"));
            }
        }
        for (slot, value) in self.expected.clone() {
            self.verify(slot, value, value)?
        }
        Ok(())
    }
    fn execute(&mut self, cmd: Command, deadline: Instant) -> Result<Option<Value>> {
        self.supervise()?;
        if Instant::now() >= deadline {
            return Err(Error::Watchdog);
        }
        match cmd {
            Command::Check => Ok(None),
            Command::Read(slot, channel) => {
                let v = self.rack.read_point(slot, channel)?;
                if matches!(
                    v,
                    Value::AI {
                        wire_break: true,
                        ..
                    }
                ) {
                    return Err(Error::Blocked("Drahtbruch am abgefragten Eingang"));
                }
                Ok(Some(v))
            }
            Command::Set(slot, channel, on) => {
                if !matches!(self.rack.state.read(slot, channel)?, Value::DO { .. }) {
                    return Err(Error::NotDigitalOutput(slot));
                }
                let old = *self
                    .expected
                    .get(&slot)
                    .ok_or(Error::NotDigitalOutput(slot))?;
                let bit = 1u16 << (channel - 1);
                let next = if on { old | bit } else { old & !bit };
                if next != old {
                    self.expected.insert(slot, next);
                    self.write_mask(slot, next)?;
                    self.verify(slot, next, old)?;
                }
                Ok(None)
            }
        }
    }
    fn run(
        &mut self,
        rx: Receiver<Request>,
        ready: SyncSender<()>,
        timeout: Duration,
    ) -> Result<()> {
        self.mode(true)?;
        self.supervise()?;
        ready.send(()).map_err(|_| Error::Closed)?;
        let mut deadline = Instant::now() + timeout;
        loop {
            let wait = deadline.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                return Err(Error::Watchdog);
            }
            match rx.recv_timeout(wait.min(Duration::from_millis(250))) {
                Ok((cmd, reply)) => {
                    let value = self.execute(cmd, deadline)?;
                    if Instant::now() >= deadline {
                        return Err(Error::Watchdog);
                    }
                    reply.send(Ok(value)).map_err(|_| Error::Closed)?;
                    deadline = Instant::now() + timeout
                }
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
                Err(RecvTimeoutError::Timeout) => {
                    if Instant::now() >= deadline {
                        return Err(Error::Watchdog);
                    }
                    self.supervise()?
                }
            }
        }
    }
    fn zero(&mut self) -> bool {
        let mut ok = true;
        for (slot, last) in self.expected.clone() {
            ok &= self.verify(slot, 0, last).is_ok()
        }
        ok
    }
    fn shutdown(&mut self) -> Shutdown {
        // Bei geänderter Bestückung keine alten Steckplätze mehr adressieren.
        let same = match self.rack.bus.check_layout(&self.rack.state) {
            Ok(()) => true,
            Err(Error::Changed) => false,
            // Nur die lesende Identitätsprüfung wiederholen, nie einen Ein-Befehl.
            Err(_) => self.rack.bus.check_layout(&self.rack.state).is_ok(),
        };
        let mut ack = same;
        if same {
            for slot in self.expected.clone().into_keys() {
                // Auch nach fehlender Quittung die weiteren Module behandeln.
                ack &= self.write_mask(slot, 0).is_ok();
            }
        }
        let before = same && self.zero();
        let stopped = self.mode(false).is_ok();
        let after = self.rack.bus.check_layout(&self.rack.state).is_ok() && self.zero();
        Shutdown {
            off_acknowledged: ack,
            zero_before_stop: before,
            stopped,
            zero_after_stop: after,
            contacts_off: None,
        }
    }
}
