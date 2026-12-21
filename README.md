# Eaton XN300 für Node-RED Home Automation

[GEORGSHOME · Eaton I/O und Versionsvergleich](EATONIO.MD)

Eine gemeinsame Palette für Raspberry Pi, Laptop und Home-PC. Pro Node-RED-Instanz einmal installieren. Alle Flows der Instanz können dieselben Knoten nutzen. Jede Station hat eine eigene Rack-Konfiguration. Jeder USB-Anschluss darf nur von einem Prozess belegt sein.

## Version 1.3.0

Mehrere 4DO-RNO und 16DO-P05 an unterschiedlichen Positionen, 16DI-PD, 7AI-U2PT mit 18 oder 20 Bytes und lesende 8AO-U2. [Beispiel mit 16 Ausgängen](examples/xn300-usb/Digital-16.json). Die Bedienung erfordert eine verifizierte, übereinstimmende Bestückung.

[Paket herunterladen](releases/node-red-contrib-xn300-usb-1.3.0.tgz?raw=1) · [SHA-256](releases/SHA256SUMS) · [Knoten und Konfiguration](docs/XN300_USB_DRIVER.md) · [Beispiel mit zwei Racks](examples/xn300-usb/Zwei-Racks.json)

Enthalten sind Racksteuerung, Digitaleingang, Analogeingang, Digitalausgang, Analog-Sollwert, Rückmeldung und der allgemeine USB-Knoten. Die Rückmeldung vergleicht den Sollwert mit einem wählbaren Digitaleingang. Der USB-Sollwert allein belegt keine Kontaktstellung.

## Installation und Aktualisierung

Linux, Node.js ab 20, Node-RED und das Systempaket `python3-serial` werden benötigt. Der Dienstbenutzer braucht Zugriff auf den USB-Anschluss. Für einen freigegebenen Stand den zugehörigen Git-Tag auschecken oder die beiden Dateien aus `releases` dieses Tags herunterladen. Im Ordner mit den beiden Dateien prüfen.

```bash
sha256sum --check SHA256SUMS
```

**Eigenständige Node-RED-Instanz** – Ein laufendes Rack geordnet stoppen und den bisherigen Stand sichern. Das Paket in einen dauerhaften lokalen Paketordner kopieren. Im Benutzerverzeichnis der Instanz den Pfad zur geprüften Datei angeben.

```bash
npm install --offline --omit=dev --ignore-scripts --no-audit --no-fund /pfad/zum/node-red-contrib-xn300-usb-1.3.0.tgz
```

**Hausprojekt mit eingebautem IO Tester** – Die Palette ist schon im Projekt integriert. Die Treiberdateien aus dem Tag gemäß `nodes/xn300-release.cjs` im Projekt aktualisieren und die zugehörigen Beispiele, Tests und Packwerkzeuge übernehmen. Eine zweite npm-Installation derselben Knoten würde doppelte Registrierungen verursachen.

Anschließend den passenden Node-RED-Dienst neu starten. Editor, Knoten und Versionsabfrage prüfen. Unter **Importieren → Beispiele** oder über die lokale Flow-Bibliothek das Beispiel wählen. Die Freigaben sind anfangs ausgeschaltet. Zuerst lesend prüfen. Für den Handbetrieb gelten die [Prüfbedingungen](docs/XN300_USB_DRIVER.md).

## Verbindlicher Ablauf für alle Node-RED-Home-Automation-Projekte

1. Fehler am freigegebenen Stand reproduzieren. Einen Hotfix-Zweig im Quellrepository anlegen und einen Regressionstest ergänzen. Für diese Bibliothek gilt `hotfix/xn300-<thema>` mit Ziel `xn300-usb`.
2. Im Repository korrigieren. Patchversion für Fehler, Minorversion für neue kompatible Funktionen, Majorversion bei inkompatiblen Änderungen. Treiberversion und package.json gemeinsam anheben. Projektversion separat führen.
3. Für XN300 mit `npm run xn300:pack` bauen. Unter `releases/` das aktuelle Paket und seine SHA-256-Prüfsumme ablegen. Alte Versionen bleiben über ihre Tags abrufbar. Mit `npm run release:check` Tests, Version, Beispiele und Paketinhalt prüfen. Am Laptop testen.
4. Änderung prüfen, auf GitHub zusammenführen und als `xn300-usb-vX.Y.Z` markieren. Frühere Tags unverändert lassen. Keine Geräteprofile, privaten Flows oder Zugangsdaten veröffentlichen.
5. Erst danach die Zielprojekte aus dem veröffentlichten Stand aktualisieren. Vorher sichern, lokale Änderungen erhalten, Projekttests und bei Haus-Flows den bytegenauen Roundtrip prüfen. Zuerst die Testinstanz und dann freigegebene Zielinstanzen aktualisieren. Bei Abweichungen die Verteilung stoppen und auf den gesicherten Stand zurückgehen.
6. Version, Build-ID und Funktion je Installation überprüfen und den Stand dokumentieren. Weitere Korrekturen wieder im Quellrepository beginnen.
