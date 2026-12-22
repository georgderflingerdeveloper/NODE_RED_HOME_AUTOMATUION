//! Der USB-Besitzer überwacht auch dann, wenn der Aufrufer ausbleibt.
use super::*;
use std::sync::atomic::{AtomicU8, Ordering};
use std::{
    sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    thread::{self, JoinHandle},
    time::Duration,
};

pub enum Bench {
    /// Küche, ausschließlich 4DO-RNO an Platz 3 und 5. Alle Ausgänge überwachen.
    KitchenRelaysSupervisedUnloadedCanDisconnected,
    /// Nur am isolierten Prüfstand mit unbeschaltetem, unversorgtem Modul 14.
    KitchenUnwiredAo14SupervisedUnloadedCanDisconnected,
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
    Kitchen(bool),
    Sequence,
    Set(usize, usize, bool),
    Read(usize, usize),
    Check,
}
type Request = (Command, SyncSender<Result<Option<Value>>>);
type Outcome = Arc<Mutex<Option<Shutdown>>>;
pub struct Manual {
    level: Arc<AtomicU8>,
    inputs: Arc<AtomicU8>,
    checked: Arc<Mutex<Option<Instant>>>,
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
    pub fn sequence(&mut self) -> Result<()> {
        self.issue(Command::Sequence).map(|_| ())
    }

    // Die beiden Eingänge kommen aus demselben überwachten USB-Zyklus.
    pub fn kitchen_inputs(&self) -> Result<(bool, bool)> {
        let bits = self.inputs.load(Ordering::Acquire);
        if bits > 3 {
            return Err(Error::Closed);
        }
        Ok((bits & 1 != 0, bits & 2 != 0))
    }

    /// Letzte vollständige Überwachung abfragen, ohne den Watchdog zu bedienen.
    pub fn kitchen_online(&self) -> bool {
        self.kitchen_inputs().is_ok()
            && self
                .checked
                .lock()
                .is_ok_and(|t| t.is_some_and(|t| t.elapsed() < Duration::from_secs(2)))
    }

    pub fn level(&self) -> usize {
        self.level.load(Ordering::Acquire) as usize
    }
    pub fn kitchen(&mut self, on: bool) -> Result<()> {
        self.issue(Command::Kitchen(on)).map(|_| ())
    }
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
        let ao14_off = matches!(
            bench,
            Bench::KitchenUnwiredAo14SupervisedUnloadedCanDisconnected
        );
        let kitchen =
            ao14_off || matches!(bench, Bench::KitchenRelaysSupervisedUnloadedCanDisconnected);
        if ao14_off && (self.state.modules.len() != 14 || self.state.module(14)?.id != 8013) {
            return Err(Error::Changed);
        }
        let expected = preflight(&self.state, ao14_off)?;
        if kitchen && (self.state.module(3)?.id != 8018 || self.state.module(5)?.id != 8018) {
            return Err(Error::Changed);
        }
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
        let level = Arc::new(AtomicU8::new(0));
        let confirmed = level.clone();
        let inputs = Arc::new(AtomicU8::new(255));
        let sample = inputs.clone();
        let checked = Arc::new(Mutex::new(None));
        let last = checked.clone();
        let worker = thread::Builder::new()
            .name("xn300".into())
            .spawn(move || {
                let mut session = Owner {
                    rack: self,
                    level: confirmed,
                    inputs: sample,
                    checked: last,
                    next: None,
                    expected,
                    kitchen,
                    ao14_off,
                };
                let result = session.run(rx, ready, timeout);
                session.inputs.store(255, Ordering::Release);
                let stop = session.rack.metrics().measure("shutdown", || {
                    let report = session.shutdown();
                    let ok = report.confirmed();
                    if !ok {
                        eprintln!("Abschaltprüfung {report:?}");
                    }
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
            level,
            inputs,
            checked,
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
// Eaton MN050002, 24.5. Acht analoge Sollwerte, dann das Diagnosewort.
// Im bestätigten unverdrahteten Aufbau muss Bit 0 während des Versuchs
// durchgehend gesetzt bleiben. Auch eine Spannungswiederkehr beendet den Test.
fn analog_matches(m: &Module, ao14_off: bool) -> bool {
    // Am unbeschalteten Modul meldet der Handbetrieb auch das reservierte Bit 5.
    let expected = if ao14_off && m.slot == 14 {
        1u16 | (m.diagnostic & 0x20)
    } else {
        0u16
    };
    m.id == 8013
        && m.raw.len() == 18
        && m.raw[..16].iter().all(|v| *v == 0)
        && m.diagnostic == expected
        && m.raw[16..] == expected.to_le_bytes()
}

fn preflight(s: &Snapshot, ao14_off: bool) -> Result<BTreeMap<usize, u16>> {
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
        if (m.id == 8013 && !analog_matches(m, ao14_off))
            || (matches!(m.id, 8018 | 8005) && m.raw.iter().any(|b| *b != 0))
        {
            return Err(Error::Blocked("Aktiver Ausgang oder Diagnose"));
        }
    }
    if masks.is_empty() {
        return Err(Error::Blocked("Keine digitalen Ausgänge"));
    }
    Ok(masks)
}
struct Owner<T> {
    level: Arc<AtomicU8>,
    inputs: Arc<AtomicU8>,
    checked: Arc<Mutex<Option<Instant>>>,
    next: Option<Instant>,
    rack: Rack<T>,
    expected: BTreeMap<usize, u16>,
    kitchen: bool,
    ao14_off: bool,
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
        // Der Pi sieht den Betriebswechsel zeitversetzt. Nur den Status nachlesen.
        for i in 0..4 {
            if i > 0 {
                thread::sleep(Duration::from_millis(if !on && i == 1 { 500 } else { 25 }))
            }
            if self.rack.bus.active()? == on {
                return Ok(());
            }
        }
        Err(Error::Protocol("Handbetrieb nicht bestätigt"))
    }
    fn write_mask(&mut self, slot: usize, mask: u16) -> Result<()> {
        if self.kitchen && !matches!((slot, mask), (3, 0 | 1 | 3 | 7 | 15) | (5, 0 | 1 | 3 | 7)) {
            return Err(Error::Blocked("Nur die sieben Küchenrelais"));
        }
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
                eprintln!("Digitalausgang Platz {} {:?}", m.slot, m.raw);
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
            if !analog_matches(&m, self.ao14_off) {
                return Err(Error::Blocked("Analogausgang"));
            }
        }
        for (slot, value) in self.expected.clone() {
            self.verify(slot, value, value)?
        }
        if self.kitchen {
            let mut module = self.rack.state.module(1)?.clone();
            if module.id != 8020 {
                return Err(Error::Changed);
            }
            self.rack.bus.sample(&mut module)?;
            *self.checked.lock().map_err(|_| Error::Closed)? =
                (module.diagnostic == 0).then(Instant::now);
            self.inputs.store(module.raw[0] & 3, Ordering::Release);
        }
        Ok(())
    }
    // Nur bestätigte Schaltstufen melden. Ein Aus löscht die Folge sofort.
    fn apply_level(&mut self, n: u8, deadline: Instant) -> Result<()> {
        let bits = (1u16 << n) - 1;
        for (slot, next) in [(3, bits & 15), (5, bits >> 4)] {
            if Instant::now() >= deadline {
                return Err(Error::Watchdog);
            }
            let old = self.expected.insert(slot, next).ok_or(Error::Changed)?;
            if old != next {
                self.write_mask(slot, next)?;
                self.verify(slot, next, old)?;
            }
        }
        self.level.store(n, Ordering::Release);
        Ok(())
    }

    // Der USB-Besitzer taktet unabhängig vom Browser und vom Netzwerk.
    fn advance(&mut self, deadline: Instant) -> Result<()> {
        let Some(due) = self.next else { return Ok(()) };
        let now = Instant::now();
        if now < due {
            return Ok(());
        }
        if now.duration_since(due) > Duration::from_millis(250) {
            return Err(Error::Watchdog);
        }
        let n = self.level.load(Ordering::Relaxed) + 1;
        self.apply_level(n, deadline)?;
        self.next = (n < 7).then_some(due + Duration::from_millis(500));
        Ok(())
    }

    fn execute(&mut self, cmd: Command, deadline: Instant) -> Result<Option<Value>> {
        self.supervise()?;
        if Instant::now() >= deadline {
            return Err(Error::Watchdog);
        }
        if !matches!(cmd, Command::Kitchen(_) | Command::Sequence) {
            self.advance(deadline)?;
        }
        match cmd {
            Command::Check => Ok(None),
            Command::Sequence if self.kitchen && self.level.load(Ordering::Relaxed) == 0 => {
                let start = Instant::now();
                self.apply_level(1, deadline)?;
                self.next = Some(start + Duration::from_millis(500));
                Ok(None)
            }
            Command::Sequence => Err(Error::Blocked("Keine freie Schaltfolge")),
            Command::Kitchen(on) if self.kitchen => {
                self.next = None;
                self.apply_level(if on { 7 } else { 0 }, deadline)?;
                Ok(None)
            }
            Command::Kitchen(_) => Err(Error::Blocked("Kein Küchentest")),
            Command::Set(..) if self.kitchen => Err(Error::Blocked("Nur Gruppentaster")),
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
        if self.kitchen {
            // Der Modus wird vor dem ersten vollständigen Prozessabbild gemeldet.
            thread::sleep(Duration::from_millis(250));
        }
        self.supervise()?;
        ready.send(()).map_err(|_| Error::Closed)?;
        let mut deadline = Instant::now() + timeout;
        loop {
            let wait = deadline.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                return Err(Error::Watchdog);
            }
            let wait = wait.min(Duration::from_millis(if self.kitchen { 45 } else { 250 }));
            let wait = self.next.map_or(wait, |due| {
                wait.min(due.saturating_duration_since(Instant::now()))
            });
            match rx.recv_timeout(wait) {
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
                    self.supervise()?;
                    self.advance(deadline)?;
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
                if !self.kitchen || matches!(slot, 3 | 5) {
                    ack &= self.write_mask(slot, 0).is_ok();
                }
            }
        }
        let before = same && self.zero();
        let stop = self.mode(false);
        if let Err(e) = &stop {
            eprintln!("Gateway-Stopp {e:?}");
        }
        let stopped = stop.is_ok();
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
