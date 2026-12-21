import {copyFile, mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import driver from "../nodes/xn300-release.cjs";

const root=fileURLToPath(new URL("../",import.meta.url));
const destination=resolve(process.argv[2] || join(root,"dist"));
const staging=await mkdtemp(join(tmpdir(),"xn300-pack-"));
try {
    await mkdir(destination,{recursive:true});
    await mkdir(join(staging,"examples"));
    const manifest={
        name:"node-red-contrib-xn300-usb",version:driver.release.driverVersion,
        description:"Eaton XN300 USB für Node-RED und Node.js",private:true,license:"UNLICENSED",
        engines:{node:">=20"},main:"xn300-driver.cjs",
        "node-red":{nodes:{"xn300-usb":"xn300-usb.js"}},xn300:driver.release
    };
    await writeFile(join(staging,"package.json"),JSON.stringify(manifest,null,2)+"\n");
    for (const file of driver.files) await copyFile(join(root,"nodes",file),join(staging,file));
    await copyFile(join(root,"docs/XN300_USB_DRIVER.md"),join(staging,"README.md"));
    await copyFile(join(root,"examples/xn300-usb/Erkennen.json"),join(staging,"examples/Erkennen.json"));
    await copyFile(join(root,"examples/xn300-usb/Headless.json"),join(staging,"examples/Headless.json"));
    await copyFile(join(root,"examples/xn300-usb/Zwei-Racks.json"),join(staging,"examples/Zwei-Racks.json"));
    await copyFile(join(root,"examples/xn300-usb/Digital-16.json"),join(staging,"examples/Digital-16.json"));
    const [packed]=JSON.parse(execFileSync("npm",["pack","--offline","--ignore-scripts","--json"],
        {cwd:staging,encoding:"utf8"}));
    await copyFile(join(staging,packed.filename),join(destination,packed.filename));
    console.log(join(destination,packed.filename));
    console.log("Treiber",manifest.version,"API",manifest.xn300.apiVersion,"Build",manifest.xn300.buildId);
} finally {
    await rm(staging,{recursive:true,force:true});
}
