# Eaton XN300 in Rust

Zwei Rust-Bibliotheken für den XN-312-GW-CAN am Linux-USB-Port. `xn300` enthält das Protokoll und die dynamische Rack-API, `xn300-usb` öffnet die passenden Geräte und liefert den lesenden Monitor. Die [Node-RED-Bibliothek](../README.md) und Rust nutzen denselben Anschlusstyp und dieselben Steckplatznummern. Pro USB-Port immer nur einen Treiber betreiben.

## Lesen

Im Verzeichnis `rust` mit stabilem Rust ab 1.88 bauen. Für den Pi 1 ist das Ziel ARMv6 mit statischer musl-Laufzeit eingerichtet.

```bash
cargo build --locked --release
cargo test --locked --workspace
node --test node-red/antwortzeiten.test.mjs
rustup target add arm-unknown-linux-musleabihf
cargo pi
```

Der Monitor erkennt alle passenden Gateways (188a:3100), öffnet die Ports exklusiv und prüft Typ, Seriennummer, Prüfsummen, Objektantworten sowie die Bestückung vor und nach dem Lesen. Mit mehreren Racks arbeitet er nacheinander. Für parallele Abfragen in der Anwendung pro Rack ein eigenes Handle benutzen. Kein automatischer Wechsel auf eine neue Gerätekennung.

```bash
target/release/xn300-monitor 2
```

Optionale Argumente nach der Zykluszahl sind USB-Ort, Steckplatz und Kanal. Beispielsweise liest `xn300-monitor 3 1-1.1 2 4` am USB-Ort 1-1.1 dreimal zusätzlich den vierten Kanal an Platz 2. Die Standardausgabe enthält ein JSON-Objekt je Rack und Zyklus. Bei einer fehlerhaften Kanaladresse enthält `sample.error` den Grund. Die weiteren Zyklen laufen weiter. Eine fehlerhafte Rackabfrage liefert die Diagnose und einen Fehlerstatus.

## Rust-API

Als Pfadabhängigkeit genügt `xn300-usb`. Die Typen des Protokolls werden mit exportiert. Steckplätze und Kanäle beginnen bei 1.

```rust
use xn300_usb::{discover, Result, Error};

fn lesen() -> Result<()> {
    for device in discover()? {
        let mut rack = device.connect()?;
        let bild = rack.refresh()?;
        println!("{} {:?}", bild.serial, bild.mismatch);
        for m in &bild.modules {
            println!("{} {} {:?}", m.slot, m.model, m.channels);
        }
        match rack.read(1, 1) {
            Ok(wert) => println!("{wert:?}"),
            Err(Error::MissingModule(platz)) => eprintln!("Platz {platz} fehlt"),
            Err(e) => return Err(e),
        }
        println!("{:?}", rack.metrics().snapshot());
    }
    Ok(())
}
```

`snapshot()` ist das letzte vollständige Prozessabbild. `refresh()` ersetzt es nur nach einem vollständigen, konsistenten Durchlauf. `read()` prüft die Adresse und liest den Steckplatz frisch, ohne das Prozessabbild zu verändern. Nach einer Änderung des Aufbaus die Zuordnung prüfen und neu verbinden. Unbekannte Typen bleiben mit Kennzahl und Rohdaten sichtbar. Ein unbekannter Kanaltyp ergibt `Unsupported`, eine ungültige Kanalnummer `MissingChannel`.

| XN-322-Modul | Lesen | Handbetrieb |
| --- | --- | --- |
| 16DI-PD | 16 digitale Eingänge | Lesen |
| 7AI-U2PT | 7 vorzeichenbehaftete Rohwerte, 18 oder 20 Bytes, Drahtbruch ergibt null | Lesen |
| 4DO-RNO | 4 Relais-Sollwerte | Kanalweise setzen, übrige Bits erhalten |
| 16DO-P05 | 16 Sollwerte und Diagnose | Experimentell, separat freizugeben |
| 8AO-U2 | 8 analoge Sollwerte und Diagnose | Nur lesen |

## Überwachter Prüfstand

Nur für einen beaufsichtigten, lastfreien Aufbau mit getrenntem CAN. Der USB-Verdrahtungstest ist keine Sicherheitsfunktion. Die [Eaton-Dokumentation](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf#page=25) beschreibt CANopen im Verdrahtungstest als deaktiviert. Ein angezeigter Sollwert belegt keine Kontaktstellung.

1. `rack.start_manual(erwartete_seriennummer, Bench::SupervisedUnloadedCanDisconnected)` prüft den Aufbau erneut. Fremder Handbetrieb, abweichendes Soll, unbekannte Module, Gatewayfehler, aktive Ausgänge oder Ausgangsdiagnosen sperren den Start. Für 16DO ist die angenommene Maskencodierung nur simuliert. Sie erfordert ausdrücklich `Bench::Experimental16DoSupervisedUnloadedCanDisconnected`.
2. Im zurückgegebenen `Manual` setzt `set(platz, kanal, bool)` den gewünschten Kanal und prüft das Sollwertbyte. `read` liest Kanäle. Jeder erfolgreiche Bedienauftrag oder `heartbeat()` erneuert das Zeitfenster von fünf Sekunden. Der USB-Thread überwacht zusätzlich den Aufbau und die digitalen Sollwerte. Keine automatische Wiederholung von Ein-Befehlen.
3. `stop()` beendet die Sitzung. Ebenso lösen Fehler, ungültige Adressen, Drahtbruch auf einem abgefragten Analogeingang, Abbruch des Handles und ausbleibende Bedienung die Rücknahme aus. Der Treiber adressiert alle bekannten Digitalausgangsmodule am bestätigten Aufbau, prüft die Nullwerte, fordert Stopp an und liest erneut. Nach einer fehlenden Quittung versucht er die übrigen Ausgänge weiterhin auszuschalten.
4. Bei unbestätigter Abschaltung kommt `Error::Unconfirmed`. `shutdown_report()` trennt Quittung, Rücklesen und Modusende. `contactsOff` bleibt ohne elektrische Rückmeldung unbekannt. Bei verändertem oder nicht mehr prüfbarem Aufbau werden keine alten Masken geschrieben. Der Stopp wird trotzdem versucht. Eine beendete Sitzung lässt sich nicht durch einen neuen Ein-Befehl reaktivieren.

Bei USB-Trennung, Stromausfall, Prozessabsturz oder blockiertem Rechner kann die Software keine Abschaltung garantieren. Die Zeitüberwachung ist kein Hardware-Watchdog. Die Reaktion des realen Gateways, die 16DO-Codierung und die Kontaktstellung sind vor einer Nutzung am Prüfstand gesondert nachzuweisen. Das Beispiel und die Tests schalten keine realen Ausgänge.

## Antwortzeiten für Node-RED

Der [Beispielflow](node-red/Antwortzeiten.json) verwendet nur Standardknoten. Den Monitor im Suchpfad von Node-RED bereitstellen oder den absoluten Programmpfad im Exec-Knoten setzen. Der Flow startet nur per manuellem Impuls und erwartet einen freien Port. Die erste Ausgabe liefert je Messgröße den letzten Wert in Millisekunden unter `msg.payload`, dazu Minimum, Mittel, Maximum, Aufrufe und Fehler. Die zweite meldet Abweichungen und Fehler.

Messungen verwenden eine monotone Uhr. Die API liefert über `metrics().snapshot()` und der Monitor unter `timings` dieselben Felder in Mikrosekunden. `lastUs`, `minUs`, `maxUs`, `meanUs`, `calls` und `failures` gelten pro Messgröße seit Erzeugung des Messobjekts, einschließlich fehlgeschlagener Aufrufe. Bei Bedarf vor dem Start ein Handle mit `rack.metrics()` behalten, damit die Daten auch nach dem Stopp verfügbar sind.

| Schlüssel | Messgrenze |
| --- | --- |
| connect / refresh | Vollständige Rackabfrage ab geöffnetem Port |
| read | Einzelner API-Aufruf einschließlich Prüfung oder lokaler Ablehnung |
| slot.N | Prozessdaten des Steckplatzes einschließlich Buspause und Dekodierung |
| usb | Einzelnes Telegramm ab Transportaufruf bis zur Rahmenprüfung ohne vorgeschaltete 2-ms-Pause |
| start / set / heartbeat / stop | Aufruf bis Rückgabe einschließlich der erforderlichen Prüfungen |
| shutdown | Rücknahme und Rücklesen im USB-Thread, auch bei Zeitüberschreitung |

Der lesende Monitor erzeugt keine Schaltzeitmessungen. Die Anwendung kann die Messwerte ihrer aktiven Sitzung selbst als JSON ausgeben. Die Zeitmessungen sind verschachtelt und dürfen nicht addiert werden.

## Prüfstand dokumentieren

Auf dem HP-Laptop am 21.12.2026 alle 14 Module gelesen. Zehn vollständige Folgeabfragen dauerten im Mittel 190,93 ms, elf einzelne Kanalabrufe 25,49 ms und 550 USB-Antworten 2,14 ms. Die USB-Zeit ist keine elektrische Relaislaufzeit. Das Rack hatte drei gespeicherte Sollmodule. Keine Ausgänge betätigt. Die Tests verwenden synthetische Racks und die anonymisierte Node-RED-Testdatei. Ein optionaler lokaler Mitschnitt mit 14 Modulen lässt sich separat prüfen.

```bash
XN300_RECORDING=/pfad/zur/messung.json cargo test -p xn300 local_recording -- --ignored
```
