//! Pro Auftrag eine kurze lokale Verbindung, ohne Warteschlange auf dem Pi.
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    path::Path,
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
    time::{Duration, Instant},
};

pub struct Auftrag {
    pub text: String,
    pub zeit: Instant,
    pub antwort: SyncSender<String>,
}

fn zeile(reader: &mut impl BufRead, grenze: u64) -> io::Result<Option<String>> {
    let mut text = String::new();
    if reader.take(grenze).read_line(&mut text)? == 0 {
        return Ok(None);
    }
    if !text.ends_with('\n') {
        return Err(io::Error::other("Ungültige Zeile"));
    }
    text.pop();
    Ok(Some(text))
}

pub fn starten(dir: &Path) -> io::Result<Receiver<Auftrag>> {
    mit_frist(dir, Duration::from_millis(750))
}

pub fn mit_frist(dir: &Path, limit: Duration) -> io::Result<Receiver<Auftrag>> {
    let pfad = dir.join("licht.sock");
    if pfad.exists() {
        if UnixStream::connect(&pfad).is_ok() {
            return Err(io::Error::other("Dienst bereits aktiv"));
        }
        std::fs::remove_file(&pfad)?;
    }
    let server = UnixListener::bind(pfad)?;
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        for stream in server.incoming().flatten() {
            let _ = bedienen(stream, &tx, limit);
        }
    });
    Ok(rx)
}

fn bedienen(mut stream: UnixStream, tx: &SyncSender<Auftrag>, limit: Duration) -> io::Result<()> {
    stream.set_read_timeout(Some(limit))?;
    stream.set_write_timeout(Some(limit))?;
    if let Some(text) = zeile(&mut BufReader::new(&stream), 128)? {
        let limit = if text == "Handbetrieb beenden" {
            Duration::from_secs(14)
        } else {
            limit
        };
        stream.set_write_timeout(Some(limit))?;
        let (antwort, rx) = mpsc::sync_channel(1);
        if tx
            .try_send(Auftrag {
                text,
                zeit: Instant::now(),
                antwort,
            })
            .is_ok()
            && let Ok(status) = rx.recv_timeout(limit)
        {
            writeln!(stream, "{status}")?;
        }
    }
    Ok(())
}

/// Vom eingeschränkten SSH-Schlüssel erreichbar. Keine Shell und kein frei wählbarer Pfad.
pub fn bruecke() -> io::Result<()> {
    let test = std::env::var_os("XDG_RUNTIME_DIR")
        .map(std::path::PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("kitchen-test/licht.sock"));
    let mut stdin = io::stdin().lock();
    while let Some(text) = zeile(&mut stdin, 128)? {
        // Beide Node-RED-Instanzen bedienen dieselbe Sitzung auf dem Pi.
        // Ein Auftrag aus dem Lesebetrieb darf keine neue Schaltsitzung auslösen.
        let normal = Path::new("/run/raspi-kitchen-center/licht.sock");
        let relay = text == "Relaisstatus" || text.starts_with("Relaistaster ");
        let mut stream = if let Some(test) = test.as_ref().filter(|p| relay && p.exists()) {
            UnixStream::connect(test).or_else(|_| UnixStream::connect(normal))?
        } else {
            UnixStream::connect(normal)?
        };
        stream.set_read_timeout(Some(Duration::from_secs(
            if text == "Handbetrieb beenden" { 15 } else { 4 },
        )))?;
        writeln!(stream, "{text}")?;
        let reply = zeile(&mut BufReader::new(stream), 4096)?
            .ok_or_else(|| io::Error::other("Keine Antwort"))?;
        println!("{reply}");
    }
    Ok(())
}
