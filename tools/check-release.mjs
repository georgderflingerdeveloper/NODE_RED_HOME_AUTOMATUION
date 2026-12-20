import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import driver from "../nodes/xn300-release.cjs";
const {release} = driver;

const {version} = JSON.parse(readFileSync("package.json","utf8"));
assert.equal(version,release.driverVersion,"Paket und Treiber benötigen dieselbe Version");
if (process.env.GITHUB_REF_TYPE === "tag") {
    assert.equal(process.env.GITHUB_REF_NAME,"xn300-usb-v"+version);
}
const file = "node-red-contrib-xn300-usb-"+version+".tgz";
const artifact = "releases/"+file;
const digest = createHash("sha256").update(readFileSync(artifact)).digest("hex");
assert.equal(readFileSync("releases/SHA256SUMS","utf8").trim(),digest+"  "+file);

// npm-Versionen können die Kompression ändern. Alle ausgelieferten Dateien vergleichen.
function entries(archive) {
    return execFileSync("tar",["-tzf",archive],{encoding:"utf8"}).trim().split("\n").sort();
}
function content(archive,name) {
    return execFileSync("tar",["-xOzf",archive,"--",name]);
}
const built = "dist/"+file;
const names = entries(built);
assert.deepEqual(entries(artifact),names);
for (const name of names) {
    assert.ok(content(artifact,name).equals(content(built,name)),name+" weicht vom Quellstand ab");
}
for (const name of names.filter(entry=>entry.startsWith("package/examples/"))) {
    const nodes = JSON.parse(content(artifact,name));
    for (const rack of nodes.filter(n=>n.type==="xn300-rack")) {
        assert.ok(!rack.binding && !rack.reviewed, name+" enthält eine Gerätebindung oder Freigabe");
    }
}
console.log("Freigabe geprüft",version,release.buildId);
