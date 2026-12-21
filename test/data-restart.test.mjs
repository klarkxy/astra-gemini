import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadIdentity } from "../src/identity.mjs";
import { applyPatch, rollbackBackup } from "../src/patch.mjs";
import { getProject, upsertProject } from "../src/registry.mjs";
import { writeSecretFile } from "../src/secure-file.mjs";
import { loadSettings, saveSettings } from "../src/settings.mjs";

test("installed migration preserves user data through two restarts and restores a legacy backup", t => {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const base = fs.mkdtempSync(path.join(repo, ".astra-restart-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const programRoot = path.join(base, "program");
  const env = { PORT: "0", ASTRA_MODE: "installed", LOCALAPPDATA: path.join(base, "local") };
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  const identity = loadIdentity(programRoot);
  const config = path.join(programRoot, "projects.json");
  upsertProject(config, "demo", { root, mode: "direct", sdks: ["custom"], deny: ["private/**"], allowedScripts: ["test"] });
  const project = getProject(config, "demo");
  saveSettings(programRoot, { nodeId: "legacy-node", advertiseLan: false });
  const settings = loadSettings(programRoot);
  const files = {
    "nodes.json": JSON.stringify({ peer: { secretHash: randomBytes(32).toString("hex") } }),
    "oauth-state.json": JSON.stringify({
      clients: [{ client_id: "demo", redirect_uris: ["https://example.com/callback"] }],
      accessTokens: {}, refreshTokens: {}, usedRefreshTokens: {}
    }),
    "sdks/projects/demo/custom.mjs": 'export function createSdk() { return { name: "custom" }; }\n'
  };
  for (const name of ["token.txt", "join-token.txt", "admin-key.txt", "mcp-path.txt"]) {
    files[name] = randomBytes(32).toString("hex") + "\n";
  }
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(programRoot, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeSecretFile(file, data);
  }
  const target = path.join(root, "demo.txt");
  fs.writeFileSync(target, "before\n");
  const { backupId } = applyPatch(programRoot, project, {
    patch: "--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-before\n+after\n"
  });
  assert.equal(fs.readFileSync(target, "utf8").trim(), "after");

  const boot = `
    import fs from "node:fs";
    import { prepareDataRoot } from "./src/data-root.mjs";
    import { loadIdentity } from "./src/identity.mjs";
    const dataRoot = prepareDataRoot(JSON.parse(fs.readFileSync(0, "utf8")));
    process.stdout.write(JSON.stringify({ dataRoot, address: loadIdentity(dataRoot).address }));
  `;
  let installed;
  for (let start = 0; start < 3; start++) {
    const { dataRoot, address } = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", boot], {
      cwd: repo, input: JSON.stringify({ programRoot, env }), encoding: "utf8"
    }));
    assert.ok(path.isAbsolute(dataRoot));
    assert.ok(dataRoot.startsWith(env.LOCALAPPDATA + path.sep));
    installed ??= dataRoot;
    assert.equal(dataRoot, installed);
    assert.equal(address, identity.address);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, "identity.json"), "utf8")).privatePem, identity.privatePem);
    assert.deepEqual(getProject(path.join(dataRoot, "projects.json"), "demo"), project);
    assert.deepEqual(loadSettings(dataRoot), settings);
    for (const [name, data] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(dataRoot, name), "utf8"), data, name);
    }
  }
  const migrated = getProject(path.join(installed, "projects.json"), "demo");
  assert.equal(rollbackBackup(installed, migrated, backupId).ok, true);
  assert.equal(fs.readFileSync(target, "utf8"), "before\n");
});
