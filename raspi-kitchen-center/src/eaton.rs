//! Ein USB-Gateway pro Pi. POWER bleibt rein lesend. Der Dienst liest Eingänge und Relaisdaten. Der Gruppentaster besitzt einen eigenen, überwachten Handbetrieb.
use crate::licht::{Bild, Licht, RELAIS};
use std::time::{Duration, Instant};
use xn300_usb::{Error, Rack, Result, Usb, Value, discover};

const POWER: &str = "05317113";
const KLEIN: [u16; 6] = [8020, 8020, 8018, 8008, 8020, 8020];
const STAMMRACK: &str = "05348586";

fn konfiguration(nummer: Option<&str>, freigabe: Option<&str>) -> Result<(String, bool)> {
    let nummer = nummer.unwrap_or(STAMMRACK);
    if nummer.len() != 8 || !nummer.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::Blocked("Ungültige Racknummer"));
    }
    Ok((
        nummer.to_owned(),
        nummer != POWER && freigabe == Some(nummer),
    ))
}

// Die Rackbindung gilt bis zum Prozessende, auch nach einem USB-Ausfall.
fn profil() -> Result<&'static (String, bool)> {
    static PROFIL: std::sync::OnceLock<Result<(String, bool)>> = std::sync::OnceLock::new();
    PROFIL
        .get_or_init(|| {
            konfiguration(
                std::env::var("KITCHEN_RACK").ok().as_deref(),
                std::env::var("KITCHEN_RELAY_RACK").ok().as_deref(),
            )
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn nummer() -> Result<&'static str> {
    Ok(&profil()?.0)
}

pub fn freigegeben() -> bool {
    profil().is_ok_and(|(_, an)| *an)
}

const AUFBAU: [u16; 14] = [
    8020, 8008, 8018, 8005, 8018, 8018, 8018, 8018, 8018, 8020, 8020, 8020, 8008, 8013,
];

pub fn power() -> bool {
    nummer() == Ok(POWER)
}

fn passt(nr: &str, serial: &str, ids: impl Iterator<Item = u16>) -> bool {
    let aufbau: &[u16] = if nr == POWER { &KLEIN } else { &AUFBAU };
    nr == serial && ids.eq(aufbau.iter().copied())
}

fn digitalmodule(power: bool) -> &'static [usize] {
    if power { &[1, 2, 3, 5, 6] } else { &[1, 3, 5] }
}

fn pruefen(s: &xn300_usb::Snapshot) -> Result<()> {
    if !passt(nummer()?, &s.serial, s.modules.iter().map(|m| m.id))
        || s.error != 0
        || s.manual
        || !s.mismatch.is_empty()
    {
        return Err(Error::Changed);
    }
    Ok(())
}

fn verbinden() -> Result<Rack<Usb>> {
    let geraete = discover()?;
    let [geraet] = geraete.as_slice() else {
        return Err(Error::Blocked("Genau ein Eaton-Rack erforderlich"));
    };
    let rack = geraet.connect()?;
    pruefen(rack.snapshot())?;
    Ok(rack)
}

fn digital(wert: Value) -> Result<bool> {
    if let Value::DI { value } = wert {
        Ok(value)
    } else {
        Err(Error::Changed)
    }
}

#[derive(Default)]
pub struct Leser {
    rack: Option<Rack<Usb>>,
    hand: Option<xn300_usb::Manual>,
    an: bool,
    token: String,
    kontakt: Option<Instant>,
    zuletzt_geprueft: Option<Instant>,
    erneut_ab: u64,
    pub status: String,
}
impl Leser {
    // Die reine Statusanzeige darf weder den Handbetrieb starten noch verlängern.
    pub fn rackstatus(&mut self) -> String {
        let name = if power() { "POWER" } else { "ZENTRAL" };
        let zustand = if let Some(hand) = &self.hand {
            if hand.kitchen_online() {
                "ONLINE"
            } else {
                "FEHLER"
            }
        } else if let Some(rack) = &mut self.rack {
            if rack.check_idle(digitalmodule(power())).is_ok() {
                "ONLINE"
            } else {
                "FEHLER"
            }
        } else if discover().is_ok_and(|ports| !ports.is_empty()) {
            "FEHLER"
        } else {
            "OFFLINE"
        };
        serde_json::json!({"rack":name,"zustand":zustand}).to_string()
    }

    pub fn zyklus(&mut self, start: Instant, licht: &mut Licht) {
        let ms = || start.elapsed().as_millis() as u64;
        if ms() < self.erneut_ab {
            return;
        }
        match self.eingaenge() {
            Ok((a, b)) => {
                if power() {
                    self.erneut_ab = ms() + 500;
                } else {
                    licht.messen(ms(), a, b);
                }
            }
            Err(e) => {
                if let Err(fehler) = self.freigabe_beenden() {
                    eprintln!("{fehler}");
                }
                licht.getrennt();
                self.rack = None;
                self.erneut_ab = ms() + 2000;
                self.status = e.to_string();
            }
        }
    }

    // Nur ein aktueller, vom Pi ausgestellter Tasterauftrag darf den
    // Handbetrieb beginnen. Die reine Anzeige verändert keinen Ausgang.
    pub fn relais(&mut self, text: &str) -> Result<String> {
        let druck = text.starts_with("Relaistaster ");
        if druck
            && (self.token.is_empty()
                || text != format!("Relaistaster {}", self.token)
                || self
                    .kontakt
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(4)))
        {
            return Err(Error::Blocked("Tasterzustand veraltet"));
        }
        let mut quittung = "";
        if druck {
            self.token.clear();
            if self.hand.is_none() {
                let rack = self.rack.take().ok_or(Error::Closed)?;
                self.hand = Some(rack.start_manual(
                    nummer()?,
                    xn300_usb::Bench::KitchenUnwiredAo14SupervisedUnloadedCanDisconnected,
                )?);
            }
            let hand = self.hand.as_mut().ok_or(Error::Closed)?;
            if self.an {
                hand.kitchen(false)?;
            } else {
                hand.sequence()?;
            }
            self.an = !self.an;
            quittung = "Pi · USB-Sollwerte bestätigt";
        }
        let soll = if let Some(hand) = self.hand.as_mut() {
            // Der Treiber überwacht den Bus fortlaufend. Mehrere Dashboards
            // teilen sich die bestätigten Werte und das Lebenszeichen.
            if druck {
                self.zuletzt_geprueft = Some(Instant::now());
            } else if self
                .zuletzt_geprueft
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(750))
            {
                hand.heartbeat()?;
                self.zuletzt_geprueft = Some(Instant::now());
            }
            hand.kitchen_inputs()?;
            let anzahl = hand.level();
            std::array::from_fn(|i| i < anzahl)
        } else {
            let rack = self.rack.as_mut().ok_or(Error::Closed)?;
            let p3 = rack.sample_module(3)?;
            let p5 = rack.sample_module(5)?;
            let mut daten = [false; 7];
            for (i, (slot, kanal)) in RELAIS.into_iter().enumerate() {
                let modul = if slot == 3 { &p3 } else { &p5 };
                let Value::DO { setpoint } = modul.channel(kanal)? else {
                    return Err(Error::Changed);
                };
                daten[i] = setpoint;
            }
            if daten.contains(&true) {
                return Err(Error::Blocked("Fremde Belegung"));
            }
            daten
        };
        if self.token.is_empty() {
            let uuid = std::fs::read_to_string("/proc/sys/kernel/random/uuid")
                .map_err(|_| Error::Closed)?;
            self.token = format!("{}-0", uuid.trim());
        }
        self.kontakt = Some(Instant::now());
        let status = if self.hand.is_some() {
            "Module 3 + 5 · Handbetrieb aktiv"
        } else {
            "Module 3 + 5 · Handbetrieb bereit"
        };
        Ok(
            serde_json::json!({"modus":"Handbetrieb","ok":true,"rack":status,"relais":RELAIS,
            "soll":soll,"namen":crate::licht::NAMEN,"token":self.token,"quittung":quittung})
            .to_string(),
        )
    }

    pub fn freigabe_beenden(&mut self) -> Result<()> {
        self.token.clear();
        self.kontakt = None;
        self.an = false;
        let Some(mut hand) = self.hand.take() else {
            return Ok(());
        };
        let Err(fehler) = hand.stop() else {
            return Ok(());
        };
        let verzoegert = hand.shutdown_report().is_some_and(|s| {
            s.off_acknowledged && s.zero_before_stop && s.zero_after_stop && !s.stopped
        });
        drop(hand);
        if !verzoegert {
            return Err(fehler);
        }
        // Das Gateway kann den Handbetrieb erst nach USB-Ruhe zurücknehmen.
        // Niemals erneut schreiben. Modus, Identität und alle Ausgänge frisch lesen.
        for pause in [2600, 1800, 1800] {
            std::thread::sleep(Duration::from_millis(pause));
            if let Ok(rack) = verbinden() {
                let aus = rack.snapshot().modules.iter().all(|m| {
                    m.channels.iter().all(|v| {
                        !matches!(v, Value::DO { setpoint: true })
                            && !matches!(v,Value::AO{setpoint} if *setpoint!=0)
                    })
                });
                if !aus {
                    return Err(fehler);
                }
                self.rack = Some(rack);
                eprintln!("Handbetrieb beendet und alle Ausgangswerte nach USB-Ruhe null");
                return Ok(());
            }
        }
        Err(fehler)
    }

    fn eingaenge(&mut self) -> Result<(bool, bool)> {
        if self
            .kontakt
            .is_some_and(|t| t.elapsed() >= Duration::from_secs(4))
        {
            self.freigabe_beenden()?;
        }
        if let Some(hand) = self.hand.as_mut() {
            return hand.kitchen_inputs();
        }
        self.lesen()
    }

    pub fn relaisstatus(&mut self) -> Result<String> {
        let rack = self.rack.as_mut().ok_or(Error::Closed)?;
        let p3 = rack.sample_module(3)?;
        let p5 = rack.sample_module(5)?;
        let p14 = rack.sample_module(14)?;
        let mut daten = [false; 7];
        for (i, (slot, kanal)) in RELAIS.into_iter().enumerate() {
            let modul = if slot == 3 { &p3 } else { &p5 };
            let Value::DO { setpoint } = modul.channel(kanal)? else {
                return Err(Error::Changed);
            };
            daten[i] = setpoint;
        }
        let grund = "Relais 3 + 5 · Handbetrieb inaktiv";
        Ok(
            serde_json::json!({"modus":"Relais lesen","ok":true,"rack":grund,"relais":RELAIS,
            "soll":daten,"namen":crate::licht::NAMEN,"diagnose14":p14.diagnostic,"ao14_null":p14.raw.len()==18 && p14.raw[..16].iter().all(|v|*v==0)})
            .to_string(),
        )
    }

    fn lesen(&mut self) -> Result<(bool, bool)> {
        if self.rack.is_none() {
            let rack = verbinden()?;
            self.status = if power() {
                "POWER · USB"
            } else {
                "ZENTRAL · Eingänge aktiv"
            }
            .into();
            for modul in &rack.snapshot().modules {
                if modul.diagnostic != 0 && modul.slot != 14 {
                    self.status.push_str(&format!(
                        " · Diagnose Platz {} (0x{:04X})",
                        modul.slot, modul.diagnostic
                    ));
                }
            }
            self.rack = Some(rack);
        }
        let rack = self.rack.as_mut().ok_or(Error::Closed)?;
        Ok((digital(rack.read(1, 1)?)?, digital(rack.read(1, 2)?)?))
    }
}

// Nur geänderte Relais schalten. Zuerst ausschalten, dann einschalten.
// Jeder Fehler beendet den Versuch ohne erneutes Einschalten.
fn ausgeben(
    alt: Bild,
    neu: Bild,
    mut setzen: impl FnMut(usize, usize, bool) -> Result<()>,
) -> Result<()> {
    for wert in [false, true] {
        for (i, (platz, kanal)) in RELAIS.into_iter().enumerate() {
            if neu[i] == wert && alt[i] != wert {
                setzen(platz, kanal, wert)?;
            }
        }
    }
    Ok(())
}

pub fn pruefstand(laptop: bool) -> Result<()> {
    use std::io::{self, IsTerminal};
    if !io::stdin().is_terminal() {
        return Err(Error::Blocked("Lokales Terminal erforderlich"));
    }
    eprintln!(
        "Nur beaufsichtigt, lastfrei und CAN getrennt. Auch Platz 4 ist im Rack. Bestätigung mit LASTFREI CAN GETRENNT. Danach beendet Eingabe den Versuch."
    );
    let mut antwort = String::new();
    if laptop {
        eprintln!(
            "Bei bewusst unversorgtem und vollständig unbeschaltetem Analogmodul 14 zusätzlich AO14 FREI anhängen."
        );
    }
    io::stdin()
        .read_line(&mut antwort)
        .map_err(|_| Error::Closed)?;
    let ao14_off = laptop && antwort.trim() == "LASTFREI CAN GETRENNT AO14 FREI";
    if !ao14_off && antwort.trim() != "LASTFREI CAN GETRENNT" {
        return Err(Error::Blocked("Abgebrochen"));
    }
    if power() {
        return Err(Error::Blocked("POWER nur lesend"));
    }
    let rack = verbinden()?;
    // Der Treiber überwacht auch die ungenutzten Ausgangsmodule und prüft sie auf Null.
    let mut hand = rack.start_manual(
        nummer()?,
        if ao14_off {
            xn300_usb::Bench::KitchenUnwiredAo14SupervisedUnloadedCanDisconnected
        } else if laptop {
            xn300_usb::Bench::KitchenRelaysSupervisedUnloadedCanDisconnected
        } else {
            xn300_usb::Bench::Experimental16DoSupervisedUnloadedCanDisconnected
        },
    )?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = io::stdin().read_line(&mut String::new());
        let _ = tx.send(());
    });
    if laptop {
        let lauf = tastertest(&mut hand, rx);
        hand.stop()?;
        return lauf;
    }
    let start = Instant::now();
    let mut licht = Licht::default();
    let mut alt = [false; 7];
    let lauf = (|| -> Result<()> {
        while start.elapsed() < Duration::from_secs(180)
            && matches!(rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty))
        {
            let di1 = digital(hand.read(1, 1)?)?;
            let di2 = digital(hand.read(1, 2)?)?;
            licht.messen(start.elapsed().as_millis() as u64, di1, di2);
            ausgeben(alt, licht.soll, |s, k, w| hand.set(s, k, w))?;
            alt = licht.soll;
        }
        Ok(())
    })();
    hand.stop()?;
    lauf
}

// Nur beim ausdrücklich bestätigten Terminaltest. Der normale Dienst und die
// Haussteuerung haben keinen Zugriff auf diesen getrennten Befehlskanal.
fn tastertest(hand: &mut xn300_usb::Manual, ende: std::sync::mpsc::Receiver<()>) -> Result<()> {
    use std::{fs, path::PathBuf, sync::mpsc::TryRecvError};
    let pfad = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR").ok_or(Error::Closed)?)
        .join("kitchen-test");
    fs::create_dir_all(&pfad).map_err(|_| Error::Closed)?;
    let rx =
        crate::verbindung::mit_frist(&pfad, Duration::from_secs(4)).map_err(|_| Error::Closed)?;
    let sitzung = fs::read_to_string("/proc/sys/kernel/random/uuid").map_err(|_| Error::Closed)?;
    let start = Instant::now();
    let mut zuletzt = start;
    let mut licht = Licht::default();
    let mut folge = 0u64;
    let offen = || {
        matches!(ende.try_recv(), Err(TryRecvError::Empty))
            && start.elapsed() < Duration::from_secs(180)
    };
    while offen() {
        if zuletzt.elapsed() >= Duration::from_secs(4) {
            return Err(Error::Watchdog);
        }
        let Ok(auftrag) = rx.recv_timeout(Duration::from_millis(100)) else {
            continue;
        };
        let token = format!("{}-{folge}", sitzung.trim());
        if auftrag.zeit.elapsed() >= Duration::from_millis(500) {
            return Err(Error::Watchdog);
        }
        let druck = auftrag.text == format!("Relaistaster {token}");
        if druck {
            licht.zentral(crate::licht::Befehl::Gruppentaster);
            hand.kitchen(licht.soll[0])?;
            folge += 1;
        } else if auftrag.text != "Relaisstatus" {
            return Err(Error::Blocked("Veralteter Testauftrag"));
        } else {
            hand.heartbeat()?;
        }
        zuletzt = Instant::now();
        let status = serde_json::json!({
            "ok":true,"modus":"Prüfstand","rack":"Relais 3 + 5 · Handbetrieb aktiv",
            "quittung":if druck {"Pi · USB-Sollwerte bestätigt"}else{""},
            "soll":licht.soll,"relais":RELAIS,"namen":crate::licht::NAMEN,
            "token":format!("{}-{folge}",sitzung.trim()),
            "rest_ms":180000u64.saturating_sub(start.elapsed().as_millis() as u64)
        });
        auftrag
            .antwort
            .send(status.to_string())
            .map_err(|_| Error::Closed)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rackbindung_ist_getrennt_von_der_freigabe() {
        assert_eq!(
            konfiguration(None, None).unwrap(),
            (STAMMRACK.to_owned(), false)
        );
        assert!(konfiguration(None, Some(STAMMRACK)).unwrap().1);
        assert!(!konfiguration(Some("00000001"), Some(STAMMRACK)).unwrap().1);
        assert!(konfiguration(Some("00000001"), Some("00000001")).unwrap().1);
        for wert in ["", "1234567", "0000000a", "000000000"] {
            assert!(konfiguration(Some(wert), Some(wert)).is_err());
        }
    }

    #[test]
    fn rackstatus_prueft_zuordnung_und_digitale_module() {
        assert!(!konfiguration(Some(POWER), Some(POWER)).unwrap().1);
        assert!(passt(POWER, POWER, KLEIN.into_iter()));
        assert!(passt(STAMMRACK, STAMMRACK, AUFBAU.into_iter()));
        assert!(!passt(POWER, STAMMRACK, KLEIN.into_iter()));
        assert!(!passt(POWER, POWER, AUFBAU.into_iter()));
        assert_eq!(digitalmodule(true), [1, 2, 3, 5, 6]);
        assert_eq!(digitalmodule(false), [1, 3, 5]);
    }

    #[test]
    fn relaisfolge_und_fehlerabbruch() {
        let mut aufrufe = vec![];
        ausgeben([false; 7], [true; 7], |s, k, w| {
            assert!(w);
            aufrufe.push((s, k));
            Ok(())
        })
        .unwrap();
        assert_eq!(
            aufrufe,
            [(3, 1), (3, 2), (3, 3), (3, 4), (5, 1), (5, 2), (5, 3)]
        );
        let mut n = 0;
        let fehler = ausgeben(
            [false, true, false, false, false, false, false],
            [true, false, true, false, false, false, false],
            |s, k, w| {
                n += 1;
                assert_eq!((s, k, w), (3, 2, false));
                Err(Error::Closed)
            },
        );
        assert!(fehler.is_err());
        assert_eq!(n, 1);
    }
}
