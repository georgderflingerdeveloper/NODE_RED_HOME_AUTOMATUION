import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("storage node installer includes SolarEdge daily energy reconciliation module", async () => {
  const installer = await readFile(
    new URL("../tools/install-storage-nodes.mjs", import.meta.url),
    "utf8"
  );

  assert.match(installer, /"reconcile-solaredge-daily-energy\.cjs"/);
});

test("IO Tester lädt nach einer Neuinstallation mit beiden USB-Helfern", async t => {
  const directory = await mkdtemp(join(tmpdir(), "xn300-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const installer = fileURLToPath(new URL("../tools/install-storage-nodes.mjs", import.meta.url));
  execFileSync(process.execPath, [installer], {
    env: { ...process.env, NODE_RED_USER_DIR: directory }
  });
  const nodes = join(directory, "nodes");
  const load = createRequire(import.meta.url);
  assert.equal(typeof load(join(nodes, "home-automation-io-tester.js")), "function");
  for (const file of ["home-automation-io-tester.html", "xn300_usb.py", "xn300_manual.py"]) {
    await access(join(nodes, file));
  }
});
