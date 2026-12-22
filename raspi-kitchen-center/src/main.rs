#![forbid(unsafe_code)]

mod eaton;
mod licht;
mod verbindung;
use licht::*;
use serde_json::json;
use std::{
    env, fs, io,
    os::{
        linux::net::SocketAddrExt,
        unix::{
            ffi::OsStrExt,
            net::{SocketAddr, UnixDatagram},
        },
    },
    path::Path,
    thread,
    time::{Duration, Instant},
};

fn model() -> String {
    fs::read_to_string("/proc/device-tree/model")
        .map(|s| s.trim_end_matches(['\0', '\n']).to_owned())
        .unwrap_or_else(|_| env::consts::ARCH.to_owned())
}

fn publish(dir: &Path, text: &str) -> io::Result<()> {
    let tmp = dir.join("status.tmp");
    fs::write(&tmp, text)?;
    fs::rename(tmp, dir.join("status"))
}

fn notification_socket(path: &Path) -> io::Result<UnixDatagram> {
    let addr = match path.as_os_str().as_bytes().strip_prefix(b"@") {
        Some(name) => SocketAddr::from_abstract_name(name)?,
        None => SocketAddr::from_pathname(path)?,
    };
    let socket = UnixDatagram::unbound()?;
    socket.set_write_timeout(Some(Duration::from_secs(2)))?;
    socket.connect_addr(&addr)?;
    Ok(socket)
}

// Das Lebenszeichen kommt aus der Hauptschleife nach erfolgreicher Arbeit.
fn cycle(dir: &Path, text: &str, socket: Option<&UnixDatagram>, first: bool) -> io::Result<()> {
    publish(dir, text)?;
    if let Some(socket) = socket {
        let msg = if first {
            "READY=1\nWATCHDOG=1"
        } else {
            "WATCHDOG=1"
        };
        socket.send(msg.as_bytes())?;
    }
    Ok(())
}

fn bericht(licht: &Licht, board: &str, jetzt: u64, rack: &str, ok: bool) -> String {
    let (ereignis, zeile) = licht.spur;
    json!({
        "ok":ok,"version":env!("CARGO_PKG_VERSION"),"geraet":board,"laufzeit_ms":jetzt,
        "modus":"Simulation · Relais gesperrt","rack":rack,
        "di1":licht.signale().map(|s|s[0]),"di2":licht.signale().map(|s|s[1]),
        "druecke":licht.druecke,"bewegungen":licht.bewegungen,
        "soll":licht.soll,"relais":RELAIS,"namen":NAMEN,
        "rest_ms":licht.aus_um.map(|t|t.saturating_sub(jetzt)),
        "ereignis":ereignis,"zeile":zeile
    })
    .to_string()
}

fn dienst(dir: &Path, board: &str, usb: bool) -> io::Result<()> {
    let start = Instant::now();
    let socket = env::var_os("NOTIFY_SOCKET")
        .map(|name| notification_socket(Path::new(&name)))
        .transpose()?;
    let handbetrieb = usb && eaton::freigegeben();
    let rx = if handbetrieb {
        verbindung::mit_frist(dir, Duration::from_secs(4))?
    } else {
        verbindung::starten(dir)?
    };
    let mut leser = eaton::Leser::default();
    let mut licht = Licht::default();
    let mut melden = 0;
    loop {
        let runde = Instant::now();
        if usb {
            leser.zyklus(start, &mut licht)
        } else {
            leser.status = "Virtuell".into()
        }
        let jetzt = start.elapsed().as_millis() as u64;
        licht.tick(jetzt);
        if let Ok(auftrag) = rx.try_recv() {
            let text = auftrag.text.as_str();
            let frisch = auftrag.zeit.elapsed() < Duration::from_millis(500);
            let antwort = if text == "Handbetrieb beenden" {
                leser
                    .freigabe_beenden()
                    .map(|_| json!({"ok":true}).to_string())
            } else if !frisch {
                Err(xn300_usb::Error::Watchdog)
            } else if text == "Rackstatus" {
                Ok(leser.rackstatus())
            } else if eaton::power() {
                Ok(json!({"ok":false,"rack":"POWER · nur Status"}).to_string())
            } else if handbetrieb && (text == "Relaisstatus" || text.starts_with("Relaistaster ")) {
                leser.relais(text)
            } else if text == "Relaisstatus" {
                leser.relaisstatus()
            } else {
                let b = befehl(text);
                let ok = b.is_some();
                if let Some(b) = b {
                    licht.zentral(b);
                }
                Ok(bericht(&licht, board, jetzt, &leser.status, ok))
            };
            let daten = antwort.unwrap_or_else(|e| {
                if !matches!(e, xn300_usb::Error::Blocked("Tasterzustand veraltet"))
                    && let Err(stop) = leser.freigabe_beenden()
                {
                    eprintln!("{stop}");
                }
                eprintln!("Relais: {e}");
                json!({"ok":false,"rack":e.to_string()}).to_string()
            });
            if auftrag.antwort.send(daten).is_err() && text.starts_with("Relaistaster ") {
                leser.freigabe_beenden().map_err(io::Error::other)?;
            }
        }
        if jetzt >= melden {
            cycle(
                dir,
                &bericht(&licht, board, jetzt, &leser.status, true),
                socket.as_ref(),
                melden == 0,
            )?;
            melden = jetzt + 1000;
        }
        thread::sleep(Duration::from_millis(15).saturating_sub(runde.elapsed()));
    }
}

// Reproduzierbare Simulation mit virtueller Zeit auf allen drei Rechnern.
fn simulation() -> io::Result<()> {
    use io::BufRead;
    let mut licht = Licht::default();
    let mut zeit = 0u64;
    for zeile in io::stdin().lock().lines() {
        let text = zeile?;
        let mut ok = true;
        if let Some(b) = befehl(&text) {
            licht.zentral(b)
        } else if let Some(daten) = text.strip_prefix("DI ") {
            let mut teile = daten.split_whitespace();
            let delta = teile.next().and_then(|n| n.parse::<u32>().ok());
            match (delta, teile.next(), teile.next()) {
                (Some(ms), Some(bits @ ("00" | "01" | "10" | "11")), None) => {
                    zeit += u64::from(ms);
                    licht.messen(zeit, bits.starts_with('1'), bits.ends_with('1'));
                }
                _ => ok = false,
            }
        } else {
            ok = false
        }
        println!("{}", bericht(&licht, "Simulation", zeit, "Virtuell", ok));
    }
    Ok(())
}

fn main() -> io::Result<()> {
    let board = model();
    match env::args().nth(1).as_deref() {
        Some("--bruecke") => verbindung::bruecke(),
        Some("--simulation") => simulation(),
        Some("--pruefstand") => eaton::pruefstand(false).map_err(io::Error::other),
        Some("--tastertest") => eaton::pruefstand(true).map_err(io::Error::other),
        Some(modus @ ("--dienst" | "--virtuell")) => {
            let dir = env::var_os("RUNTIME_DIRECTORY")
                .ok_or_else(|| io::Error::other("Laufzeitverzeichnis fehlt"))?;
            dienst(Path::new(&dir), &board, modus == "--dienst")
        }
        Some("--lesen") => {
            let mut leser = eaton::Leser::default();
            let mut licht = Licht::default();
            let start = Instant::now();
            for _ in 0..40 {
                leser.zyklus(start, &mut licht);
                println!(
                    "{}",
                    bericht(
                        &licht,
                        &board,
                        start.elapsed().as_millis() as u64,
                        &leser.status,
                        true
                    )
                );
                if licht.signale().is_none() {
                    return Err(io::Error::other(leser.status));
                }
            }
            Ok(())
        }
        None => {
            println!(
                "{}",
                bericht(&Licht::default(), &board, 0, "Diagnose", true)
            );
            Ok(())
        }
        _ => Err(io::Error::other("Unbekannte Betriebsart")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nur_erfolgreiche_zyklen_melden_sich() -> io::Result<()> {
        let dir = env::temp_dir().join(format!("kitchen-watchdog-{}", std::process::id()));
        fs::create_dir(&dir)?;
        let path = dir.join("notify");
        let listener = UnixDatagram::bind(&path)?;
        listener.set_nonblocking(true)?;
        let socket = notification_socket(&path)?;
        let mut buf = [0; 64];
        for (first, msg) in [(true, "READY=1\nWATCHDOG=1"), (false, "WATCHDOG=1")] {
            cycle(&dir, "ok", Some(&socket), first)?;
            let n = listener.recv(&mut buf)?;
            assert_eq!(&buf[..n], msg.as_bytes());
        }
        assert!(cycle(&dir.join("fehlt"), "fehler", Some(&socket), false).is_err());
        assert_eq!(
            listener.recv(&mut buf).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        fs::remove_file(dir.join("status"))?;
        fs::remove_file(path)?;
        fs::remove_dir(dir)
    }

    #[test]
    fn status_wird_ersetzt() -> io::Result<()> {
        let dir = env::temp_dir().join(format!("kitchen-test-{}", std::process::id()));
        fs::create_dir(&dir)?;
        publish(&dir, "eins")?;
        publish(&dir, "zwei")?;
        assert_eq!(fs::read_to_string(dir.join("status"))?, "zwei");
        assert!(!dir.join("status.tmp").exists());
        fs::remove_file(dir.join("status"))?;
        fs::remove_dir(dir)
    }
}
