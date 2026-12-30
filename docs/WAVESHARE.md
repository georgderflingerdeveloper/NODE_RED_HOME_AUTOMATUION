# WAVESHARE im IO Tester

Auf dem Home-PC unter **IO Tester → WAVESHARE** öffnen. Direktlinks für den
[Home-PC im LAN](http://192.168.0.149:1880/ui/?ansicht=waveshare#!/33) und
[das Handy über Tailscale](http://100.104.246.30:1880/ui/?ansicht=waveshare#!/33).
Am Handy enthält auch **Untermenü** beide Geräte. Ohne Direktlink erscheint zuerst Eaton XN300.

Ein Tipp auf CH1 bis CH16 schaltet genau das angezeigte Relais.
Die grüne Fläche mit „Ein“ erscheint erst nach Rückmeldung des Geräts.
Öffnen, Wechseln und Schließen der Ansicht schalten nichts.
**Eingeschaltete Ausgänge bleiben beim Verlassen eingeschaltet.**
Die Rückmeldung stammt aus dem Modul. Sie prüft weder den mechanischen Kontakt
noch den angeschlossenen Verbraucher. Bei einer fehlenden Bestätigung den
Zustand vor Ort klären. Der IO Tester wiederholt keinen Schaltauftrag.

## Anschluss und Prüfung

- Waveshare Modbus POE ETH Relay 16CH am Home-PC über enp1s0, feste Adresse 192.168.0.110,
  MAC 04:ee:e8:16:1e:ee, Modbus RTU über TCP 4196, Geräteadresse 1.
- Der IO Tester verwendet dieselben [Bediengeräte und Dashboard-Adressen](EATON_XN300.md#zugriff-für-den-handbetrieb)
  wie der Handbetrieb. Er benötigt keine laufende USB-Sitzung.
- Die sichtbare Ansicht liest alle 16 Ausgänge gemeinsam mit FC01 etwa alle zwei Sekunden.
  Nach 4,5 Sekunden ohne gültiges Ergebnis sperrt die Anzeige die Bedienung.
  Ein Schaltauftrag gilt einmalig für das abfragende Gerät und den aktuellen Stand.
- Vor der Schaltung prüft der Home-PC die LAN-Zuordnung und liest den Zustand.
  FC05 setzt nur die gewählte Adresse von 0 bis 15. Eine eigene FC01-Abfrage
  prüft anschließend den tatsächlichen Registerwert. Bei einer abweichenden Adresse,
  falscher Prüfsumme oder ausbleibender Antwort bleibt die Anzeige unbestätigt.
- Die automatisierten Tests verwenden virtuelle Antworten. Für den ersten Schaltversuch
  am Verteiler einen bekannten freien Kanal wählen und Ein und Aus vor Ort kontrollieren.
