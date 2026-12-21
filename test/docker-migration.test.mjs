import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { prepareDataRoot } from "../src/data-root.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { listSdks, execVerify } from "../src/sdk-loader.mjs";
import { createBridgeServer } from "../src/server.mjs";

const bundled = path.resolve(import.meta.dirname, "../sdks/global");
function volume(t) {
  const base = fs.mkdtempSync(path.resolve(".old-volume-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(base, "old");
  const target = path.join(base, "new");
  const project = { id: "demo", root: base, mode: "direct", sdks: ["fs_read", "local"] };
  const sdk = path.join(source, "sdks/projects/demo/local.mjs");
  fs.mkdirSync(path.dirname(sdk), { recursive: true });
  fs.writeFileSync(sdk, 'export const createSdk = ctx => ({ location: () => ctx.bridgeRoot });');
  fs.writeFileSync(path.join(source, "projects.json"), JSON.stringify({ demo: project }));
  const link = (rel, dest) => fs.symlinkSync(dest, path.join(source, rel), process.platform === "win32" ? "junction" : "dir");
  const migrate = () => prepareDataRoot({ env: { ASTRA_MODE: "docker", ASTRA_BRIDGE_ROOT: target,
    ASTRA_MIGRATE_FROM: source, PORT: "0" } });
  return { source, target, project, link, migrate, sdk };
}

test("old Docker global SDK link stays in the volume, project SDK and identity migrate", async t => {
  const { source, target, project, link, migrate, sdk } = volume(t);
  const address = loadIdentity(source).address;
  link("sdks/global", bundled);
  const original = () => [fs.readdirSync(source), fs.readlinkSync(path.join(source, "sdks/global")),
    ...[sdk, path.join(source, "projects.json"), path.join(source, "identity.json")].map(file => fs.readFileSync(file))];
  const before = original();
  assert.equal(migrate(), target);
  const server = createBridgeServer({ bridgeRoot: target, authMode: "none" });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  assert.equal(loadIdentity(target).address, address);
  assert.equal(fs.lstatSync(path.join(target, "sdks/global"), { throwIfNoEntry: false }), undefined);
  const list = await listSdks(target, project);
  assert.deepEqual(list.sdks.map(s => [s.name, s.scope]), [["fs_read", "global"], ["local", "project"]]);
  const run = await execVerify(target, project, { script: "return [typeof sdk.fs_read.grep, await sdk.local.location()];" });
  assert.deepEqual(run.result, ["function", target]);
  assert.deepEqual(original(), before);
});

for (const rel of ["sdks/global", "sdks/projects/demo/other", ".bridge-backup"]) {
  test("migration rejects non-layout links at " + rel, t => {
    const { source, target, migrate, link } = volume(t);
    link(rel, rel === "sdks/global" ? path.join(source, "sdks/projects") : bundled);
    assert.throws(migrate, /链接/);
    assert.ok(fs.lstatSync(path.join(source, rel)).isSymbolicLink());
    assert.ok(!fs.existsSync(target));
  });
}
