# Eaton XN300 USB für Node-RED und Node.js

Der Treiber läuft lokal auf dem Linux-Rechner mit dem USB-Anschluss. Laptop und Raspberry Pi verwenden dasselbe Paket. Das Paket öffnet keinen Netzwerkport. Eine Node-RED-Instanz mit dem IO Tester enthält den Treiber bereits. Pro USB-Buchse einen Besitzer verwenden.

## Installation auf dem Pi

Linux mit Node.js ab 20, Node-RED, Python 3 unter `/usr/bin/python3` und dem Systempaket `python3-serial` verwenden. Der Dienstbenutzer braucht Lese- und Schreibzugriff auf den Eaton-CDC-ACM-Port mit USB-Kennung 188a:3100. Andere serielle Geräte bleiben unberührt. Für die Installation die TGZ-Datei ins Node-RED-Benutzerverzeichnis kopieren und dort ausführen.

```sh
npm install --offline --omit=dev --ignore-scripts --no-audit --no-fund ./node-red-contrib-xn300-usb-1.0.0.tgz
```

Die Node-RED-Instanz bei freiem Anschluss neu starten. In der Palette steht **Eaton XN300 USB** unter GEORGSHOME. Der Flow unter **Importieren → Beispiele → node-red-contrib-xn300-usb → Erkennen** enthält die Versionsabfrage und die Erkennung. Es gibt keinen automatischen Start und keine Schaltanweisung in diesem Beispiel.

## Bedienung

1. Einen USB-Knoten mit einem Inject-Knoten verbinden und `{"action":"info"}` als JSON-Objekt in `msg.payload` senden. Die Antwort enthält `driverVersion`, `apiVersion` und `buildId`. Der USB-Anschluss bleibt geschlossen.
2. `{"action":"detect"}` erkennt ein einzelnes Gateway automatisch. Bei mehreren Geräten im Knoten die physische Buchse angeben, beispielsweise `1-3`. Auf der ersten Ausgabe stehen der tatsächlich erkannte Aufbau, die im Gateway gespeicherte Liste, abweichende Plätze und das Prozessabbild. Ein Steckplatz hat eine eigene Nummer ab 1. Unbekannte Typen bleiben als Rohdaten sichtbar.
3. Am vollständigen Prüfstand die Seriennummern und Plätze vor Ort prüfen. Den Inhalt von `msg.payload.profile` als JSON-Datei unter `xn300-usb/rack.json` im Node-RED-Benutzerverzeichnis ablegen. Das Feld **Profil** auf `rack` setzen, deployen und nochmals erkennen. Bei einem Rechnerwechsel die Buchse dort neu prüfen. Das Profil enthält weder Ein-Zustände noch ein Sitzungsticket.
4. Über denselben Knoten mit dem aktuellen `revision` aus der Erkennung einmal **Start** anfordern. Das Profil muss passen. Der Start gilt nur für den vor Ort beaufsichtigten, lastfreien Prüfstand mit getrenntem CAN und exklusiver USB-Verbindung. Ein Start erfordert ausgeschaltete Ausgänge und einen inaktiven Testmodus. Der bekannte XN-312-GW-CAN mit Firmware 1.5.305 und 4DO-RNO an Platz 3 unterstützt die geprüften Schaltbefehle. Andere Aufbauten werden nur gelesen.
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
