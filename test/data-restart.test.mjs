import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadIdentity } from "../src/identity.mjs";
import { getProject, upsertProject } from "../src/registry.mjs";
import { writeSecretFile } from "../src/secure-file.mjs";
import { loadSettings, saveSettings } from "../src/settings.mjs";

test("installed migration preserves user data, doro settings, and secrets through three restarts", (t) => {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const base = fs.mkdtempSync(path.join(repo, ".astra-restart-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const programRoot = path.join(base, "program");
  const env = { PORT: "0", ASTRA_MODE: "installed", LOCALAPPDATA: path.join(base, "local") };
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  const identity = loadIdentity(programRoot);
  const config = path.join(programRoot, "projects.json");
  upsertProject(config, "demo", { root, mode: "direct", deny: ["private/**"], description: "migrated project" });
  const project = getProject(config, "demo");
  saveSettings(programRoot, {
    nodeId: "legacy-node",
    advertiseLan: false,
    doro: { timeoutMs: 90000, maxResultBytes: 32768 }
  });
  const settings = loadSettings(programRoot);
  const files = {
    "nodes.json": JSON.stringify({ peer: { secretHash: randomBytes(32).toString("hex") } }),
    "oauth-state.json": JSON.stringify({
      clients: [{ client_id: "demo", redirect_uris: ["https://example.com/callback"] }],
      accessTokens: {},
      refreshTokens: {},
      usedRefreshTokens: {}
    })
  };
  for (const name of ["token.txt", "join-token.txt", "admin-key.txt", "mcp-path.txt"]) {
    files[name] = randomBytes(32).toString("hex") + "\n";
  }
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(programRoot, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeSecretFile(file, data);
  }

  const boot = `
    import fs from "node:fs";
    import { prepareDataRoot } from "./src/data-root.mjs";
    import { loadIdentity } from "./src/identity.mjs";
    const dataRoot = prepareDataRoot(JSON.parse(fs.readFileSync(0, "utf8")));
    process.stdout.write(JSON.stringify({ dataRoot, address: loadIdentity(dataRoot).address }));
  `;
  let installed;
  for (let start = 0; start < 3; start++) {
    const { dataRoot, address } = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", boot], {
        cwd: repo,
        input: JSON.stringify({ programRoot, env }),
        encoding: "utf8"
      })
    );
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
});
