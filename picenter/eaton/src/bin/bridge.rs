#![forbid(unsafe_code)]
#[path = "../../../../raspi-kitchen-center/src/verbindung.rs"]
pub mod verbindung;

fn main() -> std::io::Result<()> {
    if std::env::args().nth(1).as_deref() != Some("--bruecke") {
        return Err(std::io::Error::other("Nur --bruecke"));
    }
    verbindung::bruecke()
}
