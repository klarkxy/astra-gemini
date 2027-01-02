import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSettings, saveSettings } from "../src/settings.mjs";
import { loadProjectsConfig, saveProjectsConfig, upsertProject } from "../src/registry.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

for (const name of ["settings.json", "projects.json"]) {
  test(name + " rejects corrupt state across restarts and preserves the original", (t) => {
    const root = fixture(t);
    const file = path.join(root, name);
    const settings = name === "settings.json";
    const load = settings ? () => loadSettings(root) : () => loadProjectsConfig(file);
    const save = settings ? () => saveSettings(root, { directEnabled: true }) : () => saveProjectsConfig(file, {});
    const valid = settings
      ? saveSettings(root, { directEnabled: false })
      : saveProjectsConfig(file, { app: { root, mode: "readonly" } });
    const original = fs.readFileSync(file);
    const invalid = settings
      ? [
          {},
          { unknown: true },
          { nodeSecret: "PRIVATE" },
          { directEnabled: "false" },
          { publicConsole: 1 },
          { globalSdkEnabled: { git: null } },
          { p2p: [] },
          { upstream: { enabled: "false" } },
          { remoteAllowFrom: [false] },
          { mcpPathEnabled: null },
          { port: -1 },
          { doro: [] },
          { doro: { timeoutMs: 500 } },
          { doro: { maxResultBytes: 16 } },
          { doro: { idleTtlMs: -1 } },
          { doro: { binPath: "bad\0bin" } }
        ]
      : [
          null,
          {},
          { root: "   " },
          { root: "bad\0path" },
          { root, mode: "PRIVATE" },
          { root, description: 123 },
          { root, deny: false },
          { root, deny: [123] }
        ].map((app) => ({ app }));
    for (const raw of ['{"PRIVATE":', "[]", "null", ...invalid.map((value) => JSON.stringify(value))]) {
      fs.writeFileSync(file, raw);
      for (const action of [load, save, ...(settings ? [] : [() => upsertProject(file, "other", { root })])]) {
        assert.throws(action, (err) => {
          assert.equal(err.code, "CONFIG_INVALID");
          assert.ok(err.message.includes(name));
          assert.match(err.message, /恢复.*重启/);
          assert.doesNotMatch(err.message, /PRIVATE/);
          assert.equal(err.cause, undefined);
          return true;
        });
        assert.equal(fs.readFileSync(file, "utf8"), raw);
      }
    }
    const script =
      'import { createBridgeServer } from "./src/server.mjs"; createBridgeServer({ bridgeRoot: process.argv[1], authMode: "none" });';
    const restart = spawnSync(process.execPath, ["--input-type=module", "-e", script, root], {
      timeout: 10000,
      cwd: new URL("../", import.meta.url),
      encoding: "utf8"
    });
    assert.equal(restart.status, 1);
    assert.match(restart.stderr, /CONFIG_INVALID/);
    assert.ok(!restart.stderr.includes(root));
    fs.writeFileSync(file, original);
    assert.deepEqual(load(), valid);
    assert.throws(() => (settings ? saveSettings(root, { upstream: null }) : saveProjectsConfig(file, { app: null })));
    assert.deepEqual(fs.readFileSync(file), original);
  });
}
