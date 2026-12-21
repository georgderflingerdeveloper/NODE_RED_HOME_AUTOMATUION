"use strict";

const {createHash} = require("node:crypto");
const {existsSync,readFileSync} = require("node:fs");
const {join} = require("node:path");

// Dieselbe Liste bestimmt den Inhalt des Pi-Pakets und die Prüfsumme im Betrieb.
const files = [
    "xn300-core.cjs","xn300-driver.cjs","xn300-io.cjs","xn300-manual.cjs",
    "xn300-protocol.cjs","xn300-relay.cjs","xn300-release.cjs","xn300-sample.cjs",
    "xn300-station.cjs","xn300-transport.cjs","xn300_manual.py","xn300_usb.py",
    "xn300-usb.js","xn300-usb.html","xn300-rack.cjs","xn300-channels.cjs","xn300-enroll.cjs","xn300-feedback.cjs","xn300-monitor.cjs"
];
const hash = createHash("sha256");
for (const name of files) {
    const bytes = readFileSync(join(__dirname,name));
    hash.update(name+" "+bytes.length+"\n").update(bytes);
}
const release = Object.freeze({driverVersion:"1.3.0",apiVersion:1,buildId:hash.digest("hex")});
const manifest = join(__dirname,"package.json");
if (existsSync(manifest)) {
    const installed = JSON.parse(readFileSync(manifest,"utf8"));
    if (installed.name==="node-red-contrib-xn300-usb" &&
        (installed.version!==release.driverVersion || installed.xn300?.apiVersion!==release.apiVersion ||
         installed.xn300?.buildId!==release.buildId)) {
        throw Error("XN300-Treiberstand gemischt. Vollständiges Paket installieren.");
    }
}
module.exports = {files:Object.freeze(files),release};
