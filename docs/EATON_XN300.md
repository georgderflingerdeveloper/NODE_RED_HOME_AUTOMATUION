# Eaton XN300 im IO Tester

Der [IO Tester über Tailscale](http://100.104.246.30:1880/ui/#!/33) läuft auf dem Home-PC. Die Hausautomation erhält keine Werte oder Befehle aus dieser Seite. Eine Gruppe gehört genau einem USB-Rechner und einer Buchse. Der Name und die Zuordnung bleiben bei einem Neustart erhalten.

## USB-Treiber für Anwendungen

Ab 0.188.0 verwendet der IO Tester denselben Treiberkern wie der eigenständige Knoten **Eaton XN300 USB**. [Pi-Installation, Beispiel und API](XN300_USB_DRIVER.md). Der Anwendungs-Knoten liest während des Handbetriebs selbstständig und braucht keine regelmäßig gesendeten Schaltbefehle. Der IO Tester und die Anwendung dürfen eine Buchse nur nacheinander belegen.

## Erkennen und archivieren

1. Gruppe auswählen. Das Feld **USB-Rechner** wechselt zwischen Home-PC, Georgslaptop und zusätzlich konfigurierten Rechnern. Nach dem Wechsel sucht der Tester zuerst passiv nach freien Eaton-Buchsen. Die neue Zuordnung mit **Speichern** übernehmen. Weitere Gruppen über **+ Gruppe** hinzufügen.
2. **Erkennen** liest die Istbestückung, das im Gateway hinterlegte Projekt, die Parameter und die I/O-Daten. Der Tester zeigt abweichende Plätze einzeln. Dieselbe USB-Buchse kann später eine andere Station enthalten. Vor einer Bedienung die Seriennummern vergleichen.
3. **Status lesen** oder **Alle 5 Sekunden aktualisieren** für weitere Momentaufnahmen verwenden. Nur die aktive Ansicht fragt regelmäßig ab. Ein erster Seitenaufruf greift nicht auf USB zu. Die Eingänge sind Rohwerte. Bei Drahtbruch ist der Analogwert ungültig. Ein Relais-Sollwert belegt keine Kontaktbewegung.
4. **Lesen & sichern** führt einen neuen Lesevorgang aus. Nach **Erkennen** im Feld **Name der Konfiguration** einen Namen eingeben und **Aktuelle Konfiguration speichern** antippen. Der Tester speichert genau die angezeigte Lesung ohne neuen USB-Zugriff. Unter **Archiv** lässt sich auch eine Schnellsicherung nachträglich benennen. Die zehn letzten Schnellsicherungen je Gruppe und alle benannten Stände bleiben nach einem Neustart verfügbar. **JSON herunterladen** exportiert den gewählten Stand. Das Archiv enthält die Identität des Gateways, den Istaufbau, die Projektliste, Rohblöcke und die gelesenen Geräteeinstellungen. Es ist kein vollständiges XN300-Assist-Projekt und schreibt nichts ins Gateway.
5. Die passive Suche, der einmalige Typentest und der virtuelle Selbsttest stehen getrennt zur Verfügung. Einmalige Testwerte bleiben im jeweiligen Browser. Bei den digitalen Kanälen schaltet ein Tipp einen einzelnen simulierten Wert für 30 Sekunden um. Dieser Testwert hat keinen Einfluss auf einen physischen Ausgang. **Force aufheben** löscht ihn vorher.

## Am Handy bestätigen

Mit verbundenem Tailscale den [IO Tester](http://100.104.246.30:1880/ui/#!/33) auf dem freigegebenen Handy öffnen. Den Test am selben Gerät und im selben Tab beginnen und abschließen. Während der Laptop den USB-Port für Messungen nutzt, nur das **Archiv** öffnen. **Gateway-Übernahme prüfen** und **Erkennen** würden bereits auf USB zugreifen.

- Beim einmaligen Verbindungstest nach **USB suchen** die angezeigte Zuordnung prüfen. Das Bestätigungsfeld antippen und **Einmal senden** wählen oder **Abbrechen**.
- Nach **Erkennen** zeigt der Tester am passenden Prüfstand die vier Ausgänge an. Rechner, Buchse, Seriennummer und Aufbau prüfen. **Handbetrieb starten** bestätigt die Voraussetzungen einmal für diese Sitzung. Pro Ausgang gibt es einen Schalter. Ein Tipp fordert den jeweils anderen Zustand an. Grün bedeutet „USB-Sollwert Ein“. **Alle aus und beenden** ist auch während einer Rücklesung antippbar.
- Das Dashboard zeigt die Antwort direkt auf der Seite, auch bei abgeschalteten Warn-Pop-ups. Auf Rückmeldungen zu einzelnen Kanälen, Sperren und zum Ende des Testmodus achten. Bei fehlender Bestätigung den Zustand vor Ort prüfen und keinen weiteren Versuch starten.
- Auch das Setzen und Aufheben einer Simulation, das Benennen einer Konfiguration und die Bestätigung unter **Gruppe bearbeiten → Gruppe entfernen** funktionieren direkt auf der Seite. **Gruppe behalten** verwirft die Bearbeitung.

## Zugriff für den Handbetrieb

Am Laptop den [lokalen Dashboard-Namen](http://georgshomepc-M7.local:1880/ui/#!/33) oder die [Adresse im Hausnetz](http://192.168.0.149:1880/ui/#!/33) verwenden. Auf dem iPhone den [Tailscale-Link](http://100.104.246.30:1880/ui/#!/33) öffnen. Der Handbetrieb prüft die Quelladresse und den Namen des Dashboards. Die Adresse des Bediengeräts muss in `peers` stehen. Als Dashboard-Ziel sind die direkt angesprochene Serveradresse, der eigene Rechnername, dessen `.local`-Name und die unter `dashboardHosts` konfigurierten Namen zulässig. Lokal ist auch `localhost` möglich. Der im Browser geöffnete Name und Port müssen dem Ziel der Anfrage entsprechen.

Mit `action: "access"` kann die jeweilige Route den Zugang prüfen. Sie liefert `state: "authorized"` oder `state: "denied"` mit Begründung. Die Prüfung greift weder auf die Station noch auf ein Schalt-Ticket zu. Die übrigen Prüfungen des Handbetriebs folgen erst nach **Erkennen** und dem Start.

## Sollaufbau im Gateway

Die Sicherung in Node-RED enthält beide Listen. Im Stand vom 19.12.2026 waren sechs Module gesteckt und 13 im Gateway hinterlegt. Bei aktiviertem Config Check und ungleichem Aufbau kann das Gateway den Betriebszustand OPERATIONAL nicht erreichen. Ein fehlender Relaisklick allein beweist diese Ursache nicht.

Eaton beschreibt die Übernahme beim Start des XN-312-GW-CAN mit DIP 9 auf OFF. Dabei überschreibt das Gateway den bisherigen Sollaufbau. Vorher ist der vollständige Aufbau am Prüfstand zu prüfen. Ein fehlendes Modul könnte als Teil einer verkürzten Konfiguration gespeichert werden. Schalter, Versorgung und Rack bleiben bis zur Abstimmung vor Ort unverändert. Die Onlinehilfe von XN300-Assist 2.20 beschreibt „Istkonfiguration auslesen“ als Import in das PC-Projekt. Ein Mini-USB-Schreibbefehl zum Einlernen des Sollaufbaus ist für diese Station nicht belegt. Firmware-Update und Parameteränderungen sind dafür ungeeignet.

Bei einem neuen, abweichenden Stand nach **Erkennen** optional einen Namen eintragen und **Istaufbau bestätigen & sichern** wählen. Das sichert den angezeigten Ist- und Sollaufbau gemeinsam in Node-RED. Ohne Eingabe entstehen Name und Datum aus der Gerätekennung und dem Lesezeitpunkt. Die Schaltfreigabe in der Ansicht endet. Die Seite zeigt sofort den Vergleichsknopf. Bis zum Einlernen am Gerät bleibt die Abweichung bestehen.

Nach einer Übernahme am Gerät in **Archiv** den benannten Stand öffnen und **Gateway-Übernahme prüfen** wählen. Das belegt den zugeordneten USB-Port für eine Leseabfrage. Erst nach Freigabe des Anschlusses durch den Laptop benutzen. Die Prüfung kontrolliert Gateway-Seriennummer, Modultypen, Reihenfolge und Modulseriennummern gegen die gewählte Sicherung. Zusätzlich müssen alle aktuell im Gateway hinterlegten Typen an den erwarteten Plätzen stehen. Die Meldung „Sollaufbau bestätigt“ bezieht sich nur auf diesen Vergleich. Die Sicherung behält ihren historischen Inhalt. Die Prüfung erteilt keine Schaltfreigabe. Bei veränderter Quelle, unklarer Rückmeldung oder falscher Station gibt es keine Bestätigung.

Quellen sind das [Eaton-Handbuch, Config Check](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf#page=27), [Inbetriebnahme des Systembusses](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf#page=47) sowie die Abschnitte „Kommunikationsansicht“ und „Menüansicht“ der Hilfe von XN300-Assist 2.20.

## Beaufsichtigter USB-Handbetrieb

Die USB-Zuständigkeit vorher mit dem Laptop klären. Am 19.12.2026 wurden alle vier Sollwerte einzeln über das echte Gateway zurückgelesen. Anschließend brach die Verbindung ab. Die Kontaktstellung und das Ausschalten sind unbestätigt. Die geänderten Zeitabstände sind bisher im Labor geprüft. Eine gespeicherte Abweichung bleibt erkennbar. Keine Hauslast anschließen.

1. Auf dem eingerichteten Prüfstand startet **Handbetrieb starten** die Erkennung und anschließend die Bedienung mit einem Tipp. Alternativ zuerst **Erkennen** wählen und die Listen vergleichen. Die Starttaste verwendet eine höchstens 60 Sekunden alte Erkennung. Bei Software-Force zuerst **Force aufheben** und erneut erkennen.
2. Bei geprüftem, lastfreiem Aufbau mit getrenntem CAN, exklusivem USB-Zugriff und Aufsicht vor Ort **Handbetrieb starten** antippen. Die Prüfungen der Station, Quelle und Ausgangsstellung laufen automatisch.
3. **DO1** bis **DO4** auf Platz 3 durch Antippen einzeln umschalten. Der Steuerwert umfasst alle vier Bits. Vor einer Änderung müssen alle dem erwarteten Stand entsprechen. Erst nach der Rücklesung zeigt das Dashboard den neuen USB-Sollwert. Die digitalen Eingänge und Analogrohwerte werden in der aktiven Ansicht ebenfalls gelesen. Die Kanaltasten **Simulieren** außerhalb des Handbetriebs setzen ausschließlich Testwerte.
4. **Alle aus und beenden** fordert die Rücknahme am USB-Rechner an. Bei einer laufenden Anfrage merkt sich das Dashboard den Stopp bis zur nächsten gültigen Antwort. Es gibt keine feste Laufzeit. Den IO Tester während des gesamten Tests geöffnet und sichtbar lassen. Bei Wechsel der Seite oder beim Schließen endet die Bedienung. Nach fünf Sekunden ohne weiteren Auftrag fordert der Helfer am USB-Rechner ebenfalls die Rücknahme an. Bei Verlust von Kabel, Versorgung oder Prozess ist diese nicht garantiert. Bei unklarer Rückmeldung keine Wiederholung, sondern vor Ort prüfen.

Beim schnellen Schalten ist jeweils nur eine USB-Anfrage aktiv. Währenddessen nimmt der IO Tester weitere Eingaben an und behält pro Kanal den letzten Sollwert. Innerhalb von 80 ms erkennt er am gleichen Kanal einen doppelten Tipp. Vorgemerkte Eingaben verfallen nach einer Sekunde. **Alle aus und beenden** verwirft vorgemerkte Schaltaufträge. Die grüne Anzeige folgt ausschließlich der Rücklesung.

Bei einem bestätigten Aus vor dem Stopp kann die Modusrückmeldung ausbleiben, wenn sich das Gateway neu anmeldet. Die Anzeige trennt die beendete Bedienung und den offenen Testmodus. Der nächste bewusste Start prüft den Aufbau, die Nullstellung und den inaktiven Modus erneut. Es gibt keine automatische Wiederaufnahme.

Bei einem fehlenden Klick im Journal des Benutzerdiensts node-red.service nach „XN300“ suchen. Das Protokoll trennt Simulation, Handbetrieb, angeforderte Änderung, USB-Bestätigung und Fehler. Es enthält keine Bestätigung einer mechanischen Bewegung. Eine rote I/O-LED und Abweichungen zwischen gespeichertem und vorhandenem Aufbau vor weiteren Versuchen klären.

## Überwachung am USB-Rechner

Der Handbetrieb gehört zur eingetragenen Station mit Firmware 1.5.305 und dem 4DO-RNO auf Platz 3. Der Tester erzeugt die Schalter aus den erkannten Ausgangskanälen. Die vier digitalen Eingangsmodule liefern je 16 Signale. Die Anzeigen im Handbetrieb spiegeln die USB-Daten wider. Eingänge können nur in der getrennten Software-Simulation umgeschaltet werden.

Vor dem Start müssen Seriennummern, Modulfolge, Firmware und die Ausgangsstellung stimmen. Bereits eingeschaltete Ausgänge oder ein fremder Verdrahtungstest sperren den Start. Für die Startfreigabe bleiben 60 Sekunden. Nach dem Start hält ein Ausgang seinen angeforderten Zustand bis zum Ausschalten oder dem Ende der überwachten Sitzung.

Ab 0.187.1 prüft der Helfer direkt am USB-Rechner das gemeinsame Ausgangsbyte nach jeweils 250 ms Ruhe. Etwa einmal je Sekunde sowie vor jeder Änderung prüft er zusätzlich den Testmodus und das Fehlerregister. Im Handbetrieb liegen mindestens 2 ms zwischen einer Antwort und der nächsten Anfrage. Der serielle Port wartet bis zu 400 ms pro Leseaufruf. Das sind Einstellungen des Testers. Die Zeitgrenzen der Gateway-Firmware sind ungeklärt.

Bei einer unterbrochenen HTTP-Rücklesung darf der sichtbare IO Tester einmal dieselbe Antwort abholen. Node-RED ordnet sie der Sitzung, dem Bediengerät und der laufenden Nummer zu. Eine bereits verarbeitete Lesung bleibt dafür höchstens zwei Sekunden verfügbar. Nach Ablauf kann nur die unmittelbar letzte Rücklesung einmal mit einer neuen Messung aufgefrischt werden. Ältere Lesefolgen werden verworfen. Die erneute Abholung, die lokalen Abfragen und SSH-Lebenszeichen verlängern die Bedienfrist nicht. Schaltaufträge, Start und Stopp werden über HTTP nie automatisch wiederholt.

Bei einer Abweichung oder fünf Sekunden ohne Bedienverbindung fordert der Helfer die Rücknahme und das Ende des Verdrahtungstests an. Das Journal erfasst auch Fehler zwischen zwei Anfragen unter „XN300 Handbetrieb Abbruch“. Die letzte gültige Lesung, die erste fehlgeschlagene Prüfung und das Ergebnis der Rücknahme getrennt beachten. Bei einer USB-Neuanmeldung bleibt die Sitzung beendet. Vor einem neuen Start am Prüfstand Stellung und Testmodus prüfen und die Station erneut erkennen. Kein automatisches Wiedereinschalten. Ein USB-Ausfall kann die Rücknahme verhindern. Der Helfer kann keinen mechanischen Kontakt überwachen. Den Prüfstand lastfrei halten, CAN trennen und den Test vor Ort beaufsichtigen.

## JavaScript-Schnittstelle für weitere Anwendungen

`nodes/xn300-io.cjs` enthält `createIoSession(exchange)`. Der Handbetrieb in Node-RED verwendet diesen Adapter. Der Aufrufer stellt den autorisierten Transport für genau eine Sitzung. Nur `xn300-manual.cjs` verwaltet dafür die einmalige Freigabe, die Sequenznummer und die exklusive Verbindung zum ausgewählten USB-Rechner. Zugangsdaten und Freigaben gehören in keinen weiteren Flow.

| Aufruf im freigegebenen Handbetrieb | Ergebnis |
|---|---|
| `session.start(settings)` | Einmalig durch den Besitzer der Verbindung. Alle Ausgänge müssen Aus sein. |
| `await session.read()` | Neue Messung im laufenden Test |
| `await session.setOutput(2, true)` | DO2 auf Ein setzen. Erneutes Ein bleibt Ein. |
| `await session.setOutput(2, false)` | DO2 auf Aus setzen. Alle anderen Bits müssen unverändert bleiben. |
| `await session.stop()` | Rücknahme anfordern. Erst der Zustand `stopped` bestätigt das Ende. |

Nur bei `state === "active"` steht die geprüfte Messung unter `reply.io` mit `version === 1`. Die Kanalnummern beginnen bei 1, Array-Indizes bei 0. Die Kanäle von `outputs.values` sind vier boolesche Sollwerte auf Platz 3. `inputs` enthält die Plätze 1, 2, 5 und 6 mit je 16 booleschen Werten. Auf Platz 4 enthält `analog.channels` sieben Messwerte mit `raw` und `wireBreak`. Bei Drahtbruch keinen Messwert weiterverwenden. `remainingSeconds` ist ohne feste Laufzeit `null`. `watchdogSeconds` ist die maximale Wartezeit auf die nächste Nachricht. Eine künftige Bedienanwendung ruft während der aktiven Sitzung regelmäßig `read()` auf und beendet sie ausdrücklich mit `stop()`.

Aufträge nacheinander abwarten. Bei einem alten, gültigen USB-Wert liest der Helfer nach einer Änderung höchstens dreimal im Abstand von 25 ms nach. Er wiederholt keinen Schaltauftrag. Bei widersprüchlicher oder fehlender Rückmeldung die Sitzung verwerfen und den Zustand am Prüfstand klären. Der Adapter stellt keine selbstständige Dauersteuerung bereit. `test/xn300-io.test.mjs` zeigt den Gebrauch mit einer virtuellen Gegenstelle und allen 16 Ausgangskombinationen.

## Konfiguration und Raspberry Pi

Dateien liegen relativ zum Node-RED-Benutzerverzeichnis, auf diesem Rechner in `~/.node-red-instances/1880/`.

| Datei | Inhalt |
|---|---|
| `io-tester-groups.json` | Namen, Rechnerkennung, USB-Buchse, Versionszähler |
| `io-tester-config/<id>.json` | Benannte Stände und bis zu zehn Schnellsicherungen, neueste zuerst |
| `io-tester-hosts.json` | Weitere Linux-Rechner, optional |
| `io-tester-bench.json` | Optionaler Prüfstand mit groupId, host, location, serial, modules als Liste der Seriennummern und peers als Liste erlaubter Quell-IP-Adressen. Optional zusätzliche eigene Dashboard-Namen unter dashboardHosts ohne Port. Ohne Datei kein Handbetrieb. |

Beispiel für einen zusätzlichen Rechner in `io-tester-hosts.json`

```json
[
  {"id":"pi-pruefstand","name":"Raspberry Prüfstand","target":"io@pi-pruefstand","key":"/home/node-red/.ssh/id_io"}
]
```

Der Eintrag ist ein Beispiel. Hostschlüssel vorab prüfen und im Konto des Node-RED-Diensts hinterlegen. SSH-Schlüssel, Python 3 mit pyserial, ein les- und schreibbarer CDC-ACM-Port und eine passende Geräteberechtigung für USB 188a:3100 sind erforderlich. Keine allgemeine Freigabe aller seriellen Geräte. Nach Änderung der Rechnerliste Node-RED neu starten, Rechner wählen und USB-Buchse zuordnen. Der Prüfstand wird beim Wechsel zu einem anderen Rechner bewusst nicht übertragen. Für einen späteren Dauerbetrieb sind Tests zum Wiederanlauf, zum Verhalten bei USB-Verlust, zur Kontakt- und Eingangsprüfung unter Aufsicht und zur Eignung des Betriebswegs erforderlich.

## Wartung

- `xn300-transport.cjs` führt denselben kleinen Linux-Helfer lokal oder über SSH per Standardeingabe aus. Rechnerziele und Schlüsselpfade kommen nie aus dem Browser.
- `xn300-protocol.cjs` erzeugt die Leseanfragen. `xn300-station.cjs` prüft Rahmen, CRC und Bestückung einschließlich der unabhängigen Modulkennung 0x1027. Unbekannte Typen behalten eigene Rohdaten. Neue Kanalmodelle in `readChannels` mit aufgezeichneten Beispielen ergänzen.
- `xn300-config.cjs` verwaltet die Sicherungen. `xn300-force.cjs` hält nur vorübergehende Software-Testwerte. `xn300-relay.cjs` enthält die getrennte Freigabe und den festen Prüfablauf.
- `xn300-manual.cjs` verwaltet die exklusive Sitzung und die Reihenfolge der Befehle. `xn300_manual.py` überwacht die Verbindung direkt am USB-Rechner.
- `xn300_usb.py` hält den Port exklusiv, kontrolliert die physische Zuordnung und erledigt die zeitkritische Rücknahme am Gerät. Das Dashboard bekommt keine freie Schreibschnittstelle. Der physische Testpfad akzeptiert nur gleichartige direkte HTTP-Anfragen vom eigenen Ursprung und den eingetragenen Quelladressen. IP-Filter ersetzen keine Zugriffskontrolle für Node-RED. Keinen öffentlichen Port freigeben.
- `node --test test/io-tester.test.mjs test/xn300*.test.mjs` führt die Tests mit anonymisierten Daten und einer virtuellen Gegenstelle aus. Die vier Befehlsfolgen wurden am virtuellen COM-Port unter XN300-Assist 2.20 aufgezeichnet. Die Kontaktprüfung und der neue Handbetrieb am echten Gerät stehen noch aus.

Quellen sind das [Eaton-Handbuch MN050003-DE](https://es-assets.eaton.com/DOCUMENTATION/AWB_MANUALS/MN050003_DE.pdf) in den Abschnitten 3.5, 6.2.6 und 7.15.11, die Hilfe von XN300-Assist 2.20 unter „Parameter ONLINE ändern“ und der Laborvergleich vom 19.12.2026.
