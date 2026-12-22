use super::*;
use protocol::crc;
use std::time::Duration;

#[derive(Default)]
struct State {
    ids: Vec<u16>,
    planned: Vec<u16>,
    active: bool,
    fault: u8,
    out: [u16; 32],
    writes: Vec<(usize, u16)>,
    broken: bool,
    lose_ack: bool,
    stuck: bool,
    corrupt: bool,
    pending: Vec<u8>,
    counter: u8,
    bad_ai: bool,
    ao_idle: bool,
    ao_diag: u8,
}
#[derive(Clone, Default)]
struct Sim(Arc<Mutex<State>>);
impl Sim {
    fn new(ids: &[u16]) -> Self {
        Self(Arc::new(Mutex::new(State {
            ids: ids.to_vec(),
            planned: ids.to_vec(),
            ..Default::default()
        })))
    }
    fn rack(&self) -> Rack<Self> {
        Rack::connect(self.clone()).unwrap()
    }
    fn session(&self) -> Manual {
        self.rack()
            .start_manual(
                "TEST0001",
                Bench::Experimental16DoSupervisedUnloadedCanDisconnected,
            )
            .unwrap()
    }
}
fn config(ids: &[u16], count: u8) -> Vec<u8> {
    let len = 32 + 24 * ids.len();
    let mut d = vec![0; len];
    d[..2].copy_from_slice(&(len as u16).to_le_bytes());
    d[8] = ids.len() as u8;
    d[11] = count;
    d[20..28].copy_from_slice(b"TEST0001");
    for (i, id) in ids.iter().enumerate() {
        let off = 32 + 24 * i;
        d[off..off + 2].copy_from_slice(&id.to_le_bytes());
    }
    let sum = crc(&d[4..]);
    d[2..4].copy_from_slice(&sum.to_le_bytes());
    d
}
impl Transport for Sim {
    fn exchange(&mut self, f: &[u8]) -> Result<Vec<u8>> {
        let mut s = self.0.lock().unwrap();
        if s.broken {
            return Err(Error::Transport("getrennt".into()));
        }
        assert_eq!(f[0], 0x45);
        assert_eq!(f.len(), f[1] as usize + 2);
        assert_eq!(crc(&f[1..f.len() - 2]).to_le_bytes(), f[f.len() - 2..]);
        let mut left = 0;
        let d = match f[4] {
            0x80 => {
                assert_eq!(f, [0x45, 7, 0, 0, 0x80, 0, 0, 0, 0x5f]);
                vec![0x80, 0x71]
            }
            0x31 => {
                if f[2] == 0 {
                    s.counter = s.counter.wrapping_add(1);
                    s.pending = config(if f[5] == 1 { &s.ids } else { &s.planned }, s.counter);
                } else {
                    assert_eq!((f[2], f[6]), (128, 128))
                }
                let n = s.pending.len().min(80);
                let data = s.pending.drain(..n).collect();
                left = s.pending.len().div_ceil(80) as u8;
                data
            }
            0x34 => match f[9] {
                0x17 => {
                    let mut b = vec![0; 23];
                    b[..4].copy_from_slice(&[15, 0, 23, 0]);
                    b[18] = if s.active { 4 } else { 0 };
                    b
                }
                0x32 => {
                    let sub = f[13];
                    let mut d = vec![0, 0, 0x32, 0, f[11], f[12], sub, sub, 0, 0, sub, 0];
                    match (f[11], sub) {
                        (1, 0) => d.push(s.fault),
                        (0x27, 0) => d.push(s.ids.len() as u8),
                        (0x27, n) => d.extend(s.ids[n as usize - 1].to_le_bytes()),
                        _ => panic!("Falsches Objekt"),
                    }
                    d[0] = d.len() as u8;
                    d[8] = d[0] - 4;
                    d[11] = d[0] - 12;
                    d
                }
                0x10 => {
                    let i = f[11] as usize - 1;
                    let [lo, hi] = s.out[i].to_le_bytes();
                    let raw = match s.ids[i] {
                        8018 => vec![lo],
                        8005 => vec![lo, hi, 0],
                        8020 => vec![1, 128],
                        8008 => {
                            let mut v = vec![
                                0;
                                if s.bad_ai {
                                    19
                                } else if i == 1 {
                                    20
                                } else {
                                    18
                                }
                            ];
                            v[2..4].copy_from_slice(&(-30000i16).to_le_bytes());
                            v[16] = 1;
                            v
                        }
                        8013 => {
                            let mut v = vec![0; 18];
                            if !s.ao_idle {
                                v[14..16].copy_from_slice(&(-50i16).to_le_bytes());
                            }
                            v[16] = s.ao_diag;
                            v
                        }
                        _ => vec![0xcc],
                    };
                    let mut d = vec![4 + raw.len() as u8, 0, 16, 0];
                    d.extend(raw);
                    d
                }
                0x21 => {
                    s.active = f[11] != 0;
                    vec![4, 0, 0x21, 0]
                }
                0x20 => {
                    assert!(s.active);
                    let slot = f[11] as usize;
                    let mask = match s.ids[slot - 1] {
                        8018 => {
                            assert_eq!(&f[12..16], &[0, 1, 0, 255]);
                            f[16] as u16
                        }
                        8005 => {
                            assert_eq!(&f[12..17], &[0, 2, 0, 255, 255]);
                            u16::from_le_bytes([f[17], f[18]])
                        }
                        _ => panic!("Falsches Ziel"),
                    };
                    s.writes.push((slot, mask));
                    if !s.stuck || mask != 0 {
                        s.out[slot - 1] = mask
                    }
                    if s.lose_ack {
                        s.lose_ack = false;
                        return Err(Error::Transport("Quittung fehlt".into()));
                    }
                    vec![4, 0, 0x20, 0]
                }
                _ => panic!("Dienst"),
            },
            _ => panic!("Kommando"),
        };
        let mut frame = vec![0x65, d.len() as u8 + 4, 0, left];
        frame.extend(d);
        frame.extend(crc(&frame[1..]).to_le_bytes());
        if s.corrupt {
            frame[4] ^= 1
        }
        Ok(frame)
    }
}
const LARGE: &[u16] = &[
    8020, 8008, 8018, 8005, 8018, 8018, 8018, 8018, 8018, 8020, 8020, 8020, 8008, 8013,
];
#[test]
fn rack2() {
    let sim = Sim::new(LARGE);
    sim.0.lock().unwrap().planned.truncate(3);
    let mut r = sim.rack();
    assert_eq!(r.snapshot().mismatch, (4..=14).collect::<Vec<_>>());
    assert_eq!(r.read(1, 16), Ok(Value::DI { value: true }));
    for slot in [2, 13] {
        assert_eq!(
            r.read(slot, 1),
            Ok(Value::AI {
                raw: -30000,
                value: None,
                wire_break: true
            })
        )
    }
    assert_eq!(r.read(14, 8), Ok(Value::AO { setpoint: -50 }));
    assert!(matches!(
        r.start_manual("TEST0001", Bench::SupervisedUnloadedCanDisconnected),
        Err(Error::Blocked(_))
    ));
    assert!(sim.0.lock().unwrap().writes.is_empty());
}
#[test]
fn missing_is_local_and_nonfatal() {
    let mut r = Sim::new(&[8018, 3333, 8020]).rack();
    let n = r.metrics().snapshot()["usb"].calls;
    for slot in [0, 4, usize::MAX] {
        assert_eq!(r.read(slot, 1), Err(Error::MissingModule(slot)))
    }
    for channel in [0, 5, usize::MAX] {
        assert_eq!(
            r.read(1, channel),
            Err(Error::MissingChannel { slot: 1, channel })
        )
    }
    assert_eq!(r.read(2, 1), Err(Error::Unsupported(3333)));
    assert_eq!(r.metrics().snapshot()["usb"].calls, n);
    assert_eq!(r.read(3, 1), Ok(Value::DI { value: true }));
    let t = r.metrics().snapshot();
    let m = &t["read"];
    assert_eq!((m.calls, m.failures), (8, 7));
    assert!(m.min_us <= m.last_us && m.last_us <= m.max_us);
}
#[test]
fn changes_and_corruption() {
    let sim = Sim::new(LARGE);
    let mut rack = sim.rack();
    sim.0.lock().unwrap().bad_ai = true;
    assert!(matches!(rack.refresh(), Err(Error::Protocol(_))));
    sim.0.lock().unwrap().bad_ai = false;
    sim.0.lock().unwrap().ids[0] = 8018;
    assert_eq!(rack.read(1, 1), Err(Error::Changed));
    sim.0.lock().unwrap().corrupt = true;
    assert!(matches!(rack.refresh(), Err(Error::Protocol(_))));
    assert_eq!(rack.metrics().snapshot()["usb"].failures, 1);
}
#[test]
fn two_racks_and_masks() {
    let a = Sim::new(&[8018, 8005, 8018]);
    let b = Sim::new(&[8020, 8018]);
    let mut x = a.session();
    let mut y = b.session();
    x.set(2, 16, true).unwrap();
    x.set(2, 1, true).unwrap();
    x.set(2, 1, false).unwrap();
    x.set(3, 4, true).unwrap();
    y.set(2, 3, true).unwrap();
    assert_eq!(x.read(2, 16), Ok(Value::DO { setpoint: true }));
    assert_eq!(x.metrics().snapshot()["read"].calls, 1);
    assert_eq!(a.0.lock().unwrap().out[..3], [0, 32768, 8]);
    assert!(x.stop().unwrap().confirmed());
    assert_eq!(a.0.lock().unwrap().out, [0; 32]);
    assert_eq!(b.0.lock().unwrap().out[1], 4);
    drop(y);
    assert_eq!(b.0.lock().unwrap().out, [0; 32]);
}
#[test]
fn invalid_command_clears_all_and_latches() {
    let a = Sim::new(&[8018, 8020, 8018]);
    let mut x = a.session();
    x.set(3, 3, true).unwrap();
    assert_eq!(x.set(8, 1, true), Err(Error::MissingModule(8)));
    assert!(x.shutdown_report().unwrap().confirmed());
    assert!(x.set(1, 1, true).is_err());
    let state = a.0.lock().unwrap();
    assert!(!state.active);
    assert_eq!(state.writes, [(3, 4), (1, 0), (3, 0)]);
}
#[test]
fn no_replay_after_lost_ack() {
    let a = Sim::new(&[8018]);
    let mut x = a.session();
    a.0.lock().unwrap().lose_ack = true;
    assert!(matches!(x.set(1, 2, true), Err(Error::Transport(_))));
    assert_eq!(a.0.lock().unwrap().writes, [(1, 2), (1, 0)]);
    assert!(x.shutdown_report().unwrap().confirmed());
}
#[test]
fn watchdog() {
    let a = Sim::new(&[8018]);
    let mut x = a
        .rack()
        .start_worker(
            "TEST0001",
            Duration::from_millis(500),
            Bench::SupervisedUnloadedCanDisconnected,
        )
        .unwrap();
    x.set(1, 1, true).unwrap();
    std::thread::sleep(Duration::from_millis(650));
    assert_eq!(x.heartbeat(), Err(Error::Watchdog));
    assert!(x.shutdown_report().unwrap().confirmed());
}
#[test]
fn disconnect_and_stuck() {
    for broken in [true, false] {
        let a = Sim::new(&[8018, 8018]);
        let mut x = a.session();
        x.set(1, 1, true).unwrap();
        {
            let mut s = a.0.lock().unwrap();
            s.broken = broken;
            s.stuck = !broken;
        }
        assert!(matches!(x.stop(), Err(Error::Unconfirmed(_))));
        let report = x.shutdown_report().unwrap();
        assert!(!report.confirmed());
        assert_eq!(report.contacts_off, None);
        assert_eq!(report.stopped, !broken);
    }
}
#[test]
fn gateway_fault_or_bad_channel() {
    for fault in [true, false] {
        let a = Sim::new(&[8020, 8018]);
        let mut x = a.session();
        x.set(2, 2, true).unwrap();
        a.0.lock().unwrap().fault = u8::from(fault);
        assert!(x.set(1, 1, true).is_err());
        assert!(x.shutdown_report().unwrap().confirmed());
        assert_eq!(a.0.lock().unwrap().out, [0; 32]);
    }
}
#[test]
fn foreign_session_and_wrong_identity() {
    let a = Sim::new(&[8018]);
    a.0.lock().unwrap().active = true;
    for id in ["TEST0001", "ANDERES"] {
        assert!(
            a.rack()
                .start_manual(id, Bench::SupervisedUnloadedCanDisconnected)
                .is_err()
        )
    }
    let s = a.0.lock().unwrap();
    assert!(s.active);
    assert!(s.writes.is_empty())
}

#[test]
fn multi_byte_write_requires_separate_opt_in() {
    let sim = Sim::new(&[8018, 8005]);
    assert!(matches!(
        sim.rack()
            .start_manual("TEST0001", Bench::SupervisedUnloadedCanDisconnected),
        Err(Error::Blocked(_))
    ));
    assert!(sim.0.lock().unwrap().writes.is_empty());
}
#[test]
fn wire_break_requested_in_manual_turns_off() {
    let sim = Sim::new(&[8008, 8018]);
    let mut session = sim.session();
    session.set(2, 1, true).unwrap();
    assert!(matches!(session.read(1, 1), Err(Error::Blocked(_))));
    assert!(session.shutdown_report().unwrap().confirmed());
    assert_eq!(sim.0.lock().unwrap().out, [0; 32]);
}
#[test]
fn off_ack_lost_still_clears_remaining_modules() {
    let sim = Sim::new(&[8018, 8018]);
    let mut session = sim.session();
    session.set(2, 3, true).unwrap();
    sim.0.lock().unwrap().lose_ack = true;
    assert!(matches!(session.stop(), Err(Error::Unconfirmed(_))));
    let report = session.shutdown_report().unwrap();
    assert!(!report.off_acknowledged);
    assert!(report.stopped && report.zero_after_stop);
    assert_eq!(sim.0.lock().unwrap().writes, [(2, 4), (1, 0), (2, 0)]);
}

struct Replay(std::collections::VecDeque<Vec<u8>>);
impl Transport for Replay {
    fn exchange(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        assert_eq!(frame[2] & 0x20, 0);
        self.0.pop_front().ok_or(Error::Protocol("Kein Messwert"))
    }
}
fn replay(text: &str, count: usize) -> Snapshot {
    let data: serde_json::Value = serde_json::from_str(text).unwrap();
    let mut keys = [
        "type",
        "actual",
        "project",
        "status",
        "error",
        "moduleCount",
    ]
    .map(String::from)
    .to_vec();
    for i in 1..=count {
        keys.push(format!("id{i}"));
        keys.push(format!("io{i}"));
    }
    keys.push("check".into());
    let mut frames = std::collections::VecDeque::new();
    for key in keys {
        for v in data[key].as_array().unwrap() {
            let hex = v.as_str().unwrap();
            frames.push_back(
                (0..hex.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                    .collect(),
            );
        }
    }
    let rack = Rack::connect(Replay(frames)).unwrap();
    assert!(rack.bus.transport.0.is_empty());
    rack.state
}
#[test]
fn common_node_red_fixture() {
    let snapshot = replay(include_str!("../../../test/fixtures/xn300.json"), 6);
    assert_eq!(snapshot.serial, "TEST0001");
    assert_eq!(snapshot.module(3).unwrap().id, 8018);
}
#[test]
#[ignore = "Lokaler USB-Mitschnitt ohne Veröffentlichung"]
fn local_recording() {
    let path = std::env::var("XN300_RECORDING").unwrap();
    let s = replay(&std::fs::read_to_string(path).unwrap(), 14);
    assert_eq!(s.modules.len(), 14);
    assert_eq!(s.modules[12].raw.len(), 18);
}
#[test]
fn full_and_empty_station() {
    let ids = [8020; 32];
    let r = Sim::new(&ids).rack();
    assert_eq!(r.snapshot().module(32).unwrap().id, 8020);
    assert_eq!(
        Sim::new(&[]).rack().read(1, 1),
        Err(Error::MissingModule(1))
    );
}
#[test]
fn changed_rack_never_receives_old_masks() {
    let a = Sim::new(&[8018]);
    let mut x = a.session();
    x.set(1, 1, true).unwrap();
    a.0.lock().unwrap().ids[0] = 8020;
    assert_eq!(
        x.heartbeat(),
        Err(Error::Unconfirmed(Box::new(Error::Changed)))
    );
    assert_eq!(a.0.lock().unwrap().writes, [(1, 1)]);
    assert!(!x.shutdown_report().unwrap().confirmed());
}

#[test]
fn kitchen_only_two_relay_modules() {
    let sim = Sim::new(LARGE);
    sim.0.lock().unwrap().ao_idle = true;
    let mut m = sim
        .rack()
        .start_manual(
            "TEST0001",
            Bench::KitchenRelaysSupervisedUnloadedCanDisconnected,
        )
        .unwrap();
    m.kitchen(true).unwrap();
    m.kitchen(false).unwrap();
    m.kitchen(true).unwrap();
    assert!(m.stop().unwrap().confirmed());
    assert_eq!(
        sim.0.lock().unwrap().writes,
        [
            (3, 15),
            (5, 7),
            (3, 0),
            (5, 0),
            (3, 15),
            (5, 7),
            (3, 0),
            (5, 0)
        ]
    );
}
#[test]
fn kitchen_blocks_diagnostics_and_individual_writes() {
    let sim = Sim::new(LARGE);
    sim.0.lock().unwrap().ao_idle = true;
    sim.0.lock().unwrap().ao_diag = 1;
    let begin = || {
        sim.rack().start_manual(
            "TEST0001",
            Bench::KitchenRelaysSupervisedUnloadedCanDisconnected,
        )
    };
    assert!(matches!(begin(), Err(Error::Blocked(_))));
    assert!(sim.0.lock().unwrap().writes.is_empty());
    sim.0.lock().unwrap().ao_diag = 0;
    let mut m = begin().unwrap();
    assert!(m.set(4, 1, true).is_err());
    assert_eq!(sim.0.lock().unwrap().writes, [(3, 0), (5, 0)]);
    let mut m = begin().unwrap();
    sim.0.lock().unwrap().lose_ack = true;
    assert!(m.kitchen(true).is_err());
    assert_eq!(
        sim.0.lock().unwrap().writes,
        [(3, 0), (5, 0), (3, 15), (3, 0), (5, 0)]
    );
}
#[test]
fn isolated_analog_module_requires_exact_state() {
    let sim = Sim::new(LARGE);
    let begin = || {
        sim.rack().start_manual(
            "TEST0001",
            Bench::KitchenUnwiredAo14SupervisedUnloadedCanDisconnected,
        )
    };
    sim.0.lock().unwrap().ao_diag = 1;
    assert!(begin().is_err()); // AO8 ungleich Null
    sim.0.lock().unwrap().ao_idle = true;
    for diag in [0, 2, 3, 5, 9, 17, 255] {
        sim.0.lock().unwrap().ao_diag = diag;
        assert!(begin().is_err());
    }
    sim.0.lock().unwrap().ao_diag = 1;
    sim.0.lock().unwrap().out[3] = 1;
    assert!(begin().is_err());
    sim.0.lock().unwrap().out[3] = 0;
    assert!(sim.0.lock().unwrap().writes.is_empty());
    let mut m = begin().unwrap();
    sim.0.lock().unwrap().ao_diag = 33;
    m.kitchen(true).unwrap();
    m.kitchen(false).unwrap();
    m.kitchen(true).unwrap();
    sim.0.lock().unwrap().ao_diag = 0;
    assert!(m.heartbeat().is_err());
    assert_eq!(
        sim.0.lock().unwrap().writes,
        [
            (3, 15),
            (5, 7),
            (3, 0),
            (5, 0),
            (3, 15),
            (5, 7),
            (3, 0),
            (5, 0)
        ]
    );
    assert!(m.shutdown_report().unwrap().confirmed());
}

#[test]
fn sequenced_relays_and_immediate_cancel() {
    let sim = Sim::new(LARGE);
    sim.0.lock().unwrap().ao_idle = true;
    let mut m = sim
        .rack()
        .start_manual(
            "TEST0001",
            Bench::KitchenRelaysSupervisedUnloadedCanDisconnected,
        )
        .unwrap();
    assert!(m.kitchen_online());
    assert_eq!(m.kitchen_inputs().unwrap(), (true, false));
    m.sequence().unwrap();
    assert_eq!(m.level(), 1);
    m.kitchen(false).unwrap();
    std::thread::sleep(Duration::from_millis(550));
    assert_eq!(m.level(), 0);
    sim.0.lock().unwrap().writes.clear();
    let start = Instant::now();
    m.sequence().unwrap();
    for n in 1..=7 {
        while m.level() < n && start.elapsed() < Duration::from_millis(3400) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(m.level(), n);
        let ms = start.elapsed().as_millis();
        assert!(ms.abs_diff((n - 1) as u128 * 500) < 180);
    }
    m.kitchen(false).unwrap();
    assert_eq!(
        sim.0.lock().unwrap().writes,
        [
            (3, 1),
            (3, 3),
            (3, 7),
            (3, 15),
            (5, 1),
            (5, 3),
            (5, 7),
            (3, 0),
            (5, 0)
        ]
    );
    assert!(m.stop().unwrap().confirmed());
}

#[test]
fn rack_health_is_live_and_read_only() {
    let power = [8020, 8020, 8018, 8008, 8020, 8020];
    for (layout, slots) in [(LARGE, &[1, 3, 5][..]), (&power[..], &[1, 2, 3, 5, 6][..])] {
        let sim = Sim::new(layout);
        let mut rack = sim.rack();
        rack.check_idle(slots).unwrap();
        assert!(rack.check_idle(&[31]).is_err());
        sim.0.lock().unwrap().fault = 1;
        assert!(rack.check_idle(slots).is_err());
        sim.0.lock().unwrap().fault = 0;
        sim.0.lock().unwrap().planned.pop();
        assert!(rack.check_idle(slots).is_err());
        sim.0.lock().unwrap().planned = layout.to_vec();
        rack.check_idle(slots).unwrap();
        sim.0.lock().unwrap().broken = true;
        assert!(rack.check_idle(slots).is_err());
        assert!(sim.0.lock().unwrap().writes.is_empty());
    }
}
