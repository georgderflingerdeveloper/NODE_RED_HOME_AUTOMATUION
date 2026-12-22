//! Gemeinsamer Kern. Die Zeit kommt in monotonen Millisekunden vom Aufrufer.
pub const NAMEN: [&str; 7] = [
    "Küche oben",
    "Eck hinten",
    "Dunstabzug Licht",
    "Licht 4",
    "Licht 5",
    "Licht 6",
    "Licht 7",
];
pub const RELAIS: [(usize, usize); 7] = [(3, 1), (3, 2), (3, 3), (3, 4), (5, 1), (5, 2), (5, 3)];
pub type Bild = [bool; 7];
const ENTPRELLEN: u64 = 30;
const DOPPELKLICK: u64 = 500;
const NACHLAUF: u64 = 120_000;

#[derive(Debug, PartialEq)]
pub enum Befehl {
    Status,
    Gruppentaster,
    Szene(Bild),
    Einzel(usize, bool),
}

pub fn befehl(text: &str) -> Option<Befehl> {
    use Befehl::*;
    let text = text.trim().to_lowercase();
    match text.as_str() {
        "status" => return Some(Status),
        "gruppentaster" => return Some(Gruppentaster),
        "all-lights-on" | "turn-all-lights-on" | "alles ein" | "küche ein" | "hell" => {
            return Some(Szene([true; 7]));
        }
        "all-lights-off" | "turn-all-lights-off" | "alles aus" | "küche aus" => {
            return Some(Szene([false; 7]));
        }
        "kochen" => return Some(Szene([true, true, true, false, false, false, false])),
        "abend" => return Some(Szene([false, true, false, false, false, false, false])),
        _ => {}
    }
    if let Some(bits) = text.strip_prefix("szene ") {
        if bits.len() != 7 || !bits.bytes().all(|b| matches!(b, b'0' | b'1')) {
            return None;
        }
        return Some(Szene(std::array::from_fn(|i| bits.as_bytes()[i] == b'1')));
    }
    let (name, wert) = text.rsplit_once(' ')?;
    let an = match wert {
        "ein" => true,
        "aus" => false,
        _ => return None,
    };
    let kanal = NAMEN
        .iter()
        .position(|n| n.to_lowercase() == name)
        .or_else(|| {
            ["licht 1", "licht 2", "licht 3"]
                .iter()
                .position(|n| *n == name)
        })?;
    Some(Einzel(kanal, an))
}

#[derive(Default)]
struct Eingang {
    roh: bool,
    seit: u64,
    stabil: bool,
}

impl Eingang {
    fn neu(wert: bool, jetzt: u64) -> Self {
        Self {
            roh: wert,
            stabil: wert,
            seit: jetzt,
        }
    }
    fn flanke(&mut self, wert: bool, jetzt: u64) -> bool {
        if self.roh != wert {
            self.roh = wert;
            self.seit = jetzt;
        }
        if self.stabil != wert && jetzt - self.seit >= ENTPRELLEN {
            self.stabil = wert;
            return true;
        }
        false
    }
}

#[derive(Default)]
pub struct Licht {
    pub soll: Bild,
    eingang: Option<[Eingang; 2]>,
    erster_druck: Option<u64>,
    pub aus_um: Option<u64>,
    pub bewegungen: u64,
    pub druecke: u64,
    pub spur: (&'static str, u32),
}

impl Licht {
    pub fn signale(&self) -> Option<[bool; 2]> {
        self.eingang.as_ref().map(|[t, m]| [t.stabil, m.stabil])
    }

    pub fn getrennt(&mut self) {
        if self.eingang.take().is_some() {
            self.soll = [false; 7];
            self.erster_druck = None;
            self.aus_um = None;
            self.spur = ("Eaton getrennt", line!());
        }
    }

    pub fn tick(&mut self, jetzt: u64) {
        if self.aus_um.is_some_and(|ende| jetzt >= ende) {
            self.soll = [false; 7];
            self.aus_um = None;
            self.spur = ("Nachlauf beendet", line!());
        }
    }

    pub fn messen(&mut self, jetzt: u64, taster: bool, melder: bool) {
        self.tick(jetzt);
        // Beim Anstecken oder Neustart löst ein gehaltener Taster nichts aus.
        let Some([t, m]) = &mut self.eingang else {
            self.eingang = Some([Eingang::neu(taster, jetzt), Eingang::neu(melder, jetzt)]);
            self.spur = ("Eaton bereit", line!());
            return;
        };
        if m.flanke(melder, jetzt) {
            self.bewegungen += u64::from(melder);
            self.spur = ("Bewegungsmelder", line!());
        }
        if !t.flanke(taster, jetzt) || !taster {
            return;
        }
        self.druecke += 1;
        if self
            .erster_druck
            .is_some_and(|start| jetzt - start <= DOPPELKLICK)
        {
            self.soll = [true; 7];
            self.aus_um = Some(jetzt + NACHLAUF);
            self.erster_druck = None;
            self.spur = ("Doppelklick · zwei Minuten", line!());
        } else {
            // Ein Druck löscht auch eine aktive Teilgruppe oder den Nachlauf.
            self.soll = [!self.soll.contains(&true); 7];
            self.aus_um = None;
            self.erster_druck = Some(jetzt);
            self.spur = ("Taster", line!());
        }
    }

    pub fn zentral(&mut self, befehl: Befehl) {
        match befehl {
            Befehl::Status => return,
            Befehl::Gruppentaster => {
                self.soll = [!self.soll.contains(&true); 7];
                self.spur = ("Laptop · Gruppentaster", line!());
            }
            Befehl::Szene(bild) => {
                self.soll = bild;
                self.spur = ("Gruppe oder Szene", line!());
            }
            Befehl::Einzel(i, an) => {
                self.soll[i] = an;
                self.spur = ("Einzellicht", line!());
            }
        }
        self.aus_um = None;
        self.erster_druck = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prellen_halten_und_neustart() {
        let mut l = Licht::default();
        for (t, w) in [
            (0, true),
            (99, true),
            (100, false),
            (150, false),
            (170, true),
            (180, false),
            (190, true),
            (219, true),
        ] {
            l.messen(t, w, false);
            assert_eq!(l.soll, [false; 7]);
        }
        l.messen(220, true, false);
        l.messen(6000, true, false);
        assert_eq!(l.druecke, 1);
        assert_eq!(l.soll, [true; 7]);
        l.getrennt();
        l.messen(6100, true, false);
        assert_eq!(l.soll, [false; 7]);
    }

    fn doppelt(abstand: u64) -> Licht {
        let mut l = Licht::default();
        for (t, w) in [
            (0, false),
            (10, true),
            (40, true),
            (80, false),
            (110, false),
            (10 + abstand, true),
            (40 + abstand, true),
        ] {
            l.messen(t, w, false);
        }
        l
    }
    #[test]
    fn doppelklick_und_nachlauf() {
        let mut l = doppelt(500);
        l.tick(120539);
        assert_eq!(l.soll, [true; 7]);
        l.tick(120540);
        assert_eq!(l.soll, [false; 7]);
        assert_eq!(doppelt(501).soll, [false; 7]);
    }
    #[test]
    fn zentralbefehle_und_naechster_druck() {
        let mut l = doppelt(200);
        for cmd in [
            "Küche aus",
            "Licht 2 ein",
            "Eck hinten ein",
            "Eck hinten ein",
        ] {
            l.zentral(befehl(cmd).unwrap());
        }
        l.tick(121000);
        assert_eq!(l.soll, [false, true, false, false, false, false, false]);
        for (t, w) in [
            (121010, false),
            (121050, false),
            (121060, true),
            (121090, true),
        ] {
            l.messen(t, w, false)
        }
        assert_eq!(l.soll, [false; 7]);
    }
    #[test]
    fn alle_szenen_und_ungueltige_befehle() {
        for n in 0..128 {
            let bild = std::array::from_fn(|i| n & (64 >> i) != 0);
            assert_eq!(befehl(&format!("Szene {n:07b}")), Some(Befehl::Szene(bild)));
        }
        for text in [
            "",
            "Szene 000000",
            "Szene 00000002",
            "Licht 8 ein",
            "Küche 50%",
            "Licht 0 aus",
            "Szene 00000ä",
            "OFF",
        ] {
            assert_eq!(befehl(text), None)
        }
        for text in [
            "ALL-LIGHTS-ON",
            "TURN-ALL-LIGHTS-ON",
            "Küche ein",
            "Alles ein",
        ] {
            assert_eq!(befehl(text), Some(Befehl::Szene([true; 7])));
        }
        for text in [
            "ALL-LIGHTS-OFF",
            "TURN-ALL-LIGHTS-OFF",
            "Küche aus",
            "Alles aus",
        ] {
            assert_eq!(befehl(text), Some(Befehl::Szene([false; 7])));
        }
    }
    #[test]
    fn laptop_ohne_doppelklick_und_mit_teilgruppe() {
        let mut l = Licht::default();
        for an in [true, false, true, false] {
            l.zentral(befehl("Gruppentaster").unwrap());
            assert_eq!(l.soll, [an; 7]);
            assert_eq!(l.aus_um, None);
        }
        l.zentral(befehl("Abend").unwrap());
        l.zentral(Befehl::Gruppentaster);
        assert_eq!(l.soll, [false; 7]);
        let mut l = doppelt(300);
        l.zentral(Befehl::Gruppentaster);
        assert_eq!(l.soll, [false; 7]);
        assert_eq!(l.aus_um, None);
    }
    #[test]
    fn bewegung_ohne_schalten() {
        let mut l = Licht::default();
        for (t, m) in [
            (0, false),
            (10, true),
            (41, true),
            (120, false),
            (155, false),
        ] {
            l.messen(t, false, m);
            assert!(!l.soll.contains(&true));
        }
        assert_eq!(l.bewegungen, 1);
        assert_eq!(l.signale(), Some([false, false]));
        l.getrennt();
        assert_eq!(l.signale(), None);
    }
}
