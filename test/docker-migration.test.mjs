import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { prepareDataRoot } from "../src/data-root.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { createBridgeServer } from "../src/server.mjs";

function volume(t) {
  const base = fs.mkdtempSync(path.resolve(".old-volume-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(base, "old");
  const target = path.join(base, "new");
  fs.mkdirSync(source, { recursive: true });
  // Legacy projects.json (with sdks) and legacy settings.json (with globalSdkEnabled) both migrate cleanly.
  const project = { root: base, mode: "direct", sdks: ["fs_read", "local"], deny: ["secrets/**"] };
  fs.writeFileSync(path.join(source, "projects.json"), JSON.stringify({ demo: project }));
  fs.writeFileSync(
    path.join(source, "settings.json"),
    JSON.stringify({ nodeId: "docker-node", globalSdkEnabled: { git: true } })
  );
  const migrate = () =>
    prepareDataRoot({
      env: {
        ASTRA_MODE: "docker",
        ASTRA_BRIDGE_ROOT: target,
        ASTRA_MIGRATE_FROM: source,
        PORT: "0"
      }
    });
  return { base, source, target, migrate };
}

test("old Docker volume migrates identity, legacy projects.json, and settings.json without modifying source", async (t) => {
  const { source, target, migrate } = volume(t);
  const address = loadIdentity(source).address;
  const original = () =>
    [path.join(source, "projects.json"), path.join(source, "settings.json"), path.join(source, "identity.json")].map((file) =>
      fs.readFileSync(file)
    );
  const before = original();
  assert.equal(migrate(), target);
  const server = createBridgeServer({ bridgeRoot: target, authMode: "none" });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.equal(loadIdentity(target).address, address);
  const st = await fetch(`http://127.0.0.1:${server.address().port}/api/status`).then((r) => r.json());
  assert.equal(st.ok, true);
  assert.equal(st.projects.length, 1);
  assert.equal(st.projects[0].project, "demo");
  assert.equal(st.projects[0].mode, "direct");
  assert.deepEqual(st.projects[0].deny, ["secrets/**"]);
  assert.ok(st.doro && st.doro.probe);
  assert.deepEqual(original(), before);
});

test("migration rejects symlinks inside secret runtime files", (t) => {
  const { base, source, target, migrate } = volume(t);
  const external = path.join(base, "external-token.txt");
  fs.writeFileSync(external, "secret-value\n");
  try {
    fs.symlinkSync(external, path.join(source, "token.txt"), "file");
  } catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") {
      return t.skip("Creating file symlinks requires Windows privileges");
    }
    throw err;
  }
  assert.throws(migrate, /普通文件|链接/);
  assert.ok(fs.lstatSync(path.join(source, "token.txt")).isSymbolicLink());
  assert.ok(!fs.existsSync(target));
});
