# PIEAST im Wohnzimmer Ost

## Wiederanlauf der Lichtanwendung

Auf dem bestehenden PIEAST startet `/etc/rc.local` nach dem Kopieren der
Lichtanwendung in die RAM-Disk den Wächter mit `--boot`. Das Programm
`pieast-light-watch` liegt ausführbar unter `/usr/local/sbin/` und läuft
mit dem dort installierten Python 2.7. Der vorhandene Cron-Auftrag startet
es einmal pro Minute als root. Bei einem Skriptfehler prüft der bereits
eingerichtete Helfer `pieast-python-check` den Python-Dateicache.

Für eine reine Kontrolle auf PIEAST dient
`sudo -n /usr/local/sbin/pieast-light-watch --probe`. Ohne Option kann der
Wächter die Lichtanwendung und anschließend den Pi neu starten. Beim Start
von light.exe können die bisherigen Lichtausgänge ausgehen.

Der Wächter kontrolliert ab 90 Sekunden Betriebszeit den Prozess und DO15
der Karte 345764. Zwei Messfenster von drei und zehn Sekunden schützen vor
einem Neustart bei einem kurzzeitigen Aussetzer. Nach einem Wiederanlauf
muss der gestartete Prozess noch laufen und die Karte zweimal umschalten.
Bei laufender Anwendung und fehlender Karte meldet er den USB-Ausfall.

Nach zwei erfolglosen Versuchen fordert der Wächter einen geordneten
Neustart an. Dafür braucht er das dauerhafte Verzeichnis
`/var/lib/pieast-light` mit Eigentümer root und Modus 0700. Der Eintrag
`reboot` verhindert eine Neustartschleife. Bei dauerhafter Störung oder
fehlender Schreibmöglichkeit ist ein manueller Eingriff nötig. Zehn Minuten
mit regelmäßigen erfolgreichen Prüfungen setzen die Sperre und den
Versuchszähler zurück. Der BCM2708-Hardware-Watchdog läuft separat.

Der Dateivergleich für Mono bezieht sich auf den geprüften Paketstand von
PIEAST. Nur wenn die direkt gelesene Datei mit der Referenz übereinstimmt,
darf bei einer Abweichung die gepufferte Kopie verworfen werden.

## Rückmeldung auf dem Home-PC

Der Benutzerdienst `georg-pieast-protokoll.service` verwendet `sichern.py`
und `lesen.py` aus `~/.local/lib/georg-pieast-protokoll/`. Er setzt den
bestehenden SSH-Helfer `~/Homeautomation-Recovery/remote.cjs` voraus.
Der Leser übernimmt `/run/pieast-light/status.json` mit der Betriebszeit
des Pi. Der Home-PC hält den letzten Zustand in
`~/Protokolle/PIEAST/Status.json` und die Übergänge in `PIEAST.log` fest.

Die Dashboard-Meldung enthält den letzten bestätigten DO15-Wechsel.
Nach 90 Sekunden ohne Empfang weist sie auf die ausgebliebene Rückmeldung
hin. Läuft die Übertragung weiter und bleibt die Minutenprüfung länger als
170 Sekunden aus, meldet der Home-PC die veraltete Prüfung. Der Hinweis
ist unabhängig von den Störungs-Pop-ups.

## Isolierte Prüfung

Im Projektverzeichnis prüft `python3 -B -m unittest discover -s ops/pieast`
den Wiederanlauf mit simulierten Prozessen und abgefangenem Neustart sowie
die Auswertung und Protokollierung. Die Dashboard-Tests laufen mit
`npm test`.
