# Küchenlicht mit Raspberry Pi und Eaton XN300

## Zwei Standorte, ein Installer

| Node-RED unter KÜCHE | Gateway | Geprüfte Digitalmodule |
| --- | --- | --- |
| EATON RACK ZENTRAL · großes Rack in der Hauptverteilung | 05348586 | 1, 3 und 5 |
| EATON RACK POWER · kleines Rack, Standort noch offen | 05317113 | 1, 2, 3, 5 und 6 |

Pro Raspberry ist ein USB-Gateway vorgesehen. Der Dienst vergleicht Kennung, Aufbau und gespeichertes Projekt und prüft das Gateway und die angegebenen Digitalmodule. Im Handbetrieb stammt der Zustand aus der laufenden Überwachung. Die Anzeige verlängert keine Schaltsitzung. ONLINE bestätigt USB-Daten. Eine elektrische Rückmeldung der Kontakte liegt nicht vor. OFFLINE bedeutet fehlende Verbindung oder ausgebliebene Antwort. FEHLER weist auf eine unpassende Station oder eine fehlgeschlagene Prüfung hin. Ein Klick auf eine Zeile zeigt die Details.

### Raspberry Pi OS

[Kuechenlicht-Installer.run](Kuechenlicht-Installer.run) auf den jeweiligen Raspberry kopieren. Der Installer enthält statische ARM-Programme für 32 und 64 Bit und benötigt auf dem Pi weder Internet noch Rust. Raspberry Pi OS mit systemd, USB-Host und CDC ACM wird vorausgesetzt. In einem Terminal im Downloadordner zuerst die Plattform prüfen.

```bash
bash Kuechenlicht-Installer.run --pruefen
```

Auf dem Pi für ZENTRAL installieren oder aktualisieren, solange alle Ausgänge aus sind.

```bash
sudo bash Kuechenlicht-Installer.run --zentral
```

Auf dem separaten Pi für POWER ausschließlich den Lesedienst installieren.

```bash
sudo bash Kuechenlicht-Installer.run --power
```

Als SSH-Konto dient der Nutzer, der sudo aufruft. Bei Bedarf mit `--benutzer` angeben. Bestehende SSH-Sitzungen nach der ersten Installation neu öffnen. Der Installer richtet den Autostart ein, übernimmt die Version und sichert alte Dienstdateien unter `/var/backups`. Bei einem fehlgeschlagenen Dienststart stellt er diese Dateien wieder her. Netzwerk und SSH-Schlüssel bleiben lokal.

Eine neue Installation startet lesend. Bei einem Update bleibt die Freigabe am bisherigen ZENTRAL-Prüfstand erhalten. Nur für den unveränderten, beaufsichtigten Prüfaufbau gemäß Abschnitt Handbetrieb ist `--handbetrieb 05348586` vorgesehen. Vor einer Änderung der Verdrahtung mit `--lesen` deaktivieren. Die Ortsbezeichnung Hauptverteilung ist keine Freigabe für angeschlossene Verbraucher. POWER bleibt rein lesend.

### Node-RED verbinden

Die beiden Statuszeilen sind im Küchen-Flow und in der Laptop-Erweiterung enthalten. Die Verbindungen zu den beiden Pis sind voneinander unabhängig. Auf einem Linux-Bedienplatz mit systemd-Benutzerdiensten und Python 3 den Installer unter dem Node-RED-Benutzer aufrufen. SSH-Schlüssel, geprüfter Hostschlüssel und die Erlaubnis zur Weiterleitung des Unix-Sockets müssen vorhanden sein. Die Beispielziele durch die jeweiligen SSH-Ziele ersetzen.

```bash
bash Kuechenlicht-Installer.run --verbinden benutzer@pi-zentral
bash Kuechenlicht-Installer.run --verbinden-power benutzer@pi-power
```

Der erste Befehl setzt das Laptop-Ziel für ZENTRAL. Der zweite verbindet POWER separat auf Laptop oder Home-PC. Für ZENTRAL am Home-PC verwendet Node-RED den vorhandenen eingeschränkten Brückenschlüssel. Für einen anderen Pi die Umgebungsvariable `KITCHEN_PI_TARGET` im Node-RED-Dienst auf `benutzer@hostname` setzen und den Dienst neu starten. Hier muss die Anmeldung per Schlüssel den Befehl `/usr/local/bin/raspi-kitchen-center --bruecke` erlauben. Die bestehenden Geräte benötigen für ZENTRAL keine Umstellung.

### Paket selbst bauen

Im Ordner `raspi-kitchen-center` mit Rust und beiden musl-Zielen `installation/build.sh` ausführen. Die eingebettete SHA-256-Prüfsumme erkennt beschädigte Downloads.

## Handbetrieb 0.8.0

In Node-RED unter KÜCHE öffnet „Küchenlicht · Raspberry Pi“ den Gruppentaster. Laptop und Home-PC verwenden denselben Zustand auf dem Pi. Der Pi prüft die Identität des Racks und die Sollbestückung. Zum Schalten ist der bestätigte, beaufsichtigte Aufbau mit lastfreien Ausgängen, getrenntem CAN und unbeschaltetem, extern unversorgtem Analogmodul an Platz 14 erforderlich. Bei Änderungen am Prüfaufbau zuerst den Handbetrieb deaktivieren.

| Reihenfolge | 4DO-RNO | Kanäle |
| --- | --- | --- |
| 1–4 | Modul 3 | DO1–4 |
| 5–7 | Modul 5 | DO1–3 |

Ein Druck schaltet das erste Relais ein. Die weiteren Relais folgen auf dem Pi in Schritten von 500 ms. Ein weiterer Druck schaltet die ganze Gruppe aus, auch während der Folge. Die Anzeige übernimmt die per USB bestätigten Sollwerte. Eine elektrische Rückmeldung der Kontakte ist nicht verdrahtet.

Die Bereitschaft bleibt über Neustarts erhalten. Nur ein frischer Tastendruck startet die Ausgabe aus bestätigter Nullstellung. Jeder Schaltauftrag ist an eine vom Pi ausgestellte Kennung gebunden. Ohne Rückmeldung einer aktiven Bedienseite beendet der Pi nach vier Sekunden den Handbetrieb mit einem Abschaltversuch. Ohne USB-Verbindung kann das Programm die reale Abschaltung nicht garantieren. Nach einer Störung wird kein Einschaltauftrag wiederholt.

## Installation und Abgrenzung

- Der Rust-Dienst lauscht nur am lokalen Unix-Socket. Die bestehende SSH-Brücke des Home-PCs prüft den hinterlegten Pi-Schlüssel und ist auf den Brückenbefehl begrenzt. Der Laptop benutzt einen privaten SSH-Socket über den Benutzerdienst `kitchen-button.service`. Die Schlüssel und die lokale Freigabe bleiben auf den Geräten.
- Der installierte Pi-Dienst bezieht die Freigabe aus der lokalen Einstellung `KITCHEN_RELAY_RACK`. Die Vorlage ist ohne die örtliche Freigabe nur lesend aktiv. Die Handbetriebsschnittstelle verwendet `Relaisstatus` und einen sitzungsgebundenen `Relaistaster`. Die bisherige Eingangs- und Szenensimulation ist getrennt und kann keine Ausgänge einschalten.
- Das Laptop-Dashboard wird als lokale Erweiterung mit `node-red/laptop/build.cjs` aus der vorhandenen Laptop-Laufzeitkopie erzeugt. Die beiden Argumente sind Eingabe- und Ausgabepfad. Die zugehörigen Node-Dateien liegen daneben. Das Home-PC-Dashboard verwendet dieselbe Vorlage im Küchen-Flow und die Knoten im Node-RED-Projekt.
- Für den isolierten Testbetrieb an der Konsole bleibt `--tastertest` auf drei Minuten begrenzt. Er ist unabhängig vom dauerhaften Dienst. Niemals zwei USB-Besitzer parallel betreiben.
- Der im Küchenprojekt enthaltene XN300-Treiber erweitert den bisherigen Rust-Treiber um die auf Modul 3 und 5 begrenzte Schaltfolge. Andere Ausgangsmodule werden im Küchenbetrieb ausschließlich gelesen. Für die nicht belegten Analogausgänge bleiben alle acht Sollwerte null. Das Prüfrack meldet am unversorgten Modul im Lesebetrieb 0x0001 und im Handbetrieb zeitweise 0x0021. Bei abweichendem Aufbau oder Änderungen der überwachten Werte wird der Versuch beendet.

## Prüfung ohne reale Ausgänge

`./pruefen.sh` prüft Rust, virtuelle USB-Telegramme, Zeitfolge, Abschaltung, ARM1176 und die lokale Schnittstelle. Dafür sind Rust, Clippy, rustfmt, die Ziele arm-unknown-linux-musleabihf und aarch64-unknown-linux-musl sowie qemu-arm und qemu-aarch64 erforderlich. `npm test --prefix node-red/laptop` prüft die Tasterbefehle. Node-RED verwendet zusätzlich die regulären Flow-Prüfungen des Hausprojekts.
