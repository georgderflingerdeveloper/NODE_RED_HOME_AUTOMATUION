# GEORGSHOME · Eaton I/O für Node-RED

[Gemeinsame Bibliothek und Freigabeprozess](https://github.com/georgderflingerdeveloper/NODE_RED_HOME_AUTOMATUION/tree/xn300-usb) · [Installationspaket und Prüfsumme](https://github.com/georgderflingerdeveloper/NODE_RED_HOME_AUTOMATUION/tree/xn300-usb/releases) · [Anleitung](https://github.com/georgderflingerdeveloper/NODE_RED_HOME_AUTOMATUION/blob/xn300-usb/docs/XN300_USB_DRIVER.md)

## Eine Version für alle Projekte

Für alle Instanzen gilt der jüngste stabile Git-Tag im Format `xn300-usb-vX.Y.Z`. Die Versionsnummer der Hausanwendung wird getrennt geführt. Laptop und Raspberry Pi verwenden das gleiche TGZ. Im Hausprojekt sind die gleichen Treiberdateien über den Knotenordner eingebunden. Die Palette steht nach dem Neustart allen Flows dieser Instanz zur Verfügung.

Für die Verteilung immer den freigegebenen Tag auswählen. Pro Rechner den tatsächlichen Node-RED-Benutzerordner und Dienst ermitteln. Die eigene Rack-Zuordnung bleibt lokal. In der Flow-Bibliothek stehen Beispiele für ein oder zwei Racks. Für die Rückmeldung von DO1 an Platz 3 dient standardmäßig DI1 an Platz 1.

## Stand prüfen

Den Zweig `xn300-usb` der gemeinsamen Bibliothek mit Tags auschecken. Im Arbeitsverzeichnis der Bibliothek den passenden Befehl für die Zielinstanz ausführen.

```bash
python3 tools/check-instance.py /pfad/zum/userDir/node_modules/node-red-contrib-xn300-usb
```

Für die integrierte Palette von GEORGSHOME gilt der Knotenordner des Projekts.

```bash
python3 tools/check-instance.py /pfad/zum/hausprojekt/nodes
```

Der Abgleich prüft die Tag-Referenz bei GitHub und vergleicht jede ausgelieferte Treiberdatei bytegenau mit dem Tag. Rückgabewert 0 bedeutet gleich, 1 bedeutet Abweichung oder neue Freigabe, 2 bedeutet ungeklärter Stand. Der Abgleich verändert weder die Installation noch eine laufende USB-Sitzung. Nach einer Installation zusätzlich den Dienst, den Editor und die Build-ID des geladenen Treibers prüfen.

## Fehlerbehebung und Verteilung

1. Fehler im Quellrepository reproduzieren, Hotfix-Zweig und Regressionstest anlegen.
2. Version erhöhen, Paket bauen, `npm run release:check` und Test am Laptop durchführen. Änderungen auf GitHub prüfen und als neuen Tag freigeben.
3. Diesen Tag für jede Zielinstanz übernehmen. Lokale Änderungen vorher sichern und einen aktiven Handbetrieb geordnet beenden. Am Home-PC die Projektprüfungen einschließlich Flow-Roundtrip durchführen.
4. Nach dem Neustart den Stand erneut abgleichen. Bereits geprüfte Instanzen, ausstehende Updates und nicht erreichbare Geräte getrennt dokumentieren. Eine weitere Korrektur beginnt wieder im Repository.

## Regelmäßiger Abgleich

Die Benutzerdienste unter `tools/systemd` prüfen alle sechs Stunden. In `~/.config/xn300-stand.conf` stehen die absoluten Pfade zu `CHECKER` (Bibliothek/tools/check-instance.py) und `NODES` (installierter Treiberordner). Die beiden Units in `~/.config/systemd/user` übernehmen, den Benutzerdienstmanager neu laden und den Timer `xn300-stand.timer` aktivieren. Das Ergebnis ist im Dienstprotokoll sichtbar.

```bash
journalctl --user -u xn300-stand.service -n 8 --no-pager
```
