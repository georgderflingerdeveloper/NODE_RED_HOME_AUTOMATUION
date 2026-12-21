# Eaton XN300 USB für Node-RED und Node.js

Der USB-Helfer läuft lokal auf dem Linux-Rechner mit dem USB-Anschluss. Laptop und Raspberry Pi verwenden dasselbe Paket. Das Paket öffnet keinen Netzwerkport. Eine Node-RED-Instanz mit dem IO Tester enthält den Treiber bereits. Pro USB-Buchse einen Besitzer verwenden.

## Raspberry Pi und zwei Stationen · 1.3.0

Dasselbe Paket pro Node-RED-Instanz einmal installieren. Der Raspberry Pi liest über seinen lokalen USB-Anschluss, ohne Home-PC und ohne Dashboard. Das Beispiel **Zwei-Racks** enthält zwei getrennte Tabs. Bei zwei Pis pro Gerät nur den passenden Tab verwenden. Die Freigaben sind anfangs ausgeschaltet.

1. Beim Rack-Knoten die Konfiguration öffnen und **USB suchen** wählen. Bei mehreren Gateways die passende Buchse auswählen und **Rack einlesen**. Die Erkennung liest nur. Gateway- und Modulnummern sowie USB-Buchse sind Teil des gespeicherten Profils. Nach Umstecken oder Gerätewechsel die Zuordnung erneut prüfen.
2. Für den ersten Test **Nur lesen** wählen und deployen. Für den Handbetrieb diese Auswahl entfernen und den geprüften Aufbau freigeben. Pro Gerät genau eine Rack-Konfiguration verwenden. Der Handbetrieb prüft die tatsächliche Modulfolge und alle Seriennummern. Nach einer Änderung im Gateway oder am USB-Anschluss das Profil erneut einlesen und prüfen.
3. Am violetten Knoten den Rückmeldeeingang und die Frist einstellen. Standard ist DO1 von Platz 3 auf DI1 an Platz 1, Frist 1000 ms, logisch nicht invertiert. Die Prüfung wartet nach jeder Sollwertänderung mindestens eine weitere Messung ab. Der Vergleich liefert pending, match oder mismatch mit Soll- und Istwert. Ein statischer Gleichstand bei ausgeschaltetem Relais bestätigt keine Verdrahtung.

Die Messung im Lesebetrieb pausiert zwischen den Zyklen mindestens 500 ms. Bei einem Fehler endet die Ausgabe und der Steuerknoten meldet die Störung. Nach einem Ausfall den Zustand vor Ort prüfen. Beim Start keine alten Ein-Befehle senden.

## Installation auf dem Pi

Linux mit Node.js ab 20, Node-RED, Python 3 unter `/usr/bin/python3` und dem Systempaket `python3-serial` verwenden. Der Dienstbenutzer braucht Lese- und Schreibzugriff auf den Eaton-CDC-ACM-Port mit USB-Kennung 188a:3100. Andere serielle Geräte bleiben unberührt. Für die Installation die TGZ-Datei ins Node-RED-Benutzerverzeichnis kopieren und dort ausführen.

```sh
npm install --offline --omit=dev --ignore-scripts --no-audit --no-fund ./node-red-contrib-xn300-usb-1.3.0.tgz
```

Die Node-RED-Instanz bei freiem Anschluss neu starten. In der Palette steht **Eaton XN300 USB** unter GEORGSHOME. Der Flow unter **Importieren → Beispiele → node-red-contrib-xn300-usb → Erkennen** enthält die Versionsabfrage und die Erkennung. Es gibt keinen automatischen Start und keine Schaltanweisung in diesem Beispiel.

## Headless-Knoten ab 1.1.0

Im Editor unter **Eaton XN300** für alle Kanäle desselben Geräts genau eine Rack-Konfiguration auswählen. Beispiel **Headless** importieren. Auf dem Home-PC liegt die vorbereitete Variante **Eaton XN300 Rack 1** in der lokalen Flow-Bibliothek. Die USB-Buchse steht im Profil. Für das erste Rack ist der Rechner `laptop`, das Profil `rack`. Auf anderen Rechnern steht `home` für den lokalen USB-Anschluss. Weitere Rechnerkennungen liest die Palette aus `xn300-usb/io-tester-hosts.json` im Benutzerverzeichnis, im Format des IO Testers.

Den bisherigen Handbetrieb am selben Anschluss beenden. Am beaufsichtigten Prüfstand den lastfreien Aufbau und den getrennten CAN-Bus prüfen. Erst dann in der Rack-Konfiguration die Freigabe setzen und deployen. Diese Freigabe bleibt gespeichert. Ohne sie bleibt das Rack inaktiv. Die Freigabe setzt voraus, dass die Prüfbedingungen auch beim nächsten Start vorliegen. Das Beispiel enthält keinen automatischen Schaltauftrag.

Node-RED startet standardmäßig den USB-Handbetrieb und liest als Dienst alle Kanäle ohne Browser. Die Anwendung wartet nach einem vollständigen Zyklus standardmäßig 200 ms. Das gilt auch ohne Bedienauftrag. Der IO Tester kann den Anschluss währenddessen nicht verwenden. Kein Ausgang wird aus gespeicherten Werten eingeschaltet. Ein manueller Stopp, Verbindungsfehler oder unsauberes Ende sperrt den Autostart. Nach Prüfung des Geräts kann der Steuerknoten mit `start` erneut starten. Beim regulären Beenden eines aktiven Racks fordert der Dienst Aus und Stopp an. Nur ein bestätigter Abschluss gibt den nächsten automatischen Start frei. Ein USB-Ausfall kann die Rücknahme verhindern. Der Verdrahtungstest bietet keine Garantie für die Kontaktstellung oder einen unbeaufsichtigten Anlagenbetrieb.

| Knoten | Zuordnung | Verhalten |
| --- | --- | --- |
| Rack steuern | Gemeinsames Rack | Text in msg.payload mit start, stop, status oder read für das ganze Rack. Gibt Status und Erläuterung aus. |
| Digital ein | 16DI-PD, Kanal 1–16 | Boolean, erste Messung und Änderungen oder alle Zyklen |
| Analog ein | 7AI-U2PT, Kanal 1–7 | Rohwert, bei Drahtbruch null mit msg.quality gleich wireBreak |
| Digital aus | 4DO-RNO, Kanal 1–4 oder 16DO-P05, Kanal 1–16 | Nur Boolean. Rückmeldung ist der bestätigte USB-Sollwert. |
| Analog-Sollwert | 8AO-U2, Kanal 1–8 | Nur lesen, vorzeichenbehafteter Rohwert und Moduldiagnose |

Das Beispiel **Digital-16** verwendet das 16DO-P05 an Platz 4. Die Rack-Konfiguration startet gesperrt. Das Ausgabemodul über Steckplatz und Kanal adressieren, etwa mit `{"slot":4,"channel":16,"payload":true}`. Rückmeldungen beziehen sich auf das gewählte Ausgangsmodul und den zugeordneten DI-Steckplatz. Bei einem Modulwechsel das Rack neu einlesen. Unbekannte Typen sperren den Handbetrieb.

Der USB-Lesewert des 16DO-P05 enthält zuerst das Ausgangswort und danach den Versorgungsstatus. Bit 0 bestätigt DO1 bis DO8, Bit 1 DO9 bis DO16. Fehlt die Bestätigung, ist Ein für diese Gruppe gesperrt. Der Treiber prüft vor jeder Änderung alle Ausgangswörter. Beim Beenden setzt er alle im Test beschriebenen Module zurück. Die 8AO-U2 werden nie beschrieben. Grundlage sind [Eaton MN050003-DE, Abschnitt 7.10.3](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf) und die virtuelle COM1-Prüfung mit XN300-Assist 2.20. Der Test am virtuellen Port bestätigt die Befehlsform und keine elektrische Funktion.

Bei aktivierter dynamischer Zuweisung schaltet `{"slot":3,"channel":2,"payload":true}` DO2. Für DI und AI ändert eine Nachricht mit numerischem `msg.slot` und `msg.channel` die laufende Auswahl. Ohne Adressen wird die Vorauswahl verwendet. Die Ausgaben enthalten Steckplatz, Kanal, Zeit, Zähler und Qualität. Bei Störungen endet die Ausgabe von Messwerten, der Steuerknoten meldet den Zustand. Für eine laufende Frischeprüfung alle Zyklen senden und `msg.at` kontrollieren.

Die Node.js-Funktion `createRack(options)` nutzt den bisherigen Treiber. Sie verwendet `start({benchConfirmation})`, `setOutput(slot,channel,value)`, `current()`, `stop()` und `close()`. Die frühere Schnittstelle `createDriver` sowie der IO Tester bleiben verfügbar.

## Bisheriger USB-Knoten

1. Einen USB-Knoten mit einem Inject-Knoten verbinden und `{"action":"info"}` als JSON-Objekt in `msg.payload` senden. Die Antwort enthält `driverVersion`, `apiVersion` und `buildId`. Der USB-Anschluss bleibt geschlossen.
2. `{"action":"detect"}` erkennt ein einzelnes Gateway automatisch. Bei mehreren Geräten im Knoten die physische Buchse angeben, beispielsweise `1-3`. Auf der ersten Ausgabe stehen der tatsächlich erkannte Aufbau, die im Gateway gespeicherte Liste, abweichende Plätze und das Prozessabbild. Ein Steckplatz hat eine eigene Nummer ab 1. Unbekannte Typen bleiben als Rohdaten sichtbar.
3. Am vollständigen Prüfstand die Seriennummern und Plätze vor Ort prüfen. Den Inhalt von `msg.payload.profile` als JSON-Datei unter `xn300-usb/rack.json` im Node-RED-Benutzerverzeichnis ablegen. Das Feld **Profil** auf `rack` setzen, deployen und nochmals erkennen. Bei einem Rechnerwechsel die Buchse dort neu prüfen. Das Profil enthält weder Ein-Zustände noch ein Sitzungsticket.
4. Über denselben Knoten mit dem aktuellen `revision` aus der Erkennung einmal **Start** anfordern. Das Profil muss passen. Der Start gilt nur für den vor Ort beaufsichtigten, lastfreien Prüfstand mit getrenntem CAN und exklusiver USB-Verbindung. Ein Start erfordert ausgeschaltete Ausgänge und einen inaktiven Testmodus. Der XN-312-GW-CAN mit Firmware 1.5.305 braucht eine übereinstimmende Projektliste, eine bekannte Modulfolge und ein geprüftes Profil.
5. Auf eine aktive Rückmeldung warten. Danach einzelne Ausgänge direkt setzen. Die Anwendung liest selbstständig weiter, auch ohne weitere Schaltbefehle. **Stop** fordert alle Sollwerte Aus an und beendet den Testmodus. Ein abweichender Aufbau in der Gateway-Projektliste bleibt separat sichtbar.

| Aktion | JSON für msg.payload |
| --- | --- |
| Start | `{"action":"start","revision":"…","benchConfirmation":"supervised-unloaded-isolated-reviewed"}` |
| Aktuelles Abbild | `{"action":"read"}` |
| DO1 Ein | `{"action":"set","slot":3,"channel":1,"value":true}` |
| DO1 Aus | `{"action":"set","slot":3,"channel":1,"value":false}` |
| Alle aus und beenden | `{"action":"stop"}` |

Schaltbefehle auf einem vertrauenswürdigen lokalen Flow mit festem Ziel auslösen. Keine ungeprüften MQTT- oder HTTP-Daten an den Knoten weiterreichen. Nachrichten mit `retain` oder `dup` lösen keine Schaltung aus. Die optionale `revision` in einem Set-Auftrag schützt vor Änderungen durch andere Bediener. Nur ein expliziter Sollwert wird akzeptiert. Eine veraltete Revision bewirkt keine Änderung. Ein neuer Start erfolgt ausschließlich durch einen neuen Auftrag.

## Daten und Fehler

Ausgang 1 liefert die gesamte Antwort in `msg.payload`. Die Meldungen bedeuten `info`, `detected`, `active`, `stopped`, `offline`, `notice` oder `checkMode`. Ausgang 2 ist für USB- und I/O-Fehler mit `state: "fault"` vorgesehen. Bei `checkMode` war das Ausgangsbyte vor dem Stopp null, die Rückmeldung zum Testmodus fehlt. Die Stellung am Gerät prüfen. Beim nächsten Start erneut erkennen.

Jeder komplette Zyklus trägt einen Empfangszeitpunkt `at` in Millisekunden, eine fortlaufende `sequence`, die Kennung `configurationId` sowie eine `revision` für Schaltaufträge. Die Steckplätze werden nacheinander gelesen. Die Daten sind ein gemeinsames Abbild ohne Garantie für zeitgleiche physische Abtastung. Digitaleingänge sind Zustände zum Lesezeitpunkt. Kürzere Impulse zwischen Zyklen können verloren gehen.

- `io.inputs` führt pro DI-Modul die Steckplatznummer und ein Array von booleschen Werten. Beim 16DI-PD ist Index 0 der Eingang DI1.
- `io.outputs` führt die rückgelesenen USB-Sollwerte. Das Modul liefert keine mechanische Kontaktrückmeldung.
- `io.analog` enthält Diagnosewort, Drahtbruchmaske und je Kanal `raw`, `value` und `quality`. Ohne Umrechnung gilt der vorzeichenbehaftete Rohwert. Bei Drahtbruch wird `value` zu `null`, `quality` zu `wireBreak`. Der Rohwert bleibt erhalten.
- `io.unknown` enthält ungedeutete Module bei der Erkennung. Eine Konfigurationsabweichung löst keine Störmeldung aus.

Die Lesezeit des Treibers kommt zur eingestellten Pause von standardmäßig 200 ms hinzu. Eine unvollständige Messung ersetzt kein gültiges Abbild. Es gibt kein Zeitlimit seit dem letzten Tastendruck. Bei fünf Sekunden ohne Verbindung zur Anwendung fordert der lokale Helfer die Rücknahme an. Ein USB- oder Stromausfall kann das verhindern. Kein automatischer Wiederanlauf. Nach einer Störung Stellung und Modus vor Ort prüfen. Der USB-Verdrahtungstest ist für den beaufsichtigten Prüfstand erprobt. Die Eignung für unbeaufsichtigten Hausbetrieb ist offen.

## JavaScript

```js
const {createDriver,release} = require("node-red-contrib-xn300-usb");
const driver = createDriver({onSample:sample=>console.log(sample.sequence)});
async function inspect() {
    try {
        const station = await driver.detect();
        if (station.ok) console.log(release,station.modules,station.io);
        else console.log(station.text);
    } finally {
        await driver.close();
    }
}
inspect().catch(console.error);
```

Für den beaufsichtigten Betrieb das geprüfte Objekt als Option `profile` übergeben. `driver.execute(command)` nimmt dieselben Objekte wie der Node-RED-Knoten entgegen. Weitere Methoden sind `start(settings)`, `read()`, `setOutput(slot,channel,value,revision)`, `stop()` und `close()`. Ergebnisse immer mit `await` abwarten und `ok` sowie `state` prüfen. `onFault` informiert über einen Abbruch zwischen Aufträgen.

## Gleicher Stand auf mehreren Rechnern

Im Quellprojekt mit `npm run xn300:pack -- /pfad/zur/ausgabe` ein Paket erzeugen. Das Paket enthält den gemeinsamen Code, beide Python-Helfer, den Node-RED-Knoten, Beispiel und Anleitung. Auf allen Zielrechnern dieselbe TGZ verwenden. Für den Vergleich auf jedem Rechner `info` abfragen. Die Versionsnummer gilt für den Treiber unabhängig von der Hausanwendung. Die Build-ID prüft die tatsächlichen Dateien. Die Paketinstallation prüft beim Laden Versionsnummer und Build-ID. Bei einem API-Auftrag können `apiVersion` und `buildId` mitgegeben werden, um eine abweichende Gegenstelle zurückzuweisen. Das Paket verteilt keine Laufzeitprofile oder Ausgangszustände zwischen Rechnern.
