# Küchenlicht mit Raspberry Pi und Eaton XN300

## Handbetrieb 0.7.2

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

`./pruefen.sh` prüft Rust, virtuelle USB-Telegramme, Zeitfolge, Abschaltung, ARM1176 und die lokale Schnittstelle. Dafür sind Rust, Clippy, rustfmt, das Ziel arm-unknown-linux-musleabihf und qemu-arm erforderlich. `npm test --prefix node-red/laptop` prüft die Tasterbefehle. Node-RED verwendet zusätzlich die regulären Flow-Prüfungen des Hausprojekts.
