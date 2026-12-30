# PICENTER2 · Licht im Hausnetz

[Die Küche](http://192.168.0.150:1881/ui/#!/0) und [das Raumlicht](http://192.168.0.150:1881/ui/#!/1) laufen auf PICENTER2 auch bei ausgeschaltetem HOME-PC. Die neue Node-RED-Instanz läuft auf Port 1881 mit eigenem Benutzerordner. GEORGSHOME2 auf 1880 bleibt für das Georgszimmer aktiv. Der Editor von 1881 ist nur lokal unter `/editor/` erreichbar. Das Dashboard ist für das lokale Hausnetz vorgesehen.

## Bedienung

Ein Tastendruck schaltet alle sieben Küchenlichter ein, bei eingeschalteter Teilgruppe alle aus. Ein zweiter Druck innerhalb von 500 ms startet zwei Minuten Licht. Ein späterer Druck oder ein zentraler Befehl beendet diesen Nachlauf. Die Logik läuft in Rust. Der Pi liest die Relais vor der Freigabe zurück. Einen bereits gehaltenen Taster übernimmt er als Startpegel. Ein unterbrochener Schaltauftrag wird nicht wiederholt.

| Signal | Zuordnung |
|---|---|
| Eaton XN-312-GW-CAN 05317113, Platz 1, DI1 | Taster, 30 ms Entprellung. Derzeit einziger belegter Eaton-Eingang |
| DI2 | Keine Lichtaktion |
| Eaton-Ausgänge | Kein Schreibzugriff |
| Waveshare 192.168.0.110, CH1–4 | Küche oben, Küche Ecke, Dunstabzug, rechts neben der Küchentüre |
| CH5–7 | Licht 5, 6 und 7 |
| CH8–16 | Von der Küchenautomatik ausgenommen |

Die sieben Einzelbefehle und die Gruppe verwenden Modbus RTU über TCP 4196. Die Rücklesung zeigt das Register des Moduls. Die Stellung eines mechanischen Kontakts und das Leuchten einer Lampe lassen sich damit nicht feststellen.

Das Raumlicht umfasst 43 Einträge einschließlich Gruppen für Vorraum, Georgszimmer, Wohnzimmer, Galerie oben und unten, Vorhaus, Bad und WC. Die Geräteziele und Befehle sind im Flow festgelegt. Die lokalen Empfänger müssen Nachrichten von PICENTER2 zulassen. Der Vorraum verwendet PIENTRY, Vorhaus, Bad und WC verwenden PIANTE. Die Anwendungen dieser Empfänger gehören jeweils zu ihrem eigenen Projekt. Bei UDP ohne Ausgangsrückmeldung zeigt der Pi „Gesendet · Ausgang ungeprüft“. Cloud-Funktionen und Kreise ohne direkten lokalen Empfänger sind ausgeblendet.

## Störungen

- `ACTIVE` bedeutet, dass die Eingänge freigegeben und die sieben Relais abgeglichen sind. `SYNC` liest das Ausgangsbild neu ein.
- Bei einem I/O-Test gibt Rust das Rack frei. Erst `IDLE` bestätigt, dass die laufende Waveshare-Transaktion beendet ist. Der Test erneuert seine Sperre. Zehn Sekunden nach der letzten Erneuerung werden Relais und Eingangspegel neu eingelesen. In der Zwischenzeit verwirft der Dienst Lichtbefehle und laufende Timer.
- Bei `0x1001 = 0x04` zeigt der Pi den DI1-Pegel und zählt entprellte Impulse der aktuellen Diagnose. Die Automatik bleibt gesperrt. Die Anzeige löst keine Lichtaktion aus. Bei wieder fehlerfreiem Rack wird zuerst synchronisiert. Die manuelle Bedienung am Pi nutzt den getrennten Waveshare-Zugriff. Eine Test- oder Diagnosesitzung kann den Zähler zurücksetzen.
- Bei der kleinen Station sind sechs Modultypen gespeichert, in Reihenfolge `8020, 8020, 8018, 8008, 8020, 8020`. DIP 9 betrifft den Konfigurationsvergleich beim Einschalten. Die zweite LED von oben ist ST für CANopen. Eine abweichende Bestückung bei aktiver Prüfung zeigt I/O durch rotes Dauerlicht. Siehe [Eaton, Konfiguration](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf#page=47), [LEDs](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf#page=54) und [Fehlerregister](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf#page=91). Spannungsversorgung und Klemmstellen durch eine Elektrofachkraft prüfen lassen.

## Prüfen und installieren

Dieser Zweig enthält den eigenständigen Pi-Stand. Die Rust-Quellen stammen aus [raspi-kitchen-center](../raspi-kitchen-center), die benötigten JavaScript-Bausteine liegen in [shared](shared). Der Flow ist [flows.json](flows.json). Der HOME-PC und seine Alexa-Anbindung werden durch dieses Paket nicht installiert.

Für den Bau sind Node.js, Node-RED als Befehl `node-red`, eine aktuelle Rust-Toolchain mit Edition 2024 und die Ziele `arm-unknown-linux-musleabihf` und `aarch64-unknown-linux-musl` erforderlich. Der Labortest setzt eine virtuelle USB-Station und einen lokalen Modbus-Testserver ein.

```sh
npm ci --prefix picenter
npm test --prefix picenter
picenter/pack.sh
```

Das Paket `picenter/dist/PICENTER-0.227.2.tar.gz` enthält die beiden Versionsdateien, ARM-Programme, Nodes und Dashboard. Auf dem Ziel werden Node.js ab 18 und die vorhandene Node-RED-Installation unter `/usr/lib/node_modules/node-red` verwendet. Vor der Installation den laufenden Flow mit der gesicherten Version vergleichen und einen aktiven I/O-Test beenden. Im leeren Zielordner das Archiv entpacken und dort ausführen.

```sh
./install.sh --check
sudo ./install.sh --picenter pi
systemctl is-active picenter-node-red.service nodered.service
curl -fsS http://127.0.0.1:1881/editor/flows
echo Status | /usr/local/bin/raspi-kitchen-center --bruecke
```

Das Skript prüft Adresse und LAN-Adapter, sichert die vorhandene Installation unter `/var/backups/picenter.*` und startet ausschließlich den Lichtdienst neu. Der Benutzerordner liegt unter `/var/lib/picenter`. Die Brücke verwendet `/run/raspi-kitchen-center/licht.sock`. Ein vorhandener eingeschränkter SSH-Zugang bleibt erhalten. Bei einem fehlgeschlagenen Start versucht das Skript die Rücksicherung. Für eine manuelle Rückkehr den Lichtdienst stoppen und die gesicherten Dateien sowie die vorherigen Dienstzustände aus `active` und `enabled` wiederherstellen. Der USB-Port darf nur einen Besitzer haben.
