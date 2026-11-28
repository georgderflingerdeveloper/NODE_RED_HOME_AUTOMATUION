# PIWEST · Bewegungsmelder am Phidget

**Prüfstand 22.11.2026.** Die installierte West-Software ordnet den Bewegungsmelder dem digitalen **Eingang 5** zu. Ihr Startprotokoll bestätigt ein angeschlossenes **PhidgetInterfaceKit mit Seriennummer 348403**. Der Home-PC hat echte Zustandswechsel dieses Eingangs empfangen. Ob der physische Melder heute genau diese Leitung auslöst, ist noch offen. Dafür fehlt ein zeitlich zugeordneter Bewegungstest vor Ort.

## Was die Prüfung belegt

| Frage | Befund |
|---|---|
| Welche Hardware hat die Anwendung erkannt? | Das gesicherte Startprotokoll vom 26.10. meldet erfolgreiches Attach und Seriennummer 348403. Die USB-Abfrage vom 22.11. identifizierte ein PhidgetInterfaceKit 0/16/16. |
| Woher stammt die Kanalzuordnung? | In der gesicherten, mit der laufenden Programmdatei abgeglichenen `light.exe` hat `LivWestDigInputs.indDigitalInputPresenceDetector` den Wert 5. Die Seriennummer stammt aus dem Attach-Protokoll. |
| Was sendet PIWEST? | Der Handler `BuildingSection_InputChange` ruft `SendInputState` auf. Die Nachricht enthält Transaktionszähler, Eingangsindex und booleschen Pegel. Das Ziel ist `192.168.0.255:5020/UDP`. Am Home-PC kamen von `.105` unter anderem `69778_5_True`, `69779_5_False` und `69780_5_True` an. Der letzte Wechsel war um 11:13:07 Uhr Wiener Zeit. |
| Was ist aktuell verifiziert? | Von 13:33:41 bis 13:53:41 Uhr kamen von PIWEST vier NetBIOS-Anfragen und zwei Samba-Ankündigungen, jedoch kein Eingangswechsel auf Port 5020. Beim erneuten Leseversuch schloss SSH vor der Anmeldung. Der aktuelle Attach-Zustand und die Ursache der Sendepause bleiben offen. |

Im alten Startprotokoll stehen auch ein Konfigurationsfehler und Nullreferenzfehler im West-Eingangshandler. Die später empfangenen Eingangstelegramme belegen, dass der Sendepfad danach zumindest zeitweise funktionierte. Eine Ursache für die heutige Beobachtung lässt sich aus diesen Startmeldungen allein nicht bestimmen.

## Vorgeschlagene Abnahme

GEORGSHOME 0.39.0 besitzt bereits einen Empfänger für PIWEST. Der nächste sinnvolle Schritt ist eine **passive Abnahme dieses vorhandenen Pfads**.

1. Am Home-PC auf UDP 5020 von `192.168.0.105` lauschen. Eine Person notiert die Wiener Uhrzeit und löst dreimal gezielt den vorgesehenen Melder aus. Zwischen den Versuchen jeweils die Rückkehr zur Ruhe abwarten.
2. Je Versuch Empfangszeit, Zähler, Kanal und Pegelfolge festhalten. Erwartet wird auf Kanal 5 ein vollständiger Zyklus `True → False → True`. Damit lassen sich Kanal und Polarität am tatsächlichen Melder bestätigen. Falls eine Flanke fehlt oder der Zähler springt, den Versuch als unvollständig protokollieren.
3. Für drei bestätigte Zyklen müssen genau drei neue SQLite-Ereignisse für `DetectorPiWest` und drei zusätzliche Bewegungen in der passenden Dashboard-Stunde erscheinen. Andere Eingänge, Paketduplikate und reine Netzankündigungen dürfen den Bewegungszähler nicht erhöhen. Die übliche Lichtreaktion während der Versuche mitbeobachten.

**Entscheidung nach dem Test.** Besteht die Kette vom Melder bis zur Anzeige, genügt die vorhandene Installation. Treffen gültige Pakete ein und weicht die Anzeige ab, den Fehler mit dem Mitschnitt in einer isolierten Home-PC-Instanz nachstellen und die Korrektur auf den Empfänger begrenzen. Bleibt Port 5020 trotz gezielter Bewegung still, bei verfügbarem Lesezugriff zuerst Prozess, Attach-Status und Anwendungsprotokoll auf PIWEST prüfen. Ein zusätzlicher Zugriff auf die Phidget-Hardware oder ein Neustart ist für diesen Test entbehrlich.

Für einen später eigens beauftragten Eingriff auf PIWEST bleibt die vereinbarte geprüfte Vollsicherung Voraussetzung. Wegen des SD-Lesefehlers liegen bislang ein Teilabbild, die Bootpartition und die gesicherten Anwendungsdateien vor. Für eine reine Empfängeränderung dient der vorher gesicherte Home-PC-Flow samt passender Node-Version als Rückweg.

## Belege

- [Anwendungssicherung mit Startprotokoll und Originalprogramm](/home/georgshomepc/Homeautomation-Recovery/backups/east-west-voll-20261122-0LWZ/piwest-anwendung.tar.gz)
- [Auswertung der 20-Minuten-Messung](/home/georgshomepc/Homeautomation-Recovery/melder-broadcasts-20261122-IRZI5vGY/auswertung.txt)
- [Empfänger und Zykluserkennung](../nodes/home-automation-motion.js) und [zugehörige Tests](../test/home-automation-motion.test.mjs)
