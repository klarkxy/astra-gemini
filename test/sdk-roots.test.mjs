import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { prepareDataRoot } from "../src/data-root.mjs";
import { execVerify } from "../src/sdk-loader.mjs";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));

function addSdk(root, file, title) {
  const target = path.join(root, "sdks", file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'export const meta = ' + JSON.stringify({ title }) +
    '; export const createSdk = ctx => ({ root: () => ctx.bridgeRoot, title: () => meta.title });');
}

test("bundled and user SDKs respect project overrides and global switches", async t => {
  const dir = fs.mkdtempSync(path.join(repo, ".sdk-roots-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, "app");
  const data = path.join(dir, "data");
  const project = { id: "demo", root: dir, mode: "direct", sdks: ["fs_read", "git", "custom"] };
  fs.cpSync(path.join(repo, "src"), path.join(app, "src"), {
    recursive: true, filter: file => fs.statSync(file).isDirectory() || file.endsWith(".mjs")
  });
  fs.mkdirSync(path.join(app, "sdks/global"), { recursive: true });
  for (const name of ["fs_read", "git", "worktree"]) {
    fs.copyFileSync(path.join(repo, "sdks/global", name + ".mjs"), path.join(app, "sdks/global", name + ".mjs"));
  }
  const { listGlobalSdkCatalog, listSdks, execVerify } = await import(pathToFileURL(path.join(app, "src/sdk-loader.mjs")));
  addSdk(data, "global/git.mjs", "user");
  addSdk(data, "global/custom.mjs", "custom");
  addSdk(data, "global/extra.mjs", "extra");
  addSdk(data, "projects/demo/git.mjs", "project");
  const catalog = await listGlobalSdkCatalog(path.relative(process.cwd(), data));
  assert.equal(catalog.ok, true, catalog.error);
  assert.deepEqual(catalog.sdks.map(s => s.name), ["custom", "extra", "fs_read", "git", "worktree"]);
  assert.equal(catalog.sdks.find(s => s.name === "git").title, "user");
  assert.equal(catalog.sdks.find(s => s.name === "worktree").enabled, false);
  const list = await listSdks(data, project);
  assert.deepEqual(list.sdks.map(s => [s.name, s.scope]), [["custom", "global"], ["fs_read", "global"], ["git", "project"]]);
  const run = await execVerify(data, project, { script: "return [await sdk.git.title(), await sdk.custom.root(), typeof sdk.fs_read.grep];" });
  assert.equal(run.ok, true, run.error);
  assert.deepEqual(run.result, ["project", data, "function"]);
  fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify({ globalSdkEnabled: { git: false, fs_read: false } }));
  assert.deepEqual((await listSdks(data, project)).sdks.map(s => s.name), ["custom"]);
  assert.equal(fs.existsSync(path.join(app, "settings.json")), false);
  assert.deepEqual((await listGlobalSdkCatalog(app)).sdks.map(s => s.name), ["fs_read", "git", "worktree"]);
});

test("migration drops historical stock Git but keeps a custom SDK and a user override", async t => {
  const base = fs.mkdtempSync(path.join(repo, ".sdk-migration-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const legacy = path.join(base, "legacy");
  const global = path.join(legacy, "sdks/global");
  addSdk(legacy, "global/custom.mjs", "custom");
  addSdk(legacy, "global/npm.mjs", "user npm");
  const original = fs.readFileSync(path.join(repo, "test/fixtures/git-c653def.mjs.txt"), "utf8");
  for (const [format, eol] of [["lf", "\n"], ["crlf", "\r\n"]]) {
    fs.writeFileSync(path.join(global, "git.mjs"), original.replace(/\r?\n/g, eol));
    const snapshot = () => fs.readdirSync(global).map(name => [name, fs.readFileSync(path.join(global, name))]);
    const before = snapshot();
    const data = prepareDataRoot({ env: { ASTRA_BRIDGE_ROOT: path.join(base, format), ASTRA_MIGRATE_FROM: legacy, PORT: "0" } });
    assert.deepEqual(fs.readdirSync(path.join(data, "sdks/global")).sort(), ["custom.mjs", "npm.mjs"]);
    const project = { id: "demo", root: base, mode: "direct", sdks: ["git", "npm", "custom"] };
    const run = await execVerify(data, project, {
      script: "return [typeof sdk.git.blame, await sdk.custom.title(), await sdk.npm.title()];"
    });
    assert.deepEqual(run.result, ["function", "custom", "user npm"]);
    assert.deepEqual(snapshot(), before);
  }
});
