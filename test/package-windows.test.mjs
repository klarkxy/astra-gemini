import assert from "node:assert/strict";
import fs from "node:fs";
import { hash } from "node:crypto";
import { createRequire } from "node:module";
import runtime from "../packaging/windows/runtime.json" with { type: "json" };
import path from "node:path";
import test from "node:test";
import { build, programFiles } from "../scripts/package-windows.mjs";
import pkg from "../package.json" with { type: "json" };
import lock from "../package-lock.json" with { type: "json" };

function fixture(t) {
  const dir = fs.mkdtempSync(path.resolve(".package-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("portable program includes doro runtime files and excludes local state, example projects and extra files", (t) => {
  const root = fixture(t);
  const files = programFiles();
  for (const name of [
    ...files.keys(),
    "projects.json",
    "projects.example.json",
    "admin-key.txt",
    ".env",
    "data/settings.json",
    ".doro-configs/demo.json",
    "src/debug.mjs",
    "test/sample.log",
    "node_modules/local/index.js"
  ]) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, files.get(name) ?? "private");
  }
  assert.deepEqual(programFiles(root), files);
  const packagedPkg = JSON.parse(files.get("package.json"));
  assert.equal(packagedPkg.version, pkg.version);
  assert.deepEqual(packagedPkg.dependencies, pkg.dependencies);
  for (const file of [
    "Start-Portable.cmd",
    "packaging/windows/runtime.ps1",
    "packaging/windows/service.ps1",
    "package-lock.json",
    "src/ui.html",
    "src/doro-runner.mjs",
    "src/mcp-protocol.mjs",
    "src/oauth.mjs",
    "node_modules/@modelcontextprotocol/sdk/package.json",
    "node_modules/zod/package.json"
  ]) {
    assert.ok(files.has(file), `expected packaged file ${file}`);
  }
  const prodLockPackages = Object.entries(lock.packages || {})
    .filter(([key, meta]) => key.startsWith("node_modules/") && !meta?.dev && !meta?.optional)
    .map(([key]) => key);
  assert.ok(prodLockPackages.length > 2, "expected transitive production dependencies in package-lock.json");
  for (const pkgKey of prodLockPackages) {
    assert.ok(files.has(`${pkgKey}/package.json`), `expected packaged production dependency ${pkgKey}/package.json`);
  }
  assert.equal(files.has("node_modules/local/index.js"), false);
  assert.equal([...files.keys()].some((name) => name.startsWith("sdks/")), false);
  for (const removed of ["src/stock-sdk-history.mjs", "src/patch.mjs", "src/snapshot.mjs", "src/classic-rpc.mjs"]) {
    assert.equal(files.has(removed), false, `unexpected legacy file ${removed}`);
  }

  // Missing required production package from lockfile must fail packaging
  const missingDepRoot = fixture(t);
  for (const [name, content] of files) {
    if (name.startsWith("node_modules/zod/")) continue;
    const file = path.join(missingDepRoot, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  assert.throws(() => programFiles(missingDepRoot), /Missing required production package: node_modules\/zod/);

  fs.appendFileSync(path.join(root, "tray.ps1"), "changed");
  assert.throws(() => programFiles(root), /SHA256 mismatch: tray.ps1/);
});

test("bad runtime checksum stops before writing a package", async (t) => {
  const cache = fixture(t);
  const out = path.join(cache, "out");
  fs.writeFileSync(path.join(cache, "node.exe"), "corrupt");
  await assert.rejects(build(out, cache), /SHA256 mismatch: node.exe/);
  assert.equal(fs.existsSync(out), false);
});

function offlineBuild(t) {
  const cache = fixture(t);
  const out = path.join(cache, "out");
  fs.mkdirSync(out);
  for (const name of ["node", "cloudflared"]) {
    const dep = runtime[name];
    const original = { ...dep };
    t.after(() => Object.assign(dep, original));
    for (const [suffix, key] of [
      [".exe", "sha256"],
      [".LICENSE", "licenseSha256"]
    ]) {
      const file = name + suffix;
      fs.writeFileSync(path.join(cache, file), file);
      dep[key] = hash("sha256", file);
    }
  }
  const dir = path.join(out, `${pkg.name}-${pkg.version}-${runtime.target}-portable`);
  return { out, dir, zip: dir + ".zip", run: () => build(out, cache) };
}

test("blocked ZIP leaves no partial package and the same target can be retried", async (t) => {
  const { out, dir, zip, run } = offlineBuild(t);
  fs.mkdirSync(zip);
  await assert.rejects(run());
  assert.deepEqual(fs.readdirSync(out), [path.basename(zip)]);
  fs.rmdirSync(zip);
  assert.equal(await run(), zip);
  assert.equal(fs.readFileSync(path.join(dir, "runtime/node.exe"), "utf8"), "node.exe");
  assert.deepEqual(fs.readFileSync(dir + ".manifest.json"), fs.readFileSync(path.join(dir, "manifest.json")));
  assert.equal(
    fs.readFileSync(zip + ".sha256", "utf8"),
    hash("sha256", fs.readFileSync(zip)) + "  " + path.basename(zip) + "\n"
  );
  assert.equal(fs.readdirSync(out).length, 4);

  // Offline portable build directory resolves bundled production dependencies directly without npm ci
  const bundledRequire = createRequire(path.join(dir, "package.json"));
  const resolvedSdk = bundledRequire.resolve("@modelcontextprotocol/sdk/server/index.js");
  const resolvedZod = bundledRequire.resolve("zod");
  const relSdk = path.relative(dir, resolvedSdk).replace(/\\/g, "/");
  const relZod = path.relative(dir, resolvedZod).replace(/\\/g, "/");
  assert.ok(relSdk.startsWith("node_modules/@modelcontextprotocol/sdk/"), `unexpected SDK resolution: ${relSdk}`);
  assert.ok(relZod.startsWith("node_modules/zod/"), `unexpected zod resolution: ${relZod}`);
  assert.equal(fs.existsSync(path.join(dir, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js")), true);
});

test("a failed directory publication rolls back only this build and allows retry", async (t) => {
  const { out, dir, zip, run } = offlineBuild(t);
  const other = path.join(out, "previous.zip");
  fs.writeFileSync(other, "previous");
  const originalRename = fs.renameSync;
  const rename = t.mock.method(fs, "renameSync", (source, target) => {
    if (target === dir) throw new Error("injected publish failure");
    return originalRename(source, target);
  });
  await assert.rejects(run(), /injected publish failure/);
  rename.mock.restore();
  assert.deepEqual(fs.readdirSync(out), ["previous.zip"]);
  assert.equal(await run(), zip);
  assert.equal(fs.readFileSync(other, "utf8"), "previous");
});

test("existing package siblings survive a failed publication", async (t) => {
  const { out, dir, zip, run } = offlineBuild(t);
  await run();
  await assert.rejects(run(), { code: "EEXIST" });
  assert.equal(fs.readFileSync(path.join(dir, "runtime/node.exe"), "utf8"), "node.exe");
  fs.rmSync(dir, { recursive: true });
  const siblings = [zip, dir + ".manifest.json", zip + ".sha256"];
  const saved = siblings.map((file) => fs.readFileSync(file));
  fs.writeFileSync(path.join(out, "..", "node.exe"), "new runtime");
  runtime.node.sha256 = hash("sha256", "new runtime");
  await assert.rejects(run(), { code: "EEXIST" });
  assert.deepEqual(
    siblings.map((file) => fs.readFileSync(file)),
    saved
  );
  assert.equal(fs.readdirSync(out).length, 3);
});
