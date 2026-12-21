import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "../src/server.mjs";
import { applyPatch, listBackups, normalizeExpectedHashes, rollbackBackup } from "../src/patch.mjs";
import { PROTOCOL_VERSION } from "../src/tree.mjs";
import { acceptWebSocketUpgrade, connectWebSocket, MiniWebSocket } from "../src/ws.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { openChannel } from "../src/secure-channel.mjs";
import { createRendezvousServer } from "../src/rendezvous.mjs";
import { createUpnpManager } from "../src/upnp.mjs";
import { writeSecretFile } from "../src/secure-file.mjs";
import { createSdk as createCargoSdk } from "../sdks/global/cargo.mjs";
import { createSdk as createGoSdk } from "../sdks/global/go.mjs";
import { createSdk as createNpmSdk } from "../sdks/global/npm.mjs";
import { getProject } from "../src/registry.mjs";
import { createSdk as createPnpmSdk } from "../sdks/global/pnpm.mjs";
import { createSdk as createGitSdk } from "../sdks/global/git.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function fillRecentBackups(base, sourceId) {
  const root = path.join(base, ".bridge-backup", "demo");
  const m = JSON.parse(fs.readFileSync(path.join(root, sourceId, "manifest.json"), "utf8"));
  for (let i = 0; i < 50; i++) {
    const backupId = "other-" + i;
    fs.mkdirSync(path.join(root, backupId));
    fs.writeFileSync(path.join(root, backupId, "manifest.json"), JSON.stringify({
      ...m, backupId, createdAt: "2099-01-01T00:00:00Z", progress: undefined, status: undefined
    }));
  }
}

test("rollback: SQL deletion resembling a diff header stays inside its hunk", t => {
  const { base, cfg, file, read } = rollbackFixture(t);
  fs.writeFileSync(file("test.sql"), "-- https://example.com\n");
  const patch = "--- a/test.sql\n+++ b/test.sql\n@@ -1 +1 @@\n--- https://example.com\n+SELECT 1;\n";
  const applied = applyPatch(base, cfg, { patch });
  assert.deepEqual(applied.files, ["test.sql"]);
  assert.equal(rollbackBackup(base, cfg, applied.backupId).ok, true);
  assert.equal(read("test.sql"), "-- https://example.com\n");
});

function rollbackFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rollback-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  assert.equal(spawnSync("git", ["init"], { cwd: root }).status, 0);
  const cfg = { id: "demo", root, mode: "direct" };
  const file = name => path.join(root, name);
  const read = name => fs.readFileSync(file(name), "utf8");
  fs.writeFileSync(file("a"), "A\n");
  fs.writeFileSync(file("old"), "original\n");
  const patch = "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-A\n+B\n" +
    "--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-original\n" +
    "--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+added\n";
  const result = applyPatch(base, cfg, { patch });
  assert.equal(result.ok, true, result.error);
  const id = result.backupId;
  const dir = path.join(base, ".bridge-backup", cfg.id, id);
  const rollback = confirmation => rollbackBackup(base, cfg, id, confirmation);
  return { base, cfg, file, read, id, dir, rollback };
}

test("rollback: one conflict blocks the batch, including recreated and removed files", t => {
  const { base, cfg, file, read, rollback } = rollbackFixture(t);
  fs.writeFileSync(file("old"), "manual");
  const blocked = rollback();
  assert.deepEqual(blocked.conflicts.map(e => e.path), ["old"]);
  assert.equal(read("a"), "B\n");
  assert.equal(read("new"), "added\n");
  fs.writeFileSync(file("new"), "edited");
  const stale = rollback(blocked.confirmation);
  assert.equal(stale.ok, false);
  assert.equal(read("new"), "edited");
  const result = rollback(stale.confirmation);
  assert.equal(result.ok, true);
  assert.equal(read("a"), "A\n");
  assert.equal(read("old"), "original\n");
  assert.equal(fs.existsSync(file("new")), false);
  assert.equal(rollbackBackup(base, cfg, result.recoveryId).ok, true);
  assert.equal(read("new"), "edited");
  assert.equal(read("old"), "manual");
});

test("rollback: a locally removed addition stops other files even when already absent from the baseline", t => {
  const { file, read, rollback } = rollbackFixture(t);
  fs.unlinkSync(file("new"));
  const blocked = rollback();
  assert.deepEqual(blocked.conflicts.map(e => e.path), ["new"]);
  assert.equal(read("a"), "B\n");
  assert.equal(fs.existsSync(file("old")), false);
  assert.equal(rollback(blocked.confirmation).ok, true);
});

test("rollback: the returned recovery ID selects this edit among similar recovery points", t => {
  const { base, cfg, file, read, rollback } = rollbackFixture(t);
  const first = rollback();
  assert.equal(first.ok, true);
  fs.writeFileSync(file("a"), "later edit");
  fs.writeFileSync(file("new"), "added\n");
  fs.unlinkSync(file("old"));
  const second = rollback(rollback().confirmation);
  assert.equal(second.ok, true);
  const points = listBackups(base).filter(b => b.kind === "recovery");
  assert.equal(points.length, 2);
  assert.deepEqual(points[0].files, points[1].files);
  assert.notEqual(first.recoveryId, second.recoveryId);
  const source = listBackups(base).find(b => b.kind === "patch");
  assert.equal(source.recoveryId, second.recoveryId);
  assert.equal(source.remaining, undefined);
  assert.equal(rollbackBackup(base, cfg, source.recoveryId).ok, true);
  assert.equal(read("a"), "later edit");
});

test("rollback: Windows case variants share one backup entry", { skip: process.platform !== "win32" }, t => {
  const { base, cfg, read } = rollbackFixture(t);
  const patch = "--- a/a\n+++ b/A\n@@ -1 +1 @@\n-B\n+C\n";
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(read("a"), "C\n");
  assert.deepEqual(applied.files, ["A"]);
  assert.equal(rollbackBackup(base, cfg, applied.backupId).ok, true);
  assert.equal(read("a"), "B\n");
});

test("rollback: reject alias reuse, moved and replaced directories", t => {
  const { base, cfg, file, read, rollback } = rollbackFixture(t);
  const original = cfg.root;
  fs.renameSync(original, path.join(base, "moved"));
  cfg.root = path.join(base, "moved");
  assert.throws(() => rollback());
  cfg.root = original;
  fs.mkdirSync(original);
  fs.writeFileSync(file("a"), "B\n");
  assert.throws(() => rollback());
  assert.equal(read("a"), "B\n");
  assert.equal(fs.existsSync(file("old")), false);
});

test("rollback: directory collisions, broken payloads and unsafe manifests leave the batch intact", t => {
  const { base, dir, file, read, rollback } = rollbackFixture(t);
  fs.mkdirSync(file("old"));
  assert.throws(() => rollback());
  assert.equal(read("a"), "B\n");
  fs.rmdirSync(file("old"));
  fs.writeFileSync(path.join(dir, "files", "old"), "damaged");
  assert.throws(() => rollback());
  const manifest = path.join(dir, "manifest.json");
  const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
  for (const status of ["pending", "failed", "legacy", "corrupt"]) {
    m.status = status === "legacy" ? undefined : status;
    fs.writeFileSync(manifest, status === "corrupt" ? "{" : JSON.stringify(m));
    assert.equal(listBackups(base)[0].status, status);
    assert.throws(() => rollback());
    assert.equal(read("a"), "B\n");
    assert.equal(read("new"), "added\n");
  }
});

test("rollback: failed recovery copy stops writes, interrupted restore records progress and retries", t => {
  const { base, cfg, file, read, rollback, id } = rollbackFixture(t);
  const copy = t.mock.method(fs, "copyFileSync", () => { throw new Error("ENOSPC"); });
  assert.throws(() => rollback(), /ENOSPC/);
  copy.mock.restore();
  assert.equal(read("a"), "B\n");
  assert.ok(listBackups(base).some(m => m.status === "failed"));
  const link = fs.linkSync;
  const fault = t.mock.method(fs, "linkSync", (src, dest) => {
    if (dest === file("old")) throw new Error("ENOSPC");
    return link(src, dest);
  });
  fs.writeFileSync(file("a"), "manual");
  const result = rollback(rollback().confirmation);
  fault.mock.restore();
  assert.equal(result.ok, false);
  assert.deepEqual(result.processed, ["a"]);
  fillRecentBackups(base, id);
  assert.deepEqual(listBackups(base).find(m => m.backupId === id).remaining, ["old", "new"]);
  assert.equal(read("a"), "A\n");
  assert.equal(read("new"), "added\n");
  const recoveryPath = path.join(base, ".bridge-backup", "demo", result.recoveryId, "manifest.json");
  const saved = fs.readFileSync(recoveryPath, "utf8");
  const damaged = JSON.parse(saved);
  damaged.entries = damaged.entries.filter(e => e.path !== "a");
  fs.writeFileSync(recoveryPath, JSON.stringify(damaged));
  assert.throws(() => rollbackBackup(base, cfg, result.recoveryId));
  assert.throws(() => rollback());
  assert.equal(fs.existsSync(file("old")), false);
  fs.writeFileSync(recoveryPath, saved);
  const retry = rollback();
  assert.equal(retry.ok, true);
  assert.equal(retry.recoveryId, result.recoveryId);
  assert.equal(read("old"), "original\n");
  assert.equal(fs.existsSync(file("new")), false);
  assert.equal(rollbackBackup(base, cfg, retry.recoveryId).ok, true);
  assert.equal(read("a"), "manual");
});

test("rollback: a failed manifest commit after git writes still allows confirmed recovery", t => {
  const { base, cfg, read } = rollbackFixture(t);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.basename(dest) === "manifest.json" && JSON.parse(fs.readFileSync(src, "utf8")).status === "completed") {
      throw new Error("ENOSPC");
    }
    return rename(src, dest);
  });
  const result = applyPatch(base, cfg, { patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n" });
  fault.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(read("a"), "C\n");
  const blocked = rollbackBackup(base, cfg, result.backupId);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.confirmation);
  assert.equal(rollbackBackup(base, cfg, result.backupId, blocked.confirmation).ok, true);
  assert.equal(read("a"), "B\n");
});

test("rollback: final progress failure retries without replacing the recovery point", t => {
  const { base, rollback, id } = rollbackFixture(t);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.basename(dest) === "manifest.json" && JSON.parse(fs.readFileSync(src, "utf8")).progress?.remaining.length === 0) {
      throw new Error("ENOSPC");
    }
    return rename(src, dest);
  });
  const interrupted = rollback();
  fault.mock.restore();
  assert.equal(interrupted.ok, false);
  const retry = rollback(rollback().confirmation);
  assert.equal(retry.recoveryId, interrupted.recoveryId);
  assert.equal(listBackups(base).find(b => b.backupId === id).remaining, undefined);
});

test("rollback: edit between git write and hashing is never trusted as patch output", t => {
  const { base, cfg, file, read } = rollbackFixture(t);
  const readFile = fs.readFileSync;
  let edited = false;
  const fault = t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file("a") && readFile(name, "utf8") === "C\n") {
      fs.writeFileSync(name, "manual");
      edited = true;
    }
    return readFile(name, ...args);
  });
  const result = applyPatch(base, cfg, { patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n" });
  fault.mock.restore();
  assert.equal(edited, true);
  assert.equal(rollbackBackup(base, cfg, result.backupId).ok, false);
  assert.equal(read("a"), "manual");
});

test("rollback: case-distinct project aliases retain their own listing", t => {
  const { base, cfg } = rollbackFixture(t);
  const second = { ...cfg, id: "Demo", root: path.join(base, "second") };
  fs.mkdirSync(second.root);
  fs.writeFileSync(path.join(second.root, "a"), "B\n");
  const applied = applyPatch(base, second, { patch: "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n" });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(listBackups(base).find(b => b.backupId === applied.backupId).project, "Demo");
  assert.equal(listBackups(base, "demo").length, 1);
});

test("rollback: POSIX colon names round-trip", { skip: process.platform === "win32" }, t => {
  const { base, cfg, file } = rollbackFixture(t);
  const patch = "--- /dev/null\n+++ b/report:2026.txt\n@@ -0,0 +1 @@\n+content\n";
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(rollbackBackup(base, cfg, applied.backupId).ok, true);
  assert.equal(fs.existsSync(file("report:2026.txt")), false);
});

test("rollback: reject a mixed symlink patch before writing ordinary files", t => {
  const { base, cfg, read } = rollbackFixture(t);
  const patch = "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\ndiff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+a\n";
  assert.throws(() => applyPatch(base, cfg, { patch }), /符号链接/);
  assert.equal(read("a"), "B\n");
});

test("rollback: preview honors project Git EOL attributes", t => {
  const { base, cfg, file, read } = rollbackFixture(t);
  fs.writeFileSync(file(".gitattributes"), "*.txt text eol=crlf\n");
  const patch = "--- /dev/null\n+++ b/example.txt\n@@ -0,0 +1 @@\n+content\n";
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(read("example.txt"), "content\r\n");
  assert.equal(rollbackBackup(base, cfg, applied.backupId).ok, true);
});

test("rollback: unprefixed blank context preserves the following creation", t => {
  const { base, cfg, file } = rollbackFixture(t);
  fs.writeFileSync(file("one"), "first\n\nlast\n");
  const patch = "--- a/one\n+++ b/one\n@@ -1,3 +1,3 @@\n-first\n+changed\n\n last\n" +
    "--- /dev/null\n+++ b/two\n@@ -0,0 +1 @@\n+created\n";
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(fs.existsSync(file("two")), true);
  assert.equal(rollbackBackup(base, cfg, applied.backupId).ok, true);
  assert.equal(fs.existsSync(file("two")), false);
});

test("rollback: metadata-only empty file participates in conflict detection and restore", t => {
  const { base, cfg, file, read } = rollbackFixture(t);
  const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n" +
    "diff --git a/empty b/empty\nnew file mode 100644\nindex 0000000..e69de29\n";
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(read("empty"), "");
  fs.writeFileSync(file("empty"), "manual");
  const blocked = rollbackBackup(base, cfg, applied.backupId);
  assert.equal(blocked.ok, false);
  assert.equal(read("a"), "C\n");
  assert.equal(rollbackBackup(base, cfg, applied.backupId, blocked.confirmation).ok, true);
  assert.equal(fs.existsSync(file("empty")), false);
});

test("rollback: Git quoted UTF-8 paths use the decoded filename exactly once", t => {
  const { base, cfg, file, read } = rollbackFixture(t);
  fs.writeFileSync(file("中.txt"), "original\n");
  const patch = '--- "a/\\344\\270\\255.txt"\n+++ "b/\\344\\270\\255.txt"\n@@ -1 +1 @@\n-original\n+edited\n';
  const result = applyPatch(base, cfg, { patch });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.files, ["中.txt"]);
  assert.equal(rollbackBackup(base, cfg, result.backupId).ok, true);
  assert.equal(read("中.txt"), "original\n");
});

test("rollback: distinct Unicode names survive JS case folding collisions", t => {
  const { base, cfg, file } = rollbackFixture(t);
  const names = ["İ.txt", "i\u0307.txt"];
  const patch = names.map(name => "--- /dev/null\n+++ b/" + name + "\n@@ -0,0 +1 @@\n+text\n").join("");
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  assert.deepEqual(applied.files, names);
  assert.equal(rollbackBackup(base, cfg, applied.backupId).ok, true);
  assert.ok(names.every(name => !fs.existsSync(file(name))));
});

test("rollback: reject literal backslashes before applying any file", { skip: process.platform === "win32" }, t => {
  const { base, cfg, read } = rollbackFixture(t);
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n--- /dev/null\n+++ "b/a\\\\b.txt"\n@@ -0,0 +1 @@\n+text\n';
  assert.throws(() => applyPatch(base, cfg, { patch }), /备份路径无效/);
  assert.equal(read("a"), "B\n");
});

test("rollback: preserve an edit made immediately before displacement", t => {
  const { file, read, rollback } = rollbackFixture(t);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === file("a")) fs.writeFileSync(src, "late save");
    return rename(src, dest);
  });
  assert.equal(rollback().ok, false);
  assert.equal(read("a"), "late save");
});

test("rollback: registered subdirectory is the root for all patch stages", t => {
  const { base, cfg, file } = rollbackFixture(t);
  cfg.root = file("pkg");
  fs.mkdirSync(cfg.root);
  const patch = "--- /dev/null\n+++ b/pkg/new.txt\n@@ -0,0 +1 @@\n+content\n";
  const result = applyPatch(base, cfg, { patch });
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(file("pkg/pkg/new.txt")), true);
  assert.equal(rollbackBackup(base, cfg, result.backupId).ok, true);
  assert.equal(fs.existsSync(file("pkg/pkg/new.txt")), false);
  assert.equal(fs.existsSync(file("pkg/new.txt")), false);
});

test("rollback: unsupported links leave every original at its path", t => {
  const { file, read, rollback } = rollbackFixture(t);
  t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); });
  const result = rollback();
  assert.equal(result.ok, false);
  assert.deepEqual(result.processed, []);
  assert.equal(read("a"), "B\n");
  assert.equal(read("new"), "added\n");
  assert.equal(fs.existsSync(file("old")), false);
});

test("rollback: retain bytes written through an open handle during publication", t => {
  const { base, id, file, rollback } = rollbackFixture(t);
  const handle = fs.openSync(file("a"), "r+");
  t.after(() => fs.closeSync(handle));
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (src, dest) => {
    if (dest === file("a")) fs.writeSync(handle, "late save");
    return link(src, dest);
  });
  const result = rollback();
  assert.equal(result.ok, false);
  const source = listBackups(base).find(b => b.backupId === id);
  assert.deepEqual(source.processed, ["a"]);
  const retained = source.retained[0].location;
  assert.ok(result.error.includes(retained));
  assert.equal(fs.readFileSync(path.join(base, retained.slice(5)), "utf8"), "late save");
});

test("rollback: saves through an old descriptor remain accessible after success", t => {
  const { base, file, rollback } = rollbackFixture(t);
  const handle = fs.openSync(file("a"), "r+");
  t.after(() => fs.closeSync(handle));
  const result = rollback();
  assert.equal(result.ok, true);
  fs.writeSync(handle, "post-return save");
  const point = listBackups(base).find(b => b.backupId === result.recoveryId);
  const location = point.retained.find(r => r.path === "a").location;
  assert.equal(fs.readFileSync(path.join(base, location.slice(5)), "utf8"), "post-return save");
});

test("rollback: retry treats a processed file edited back to patch output as a conflict", t => {
  const { file, read, rollback } = rollbackFixture(t);
  const link = fs.linkSync;
  const fault = t.mock.method(fs, "linkSync", (a, b) => {
    if (b === file("old")) throw new Error("ENOSPC");
    link(a, b);
  });
  assert.deepEqual(rollback().processed, ["a"]);
  fault.mock.restore();
  fs.writeFileSync(file("a"), "B\n");
  assert.equal(rollback().conflicts[0].path, "a");
  assert.equal(read("a"), "B\n");
  assert.equal(fs.existsSync(file("old")), false);
});

for (const moved of [false, true]) {
  test("rollback: interruption at rename, moved=" + moved, t => {
    const { base, cfg, file, read, rollback } = rollbackFixture(t);
    fs.writeFileSync(file("a"), "manual");
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, "renameSync", (a, b) => {
      if (a !== file("a")) return rename(a, b);
      if (moved) rename(a, b);
      throw new Error("interrupted");
    });
    const failure = rollback(rollback().confirmation);
    fault.mock.restore();
    assert.equal(failure.ok, false);
    if (!moved) {
      assert.equal(read("a"), "manual");
      assert.equal(failure.retained, undefined);
      assert.ok(listBackups(base).every(b => !b.retained));
    }
    const retry = rollback(rollback().confirmation);
    assert.equal(retry.ok, true);
    assert.equal(retry.recoveryId, failure.recoveryId);
    assert.equal(rollbackBackup(base, cfg, retry.recoveryId).ok, true);
    assert.equal(read("a"), "manual");
  });
}

test("rollback: a mounted second directory rejects the batch before displacing the first file", t => {
  const { base, cfg, file, read } = rollbackFixture(t);
  fs.mkdirSync(file("mounted"));
  fs.writeFileSync(file("mounted/b"), "B\n");
  const patch = ["a", "mounted/b"].map(p => "--- a/" + p + "\n+++ b/" + p + "\n@@ -1 +1 @@\n-B\n+C\n").join("");
  const applied = applyPatch(base, cfg, { patch });
  assert.equal(applied.ok, true, applied.error);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.dirname(src) === file("mounted") && path.dirname(dest) !== file("mounted")) {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    }
    return rename(src, dest);
  });
  const result = rollbackBackup(base, cfg, applied.backupId);
  assert.equal(result.ok, false);
  assert.deepEqual(result.processed, []);
  assert.equal(read("a"), "C\n");
  assert.equal(read("mounted/b"), "C\n");
  assert.match(result.error, /跨卷/);
});

function initTempGitRepo(dir, { largeFile = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.log\n", "utf8");
  fs.writeFileSync(path.join(dir, "ignored.log"), "should not appear\n", "utf8");
  fs.writeFileSync(path.join(dir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.js"), "export const answer = 41;\n", "utf8");
  fs.writeFileSync(path.join(dir, "sample.py"), "def add(a, b):\n    return a + b\n", "utf8");
  if (largeFile) {
    fs.writeFileSync(path.join(dir, "large.txt"), "AstraGeminiLine-0123456789\n".repeat(600), "utf8");
  }
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "demo-repo", scripts: { test: "node -e \"console.log('ALL_TESTS_OK')\"" } }, null, 2),
    "utf8"
  );
  spawnSync("git", ["add", "."], { cwd: dir });
  spawnSync("git", ["commit", "-m", "initial"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "draft.txt"), "uncommitted draft\n", "utf8");
}

function makeTempBridgeRoot(tmpBase, name) {
  const dir = path.join(tmpBase, name);
  fs.cpSync(path.join(REPO_ROOT, "sdks"), path.join(dir, "sdks"), { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "src"), path.join(dir, "src"), "junction");
  return dir;
}

async function rpc(baseUrl, token, method, params = {}, signal) {
  const res = await fetch(`${baseUrl}/mcp`, {
    signal,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return { status: res.status, body: await res.json() };
}

function rawGzipPost(port, token, payloadObj) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payloadObj), "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Encoding": "gzip",
          Authorization: `Bearer ${token}`,
          "Content-Length": body.length
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = res.headers["content-encoding"] || "";
          const decoded = enc === "gzip" ? zlib.gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8");
          resolve({ status: res.statusCode, encoding: enc, wireBytes: rawBuf.length, json: JSON.parse(decoded) });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return false;
}

test("Astra Gemini single-node: GUI firewall, SDK hot toggles, 9 dev SDKs, snapshot, patch+rollback", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-single-"));
  const demoRepo = path.join(tmpBase, "demo-repo");
  const roRepo = path.join(tmpBase, "ro-repo");
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge-root");

  initTempGitRepo(demoRepo);
  initTempGitRepo(roRepo);

  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(
    projectsConfig,
    JSON.stringify(
      {
        demo: { root: demoRepo, mode: "direct", sdks: ["git", "pnpm", "npm", "python", "http", "fs_read", "worktree"] },
        readonlyDemo: { root: roRepo, mode: "readonly", sdks: ["git"] }
      },
      null,
      2
    ),
    "utf8"
  );

  const token = "test-secret-token-v1";
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "local-pc",
    authMode: "bearer",
    authToken: token
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.version, "0.1.0");

    assert.equal((await fetch(`${baseUrl}/ui`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/ui`, { headers: { "cf-connecting-ip": "1.2.3.4" } })).status, 403);
    assert.equal((await rpc(baseUrl, "", "tools/list")).status, 401);

    await fetch(`${baseUrl}/api/sdks/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": token },
      body: JSON.stringify({ name: "worktree", enabled: true })
    });

    const validPatch = "--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-export const answer = 41;\n+export const answer = 42;\n";
    const applied = (await rpc(baseUrl, token, "tools/call", { name: "apply_patch", arguments: { project: "demo", patch: validPatch } }))
      .body.result.structuredContent;
    assert.equal(applied.ok, true);

    const verifyRes = (await rpc(baseUrl, token, "tools/call", {
      name: "exec_verify",
      arguments: {
        project: "demo",
        script: `
          const br = await sdk.git.branches();
          const npmRes = await sdk.npm.run("test");
          const pyCheck = await sdk.python.compileCheck("sample.py");
          const localHealth = await sdk.http.request("http://127.0.0.1:${port}/health");
          let ssrfBlocked = false;
          try { await sdk.http.request("https://example.com"); } catch { ssrfBlocked = true; }
          const grepHit = await sdk.fs_read.grep("answer = 42");
          const envBlocked = (await sdk.fs_read.tail(".env")).ok === false;
          const wt = await sdk.worktree.create("iso1");
          const wtRm = await sdk.worktree.remove("iso1");
          return { ok: br.ok && npmRes.ok && pyCheck.ok && localHealth.ok && ssrfBlocked && grepHit.count === 1 && envBlocked && wt.ok && wtRm.ok };
        `
      }
    })).body.result.structuredContent;
    assert.equal(verifyRes.ok, true, verifyRes.error);
    assert.equal(verifyRes.result.ok, true);

    const rollback = (backupId, confirmation) => fetch(`${baseUrl}/api/backups/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": token },
      body: JSON.stringify({ project: "demo", backupId, confirmation })
    }).then((r) => r.json());
    const file = path.join(demoRepo, "app.js");
    fs.writeFileSync(file, "manual edit");
    const conflict = await rollback(applied.backupId);
    assert.equal(fs.readFileSync(file, "utf8"), "manual edit");
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflicts[0].expected, applied.postHashes["app.js"]);
    fs.writeFileSync(file, "newer edit");
    const stale = await rollback(applied.backupId, conflict.confirmation);
    assert.equal(stale.ok, false);
    assert.equal(fs.readFileSync(file, "utf8"), "newer edit");
    const restored = await rollback(applied.backupId, stale.confirmation);
    assert.equal(restored.ok, true);
    assert.match(fs.readFileSync(file, "utf8"), /answer = 41/);
    fillRecentBackups(bridgeState, applied.backupId);
    assert.equal(listBackups(bridgeState).some(b => b.backupId === restored.recoveryId), false);
    const lookup = backupId => fetch(baseUrl + "/api/backups/recovery", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Astra-Admin": token },
      body: JSON.stringify({ project: "demo", backupId })
    }).then(r => r.json());
    const { point } = await lookup(restored.recoveryId);
    assert.equal(point.project, "demo");
    assert.equal(point.backupId, restored.recoveryId);
    assert.deepEqual(point.files, ["app.js"]);
    assert.equal((await lookup("missing")).ok, false);
    assert.equal((await lookup(applied.backupId)).ok, false);
    assert.equal((await rollback(point.backupId)).ok, true);
    assert.equal(fs.readFileSync(file, "utf8"), "newer edit");
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini integrity & traffic: knownHashes (SHA-256/MD5), deleted, bundleSha256, patchSha256, optimistic lock, HTTP gzip", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-integrity-"));
  const repo = path.join(tmpBase, "repo");
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  initTempGitRepo(repo, { largeFile: true });

  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(projectsConfig, JSON.stringify({ demo: { root: repo, mode: "direct", sdks: ["git"] } }), "utf8");

  const token = "tok-v1";
  const server = createBridgeServer({ bridgeRoot: bridgeState, projectsConfigPath: projectsConfig, nodeId: "pc", authMode: "bearer", authToken: token });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const gzRes = await rawGzipPost(port, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pull_snapshot", arguments: { project: "demo" } }
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.encoding, "gzip");
    const snap1 = gzRes.json.result.structuredContent;
    assert.ok(snap1.bundleSha256 && snap1.bundleSha256.length === 64);
    assert.ok(gzRes.wireBytes < snap1.totalBytes / 3);

    const knownHashes = { "ghost/removed.js": "0".repeat(64) };
    for (const f of snap1.files) {
      if (f.path === "app.js") {
        knownHashes[f.path] = crypto.createHash("md5").update(f.content, "utf8").digest("hex");
      } else {
        knownHashes[f.path] = f.sha256;
      }
    }

    const snap2 = (await rpc(baseUrl, token, "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "demo", knownHashes }
    })).body.result.structuredContent;
    assert.equal(snap2.changedCount, 0);
    assert.equal(snap2.totalBytes, 0);
    assert.equal(snap2.unchangedCount, snap1.fileCount);
    assert.deepEqual(snap2.deleted, ["ghost/removed.js"]);
    assert.equal(snap2.bundleSha256, snap1.bundleSha256);

    const patch = "--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-export const answer = 41;\n+export const answer = 55;\n";
    const realPatchSha = crypto.createHash("sha256").update(patch, "utf8").digest("hex");

    const badShaRes = (await rpc(baseUrl, token, "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch, patchSha256: "f".repeat(64) }
    })).body.result.structuredContent;
    assert.equal(badShaRes.ok, false);
    assert.match(badShaRes.error, /integrity check failed/i);

    const badLockRes = (await rpc(baseUrl, token, "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch, patchSha256: realPatchSha, expectedHashes: { "app.js": "0".repeat(64) } }
    })).body.result.structuredContent;
    assert.equal(badLockRes.ok, false);
    assert.match(badLockRes.error, /Optimistic lock failed/i);

    const appFile = snap1.files.find((f) => f.path === "app.js");
    const okPatchRes = (await rpc(baseUrl, token, "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch, patchSha256: realPatchSha, expectedHashes: { "app.js": appFile.sha256 } }
    })).body.result.structuredContent;
    assert.equal(okPatchRes.ok, true);
    assert.equal(okPatchRes.patchSha256, realPatchSha);
    assert.equal(okPatchRes.postHashes["app.js"], crypto.createHash("sha256").update("export const answer = 55;\n", "utf8").digest("hex"));
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini exec_verify sandbox: permission model blocks escapes, sdk calls still work", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-sandbox-"));
  const demoRepo = path.join(tmpBase, "demo-repo");
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge-root");
  initTempGitRepo(demoRepo);

  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(
    projectsConfig,
    JSON.stringify({ demo: { root: demoRepo, mode: "direct", sdks: ["git"] } }),
    "utf8"
  );

  const token = "sandbox-tok";
  const server = createBridgeServer({ bridgeRoot: bridgeState, projectsConfigPath: projectsConfig, nodeId: "sb", authMode: "bearer", authToken: token });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const outsideFile = path.join(REPO_ROOT, "package.json");

  try {
    const fsEscape = (await rpc(baseUrl, token, "tools/call", {
      name: "exec_verify",
      arguments: {
        project: "demo",
        script: `
          const p = setTimeout.constructor("return process")();
          try { p.getBuiltinModule("fs").readFileSync(${JSON.stringify(outsideFile)}); return "fs-open"; }
          catch (e) { return e.code || e.name; }
        `
      }
    })).body.result.structuredContent;
    assert.equal(fsEscape.ok, true, fsEscape.error);
    assert.equal(fsEscape.result, "ERR_ACCESS_DENIED");

    const spawnEscape = (await rpc(baseUrl, token, "tools/call", {
      name: "exec_verify",
      arguments: {
        project: "demo",
        script: `
          const p = sdk.git.branches.constructor("return process")();
          try { p.getBuiltinModule("child_process").execSync("echo hi"); return "spawned"; }
          catch (e) { return e.code || e.name; }
        `
      }
    })).body.result.structuredContent;
    assert.equal(spawnEscape.ok, true, spawnEscape.error);
    assert.equal(spawnEscape.result, "ERR_ACCESS_DENIED");

    const vmEscape = (await rpc(baseUrl, token, "tools/call", {
      name: "exec_verify",
      arguments: {
        project: "demo",
        script: `
          try { const p = Object.constructor("return process")(); return typeof p; }
          catch (e) { return e.name; }
        `
      }
    })).body.result.structuredContent;
    assert.equal(vmEscape.ok, true, vmEscape.error);
    assert.equal(vmEscape.result, "ReferenceError");

    const sdkOk = (await rpc(baseUrl, token, "tools/call", {
      name: "exec_verify",
      arguments: {
        project: "demo",
        script: `
          const st = await sdk.git.status();
          let badCall = "";
          try { await sdk.git.nonexistent(); } catch (e) { badCall = e.constructor.name; }
          return { statusOk: st.ok, badCall };
        `
      }
    })).body.result.structuredContent;
    assert.equal(sdkOk.ok, true, sdkOk.error);
    assert.equal(sdkOk.result.statusOk, true);
    assert.equal(sdkOk.result.badCall, "TypeError");
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

for (const fault of ["before send", "after send", "before reply"]) {
  test(`direct write fault ${fault}`, async t => {
    const sent = fault !== "before send";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astra-direct-write-"));
    const rootDir = path.join(dir, "root");
    const leafDir = path.join(dir, "leaf");
    const sdkDir = path.join(leafDir, "sdks", "global");
    fs.mkdirSync(rootDir);
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(leafDir, "projects.json"), JSON.stringify({
      demo: { root: dir, mode: "direct", sdks: ["probe"] }
    }));
    fs.writeFileSync(path.join(sdkDir, "probe.mjs"), `import fs from "node:fs";
      export const createSdk = () => ({ write() { fs.appendFileSync("effects", "x"); } });`);
    const root = createBridgeServer({ bridgeRoot: rootDir, nodeId: "root", authMode: "bearer", authToken: "client", joinToken: "join" });
    await listenOn(root);
    const candidates = [];
    const leaf = createBridgeServer({ bridgeRoot: leafDir, nodeId: "leaf", authMode: "bearer", authToken: "leaf",
      directCandidates: candidates, upstream: { enabled: true, url: `ws://127.0.0.1:${root.address().port}/ws/tree`, token: "join" } });
    await listenOn(leaf);
    candidates.push(`ws://127.0.0.1:${leaf.address().port}/ws/direct`);
    t.after(async () => {
      await Promise.all([leaf, root].map(server => new Promise(resolve => server.close(resolve))));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const url = `http://127.0.0.1:${root.address().port}`;
    assert.ok(await waitUntil(async () => JSON.stringify((await rpc(url, "client", "tools/call", {
      name: "list_projects", arguments: {}
    })).body).includes("leaf/demo")));
    const send = MiniWebSocket.prototype.sendJson;
    let injected = false;
    t.mock.method(MiniWebSocket.prototype, "sendJson", function (frame) {
      if (fault === "before reply" && !injected && frame.type === "rpc/response" && !this.isClient) {
        injected = true;
        this.close();
        return;
      }
      if (fault !== "before reply" && !injected && frame.type === "rpc/call" && frame.tool === "exec_verify" && this.isClient) {
        injected = true;
        if (sent) send.call(this, frame);
        throw new Error("injected transport failure");
      }
      return send.call(this, frame);
    });
    const reply = await rpc(url, "client", "tools/call", {
      name: "exec_verify", arguments: { project: "leaf/demo", script: "await sdk.probe.write()" }
    });
    assert.ok(injected);
    const effects = path.join(dir, "effects");
    assert.ok(await waitUntil(() => fs.existsSync(effects)));
    const barrier = await rpc(`http://127.0.0.1:${leaf.address().port}`, "leaf", "tools/call", {
      name: "list_sdks", arguments: { project: "demo" }
    });
    assert.equal(barrier.body.result.isError, false);
    assert.equal(fs.readFileSync(effects, "utf8"), "x");
    assert.equal(reply.body.result.isError, sent);
    if (sent) assert.match(reply.body.result.content[0].text, /结果未确认/);
    assert.equal(root.tree.getTreeStatus().directStats.relayCalls, sent ? 0 : 1);
  });
}

test("Astra Gemini 3-tier Direct-First Tunnel Upgrade (>10KB WS gzip payload) + Ticket Security", async t => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-direct-"));
  const leafRepo = path.join(tmpBase, "leaf-repo");
  initTempGitRepo(leafRepo, { largeFile: true });

  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const branchDir = makeTempBridgeRoot(tmpBase, "branch");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");

  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(branchDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(leafDir, "projects.json"),
    JSON.stringify({ "leaf-app": { root: leafRepo, mode: "direct", sdks: ["git", "npm", "fs_read"] } }, null, 2),
    "utf8"
  );

  const rootServer = createBridgeServer({ bridgeRoot: rootDir, nodeId: "root", authMode: "bearer", authToken: "r-tok", joinToken: "r-join" });
  await new Promise((r) => rootServer.listen(0, "127.0.0.1", r));
  const rootPort = rootServer.address().port;
  const rootUrl = `http://127.0.0.1:${rootPort}`;

  const branchServer = createBridgeServer({
    bridgeRoot: branchDir,
    nodeId: "branch",
    authMode: "bearer",
    authToken: "b-tok",
    joinToken: "b-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "r-join" }
  });
  await new Promise((r) => branchServer.listen(0, "127.0.0.1", r));
  const branchPort = branchServer.address().port;

  const leafCandidates = [];
  const leafServer = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    authMode: "bearer",
    authToken: "l-tok",
    joinToken: "l-join",
    directCandidates: leafCandidates,
    upstream: { enabled: true, url: `ws://127.0.0.1:${branchPort}/ws/tree`, token: "b-join" }
  });
  await new Promise((r) => leafServer.listen(0, "127.0.0.1", r));
  const leafPort = leafServer.address().port;
  leafCandidates.push(`ws://127.0.0.1:${leafPort}/ws/direct`);

  try {
    await assert.rejects(
      () => connectWebSocket(`ws://127.0.0.1:${leafPort}/ws/direct`, { headers: { "X-Astra-Ticket": "fake" } }),
      /401/
    );

    const propagated = await waitUntil(async () => {
      const res = await rpc(rootUrl, "r-tok", "tools/call", { name: "list_projects", arguments: {} });
      return (JSON.parse(res.body.result.content[0].text) || []).some((p) => p.project === "branch/leaf/leaf-app" && p.online);
    });
    assert.equal(propagated, true);

    const snap = (await rpc(rootUrl, "r-tok", "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "branch/leaf/leaf-app" }
    })).body.result.structuredContent;
    const large = snap.files.find((f) => f.path === "large.txt");
    assert.ok(large && large.bytes > 10000);

    const status = rootServer.tree.getTreeStatus();
    assert.equal(status.directTunnels.length, 1);
    assert.equal(status.directStats.directCalls, 1);
    assert.equal(status.directStats.relayCalls, 0);

    await t.test("direct queue timeout never replays a write through the relay", async () => {
      const probe = path.join(leafDir, "sdks", "projects", "leaf-app");
      fs.mkdirSync(probe, { recursive: true });
      fs.writeFileSync(path.join(probe, "npm.mjs"),
        `import fs from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        export function createSdk() {
          return {
            async hold() { fs.writeFileSync("busy", ""); await delay(5500); },
            write() { fs.writeFileSync("replayed", ""); }
          };
        }`);
      const busy = rpc(`http://127.0.0.1:${leafPort}`, "l-tok", "tools/call", {
        name: "exec_verify", arguments: { project: "leaf-app", script: "await sdk.npm.hold()" }
      });
      assert.ok(await waitUntil(() => fs.existsSync(path.join(leafRepo, "busy"))));
      const controller = new AbortController();
      const write = { name: "exec_verify", arguments: { project: "branch/leaf/leaf-app", script: "await sdk.npm.write()" } };
      const reply = await rpc(rootUrl, "r-tok", "tools/call", write);
      const cancelled = rpc(rootUrl, "r-tok", "tools/call", write, controller.signal);
      assert.ok(await waitUntil(() => rootServer.tree.getTreeStatus().directStats.directCalls === 3));
      controller.abort();
      await assert.rejects(cancelled, { name: "AbortError" });
      assert.equal((await busy).body.result.isError, false);
      const drained = await rpc(rootUrl, "r-tok", "tools/call", {
        name: "list_sdks", arguments: { project: "branch/leaf/leaf-app" }
      });
      assert.equal(drained.body.result.isError, false);
      assert.equal(fs.existsSync(path.join(leafRepo, "replayed")), false);
      assert.equal(reply.body.result.isError, true);
      assert.match(reply.body.result.content[0].text, /timeout/i);
      const after = rootServer.tree.getTreeStatus();
      assert.equal(after.directStats.directCalls, 4);
      assert.equal(after.directStats.relayCalls, 0);
      assert.equal(after.directStats.directFallbacks, 0);
      assert.equal(after.directTunnels.length, 1);
    });
  } finally {
    leafServer.close();
    branchServer.close();
    rootServer.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini 3-tier Automatic Relay Fallback and queued write cancellation after HTTP disconnect", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-fallback-"));
  const leafRepo = path.join(tmpBase, "leaf-repo");
  initTempGitRepo(leafRepo, { largeFile: true });

  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const branchDir = makeTempBridgeRoot(tmpBase, "branch");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");

  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(branchDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(leafDir, "projects.json"),
    JSON.stringify({ "leaf-app": { root: leafRepo, mode: "direct", sdks: ["fs_read"] } }, null, 2),
    "utf8"
  );

  const rootServer = createBridgeServer({
    bridgeRoot: rootDir,
    nodeId: "root",
    authMode: "bearer",
    authToken: "r-tok",
    joinToken: "r-join",
    directTimeoutMs: 400
  });
  await new Promise((r) => rootServer.listen(0, "127.0.0.1", r));
  const rootPort = rootServer.address().port;
  const rootUrl = `http://127.0.0.1:${rootPort}`;

  const branchServer = createBridgeServer({
    bridgeRoot: branchDir,
    nodeId: "branch",
    authMode: "bearer",
    authToken: "b-tok",
    joinToken: "b-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "r-join" }
  });
  await new Promise((r) => branchServer.listen(0, "127.0.0.1", r));
  const branchPort = branchServer.address().port;

  const leafServer = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    authMode: "bearer",
    authToken: "l-tok",
    joinToken: "l-join",
    directCandidates: ["ws://127.0.0.1:1/ws/direct"],
    upstream: { enabled: true, url: `ws://127.0.0.1:${branchPort}/ws/tree`, token: "b-join" }
  });
  await new Promise((r) => leafServer.listen(0, "127.0.0.1", r));

  try {
    const propagated = await waitUntil(async () => {
      const res = await rpc(rootUrl, "r-tok", "tools/call", { name: "list_projects", arguments: {} });
      return (JSON.parse(res.body.result.content[0].text) || []).some((p) => p.project === "branch/leaf/leaf-app" && p.online);
    });
    assert.equal(propagated, true);

    const snap = (await rpc(rootUrl, "r-tok", "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "branch/leaf/leaf-app" }
    })).body.result.structuredContent;
    assert.ok(snap.files.some((f) => f.path === "large.txt"));

    const status = rootServer.tree.getTreeStatus();
    assert.equal(status.directTunnels.length, 0);
    assert.equal(status.directStats.directFallbacks, 1);
    assert.equal(status.directStats.relayCalls, 1);

    const probe = path.join(leafDir, "sdks", "projects", "leaf-app");
    fs.mkdirSync(probe, { recursive: true });
    fs.writeFileSync(path.join(probe, "fs_read.mjs"), `
      import fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      export function createSdk() {
        return {
          async hold() {
            fs.writeFileSync("busy", "");
            while (!fs.existsSync("release")) await delay(10);
          },
          write(value) { fs.appendFileSync("effects", value); }
        };
      }`);
    const leafUrl = `http://127.0.0.1:${leafServer.address().port}`;
    const busy = rpc(leafUrl, "l-tok", "tools/call", {
      name: "exec_verify", arguments: { project: "leaf-app", script: "await sdk.fs_read.hold()", timeoutMs: 8000 }
    });
    try {
      assert.ok(await waitUntil(() => fs.existsSync(path.join(leafRepo, "busy"))));
      const controller = new AbortController();
      const request = rpc(rootUrl, "r-tok", "tools/call", {
        name: "exec_verify", arguments: { project: "branch/leaf/leaf-app", script: 'await sdk.fs_read.write("cancelled")' }
      }, controller.signal);
      assert.ok(await waitUntil(() => branchServer.tree.getTreeStatus().directStats.relayCalls === 2));
      controller.abort();
      await assert.rejects(request, { name: "AbortError" });
      await new Promise(resolve => setTimeout(resolve, 150));
    } finally {
      fs.writeFileSync(path.join(leafRepo, "release"), "");
      assert.equal((await busy).body.result.isError, false);
    }
    const next = await rpc(rootUrl, "r-tok", "tools/call", {
      name: "exec_verify", arguments: { project: "branch/leaf/leaf-app", script: 'await sdk.fs_read.write("next")' }
    });
    assert.equal(next.body.result.isError, false);
    assert.equal(fs.readFileSync(path.join(leafRepo, "effects"), "utf8"), "next");
  } finally {
    leafServer.close();
    branchServer.close();
    rootServer.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini token split: join token vs client token isolation", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-tokens-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "n1",
    authMode: "bearer",
    authToken: "client-tok",
    joinToken: "join-tok"
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer join-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    assert.equal(mcpRes.status, 401);
    const wwwAuth = mcpRes.headers.get("www-authenticate") || "";
    assert.equal(wwwAuth, `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp"`);

    await assert.rejects(
      () => connectWebSocket(`ws://127.0.0.1:${port}/ws/tree`, { headers: { Authorization: "Bearer client-tok" } }),
      /401/
    );

    const ws = await connectWebSocket(`ws://127.0.0.1:${port}/ws/tree`, {
      headers: { Authorization: "Bearer join-tok" }
    });
    ws.close(1000);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini nodeId TOFU binding: hijack rejected, admin reset allows re-bind", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-tofu-"));
  const kidRepo = path.join(tmpBase, "kid-repo");
  initTempGitRepo(kidRepo);
  const parentDir = makeTempBridgeRoot(tmpBase, "parent");
  const childDir = makeTempBridgeRoot(tmpBase, "child");
  fs.writeFileSync(path.join(parentDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(childDir, "projects.json"),
    JSON.stringify({ "kid-app": { root: kidRepo, mode: "direct", sdks: ["git"] } }),
    "utf8"
  );

  const parent = createBridgeServer({
    bridgeRoot: parentDir,
    nodeId: "parent",
    authMode: "bearer",
    authToken: "p-tok",
    joinToken: "p-join"
  });
  await new Promise((r) => parent.listen(0, "127.0.0.1", r));
  const parentPort = parent.address().port;
  const parentUrl = `http://127.0.0.1:${parentPort}`;

  const child = createBridgeServer({
    bridgeRoot: childDir,
    nodeId: "kid",
    authMode: "bearer",
    authToken: "k-tok",
    joinToken: "k-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${parentPort}/ws/tree`, token: "p-join" }
  });
  await new Promise((r) => child.listen(0, "127.0.0.1", r));

  const kidOnline = () =>
    (parent.tree.getTreeStatus().children || []).some((c) => c.nodeId === "kid" && c.online);

  try {
    assert.equal(await waitUntil(kidOnline), true);

    const evil = await connectWebSocket(`ws://127.0.0.1:${parentPort}/ws/tree`, {
      headers: { Authorization: "Bearer p-join" }
    });
    const closeCode = await new Promise((resolve) => {
      evil.on("close", (code) => resolve(code));
      evil.sendJson({ type: "node/register", nodeId: "kid", nodeSecret: "f".repeat(64), protocolVersion: PROTOCOL_VERSION, projects: [] });
    });
    assert.equal(closeCode, 1008);
    assert.equal(kidOnline(), true);

    const snap = (await rpc(parentUrl, "p-tok", "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "kid/kid-app" }
    })).body.result.structuredContent;
    assert.ok(snap.files.some((f) => f.path === "app.js"));

    const del = await fetch(`${parentUrl}/api/tree/children/kid`, {
      method: "DELETE",
      headers: { "X-Astra-Admin": "p-tok" }
    }).then((r) => r.json());
    assert.equal(del.ok, true);
    assert.equal(await waitUntil(kidOnline, 6000), true);
  } finally {
    child.close();
    parent.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini MCP auth: Bearer works, unauthenticated /mcp advertises resource_metadata, well-known metadata served", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mcpauth-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "n1",
    authMode: "bearer",
    authToken: "client-tok",
    joinToken: "join-tok"
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const expectedChallenge = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`;
    for (const reqPath of ["/mcp", "/mcp/"]) {
      const unauth = await fetch(`${base}${reqPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
      });
      assert.equal(unauth.status, 401, reqPath);
      assert.equal(unauth.headers.get("www-authenticate"), expectedChallenge, reqPath);
      await unauth.text();
    }

    for (const p of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/openid-configuration"
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `${p} should be 200, got ${r.status}`);
      const json = await r.json();
      if (json.resource) assert.equal(json.resource, `${base}/mcp`);
      else assert.equal(json.issuer, base);
    }

    const ok = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer client-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result.serverInfo.name, "astra-gemini");
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Gemini schema & protocol hygiene: version negotiation, instructions, explicit object schemas, array structuredContent omission", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-gemini-schema-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "schema",
    authMode: "bearer",
    authToken: "schema-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const init = await rpc(base, "schema-tok", "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.equal(init.body.result.serverInfo.name, "astra-gemini");
    assert.match(init.body.result.instructions, /list_projects/);
    assert.match(init.body.result.instructions, /apply_patch/);

    const initFallback = await rpc(base, "schema-tok", "initialize", { protocolVersion: "1999-01-01" });
    assert.equal(initFallback.body.result.protocolVersion, "2025-03-26");
    const initLegacy = await rpc(base, "schema-tok", "initialize", { protocolVersion: "2024-11-05" });
    assert.equal(initLegacy.body.result.protocolVersion, "2025-03-26");

    const postMcp = (payload, extraHeaders = {}) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer schema-tok", ...extraHeaders },
        body: JSON.stringify(payload)
      });
    const badVersion = await postMcp(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { "MCP-Protocol-Version": "1999-01-01" }
    );
    assert.equal(badVersion.status, 400);
    const badVersionBody = await badVersion.json();
    assert.equal(badVersionBody.error.code, -32600);
    assert.match(badVersionBody.error.message, /Unsupported MCP-Protocol-Version: 1999-01-01/);

    const goodVersion = await postMcp(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { "MCP-Protocol-Version": "2025-06-18" }
    );
    assert.equal(goodVersion.status, 200);
    assert.equal((await goodVersion.json()).result.tools.length, 5);

    const badNotifVersion = await postMcp(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "MCP-Protocol-Version": "1999-01-01" }
    );
    assert.equal(badNotifVersion.status, 400);
    assert.equal((await badNotifVersion.json()).error.code, -32600);

    const initBadHeader = await postMcp(
      { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { "MCP-Protocol-Version": "1999-01-01" }
    );
    assert.equal(initBadHeader.status, 200);
    assert.equal((await initBadHeader.json()).result.protocolVersion, "2025-06-18");

    const listed = await rpc(base, "schema-tok", "tools/list");
    assert.equal(listed.status, 200);
    const tools = listed.body.result.tools || [];
    assert.equal(tools.length, 5);
    const execVerify = tools.find((tool) => tool.name === "exec_verify");
    assert.equal(execVerify.annotations.destructiveHint, true);
    assert.equal(execVerify.annotations.openWorldHint, true);
    const problems = [];
    const walk = (node, at) => {
      if (Array.isArray(node)) {
        node.forEach((item, i) => walk(item, `${at}[${i}]`));
        return;
      }
      if (!node || typeof node !== "object") return;
      if (node.type === "object" && !Object.prototype.hasOwnProperty.call(node, "properties")) {
        problems.push(`${at}: bare object`);
      }
      for (const key of ["$ref", "$defs"]) {
        if (Object.prototype.hasOwnProperty.call(node, key)) problems.push(`${at}: ${key}`);
      }
      for (const [k, v] of Object.entries(node)) walk(v, `${at}.${k}`);
    };
    for (const tool of tools) walk(tool.inputSchema, tool.name);
    assert.deepEqual(problems, []);

    const projects = await rpc(base, "schema-tok", "tools/call", { name: "list_projects", arguments: {} });
    assert.equal(projects.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(projects.body.result, "structuredContent"), false);
    assert.equal(Array.isArray(JSON.parse(projects.body.result.content[0].text)), true);

    const notif = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer schema-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    });
    assert.equal(notif.status, 202);
    assert.equal(notif.headers.get("content-length"), "0");
    assert.equal(await notif.text(), "");
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Gemini dual-format hashes: array/JSON-string knownHashes and expectedHashes optimistic locks", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-dualhash-"));
  const repo = path.join(tmpBase, "repo");
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  initTempGitRepo(repo);

  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(projectsConfig, JSON.stringify({ demo: { root: repo, mode: "direct", sdks: ["git"] } }), "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "dual",
    authMode: "bearer",
    authToken: "dual-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const snap0 = (await rpc(base, "dual-tok", "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "demo", includeContent: false }
    })).body.result.structuredContent;
    const entries = snap0.files.map((f) => ({ path: f.path, hash: f.sha256 }));
    entries.push({ path: "ghost/removed.js", hash: "0".repeat(64) });

    for (const knownHashes of [entries, JSON.stringify(entries)]) {
      const snap = (await rpc(base, "dual-tok", "tools/call", {
        name: "pull_snapshot",
        arguments: { project: "demo", includeContent: false, knownHashes }
      })).body.result.structuredContent;
      assert.equal(snap.changedCount, 0);
      assert.equal(snap.unchangedCount, snap0.fileCount);
      assert.deepEqual(snap.deleted, ["ghost/removed.js"]);
    }

    const appSha = entries.find((e) => e.path === "app.js").hash;
    const createPatch = "--- /dev/null\n+++ b/new.js\n@@ -0,0 +1 @@\n+export const created = 1;\n";
    const lockEntries = [
      { path: "new.js", exists: false },
      { path: "app.js", hash: appSha }
    ];
    for (const expectedHashes of [lockEntries, JSON.stringify(lockEntries)]) {
      const okLock = (await rpc(base, "dual-tok", "tools/call", {
        name: "apply_patch",
        arguments: { project: "demo", patch: createPatch, expectedHashes, dryRun: true }
      })).body.result.structuredContent;
      assert.equal(okLock.ok, true, okLock.error);
      assert.equal(okLock.dryRun, true);
    }

    const badHash = (await rpc(base, "dual-tok", "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch: createPatch, expectedHashes: [{ path: "app.js", hash: "0".repeat(64) }], dryRun: true }
    })).body.result.structuredContent;
    assert.equal(badHash.ok, false);
    assert.match(badHash.error, /Optimistic lock failed/i);

    const badExists = (await rpc(base, "dual-tok", "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch: createPatch, expectedHashes: [{ path: "app.js", exists: false }], dryRun: true }
    })).body.result.structuredContent;
    assert.equal(badExists.ok, false);
    assert.match(badExists.error, /not to exist/i);

    const missingHash = (await rpc(base, "dual-tok", "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch: createPatch, expectedHashes: [{ path: "app.js" }], dryRun: true }
    })).body.result;
    assert.equal(missingHash.isError, true);
    assert.match(missingHash.content[0].text, /hash is required/);

    const invalidJson = (await rpc(base, "dual-tok", "tools/call", {
      name: "apply_patch",
      arguments: { project: "demo", patch: createPatch, expectedHashes: "{not json", dryRun: true }
    })).body.result;
    assert.equal(invalidJson.isError, true);
    assert.match(invalidJson.content[0].text, /not valid JSON/);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Capability URL /mcp/<secret>: no-header access, method hygiene, disable switch and rotation isolation", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-capurl-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  const initialSecret = "b".repeat(64);
  fs.writeFileSync(path.join(bridgeState, "mcp-path.txt"), initialSecret, "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "cap",
    authMode: "bearer",
    authToken: "client-tok",
    mcpPathToken: initialSecret,
    geminiFetch: async () => new Response(null, { status: 503 }),
    publicUrl: "https://astra.example.com"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const initPayload = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
  const postCap = (secret, payload = initPayload, extraHeaders = {}) =>
    fetch(`${base}/mcp/${encodeURIComponent(secret)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(payload)
    });

  try {
    const st0 = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "client-tok" } }).then((r) => r.json());
    assert.equal(st0.mcpPathToken, initialSecret);
    assert.equal(st0.mcpPathEnabled, true);
    assert.equal(st0.rotatable.mcpPath, true);
    assert.equal(st0.publicGeminiMcpUrl, null);
    assert.equal(st0.geminiStages.reachable, false);

    const ok = await postCap(initialSecret);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result.serverInfo.name, "astra-gemini");

    const wrong = await postCap("c".repeat(64));
    assert.equal(wrong.status, 404);
    assert.equal(wrong.headers.get("www-authenticate"), null);
    await wrong.text();

    const opt = await fetch(`${base}/mcp/${initialSecret}`, { method: "OPTIONS" });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get("allow"), "GET, HEAD, POST, OPTIONS");
    assert.equal(opt.headers.get("access-control-allow-methods"), opt.headers.get("allow"));
    assert.equal(opt.headers.get("access-control-allow-origin"), null);
    assert.match(opt.headers.get("vary") || "", /Origin/);

    const optGemini = await fetch(`${base}/mcp/${initialSecret}`, {
      method: "OPTIONS",
      headers: { Origin: "https://gemini.google.com" }
    });
    assert.equal(optGemini.status, 204);
    assert.equal(optGemini.headers.get("access-control-allow-origin"), "https://gemini.google.com");
    assert.match(optGemini.headers.get("vary") || "", /Origin/);

    const evilOrigin = await postCap(initialSecret, initPayload, { Origin: "https://evil.example.com" });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers.get("access-control-allow-origin"), null);
    await evilOrigin.text();

    const publicOrigin = await postCap(initialSecret, initPayload, { Origin: "https://astra.example.com" });
    assert.equal(publicOrigin.status, 200);
    assert.equal(publicOrigin.headers.get("access-control-allow-origin"), "https://astra.example.com");
    await publicOrigin.text();

    const wrongEvil = await postCap("c".repeat(64), initPayload, { Origin: "https://evil.example.com" });
    assert.equal(wrongEvil.status, 404);
    await wrongEvil.text();

    const bearerEvil = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer client-tok",
        Origin: "https://evil.example.com"
      },
      body: JSON.stringify(initPayload)
    });
    assert.equal(bearerEvil.status, 403);
    await bearerEvil.text();

    const get = await fetch(`${base}/mcp/${initialSecret}`);
    assert.equal(get.status, 200);
    assert.equal(await get.text(), "ready");

    const wrongGet = await fetch(`${base}/mcp/${"c".repeat(64)}`);
    assert.equal(wrongGet.status, 404);
    await wrongGet.text();

    const notif = await postCap(initialSecret, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);
    assert.equal(notif.headers.get("content-length"), "0");
    assert.equal(await notif.text(), "");

    const off = await adminPost(base, "/api/settings", { mcpPathEnabled: false }, "client-tok");
    assert.equal(off.status, 200);
    assert.equal((await postCap(initialSecret)).status, 404);
    const on = await adminPost(base, "/api/settings", { mcpPathEnabled: true }, "client-tok");
    assert.equal(on.status, 200);
    assert.equal((await postCap(initialSecret)).status, 200);

    const rotated = await adminPost(base, "/api/secrets/rotate", { kind: "mcpPath" }, "client-tok");
    assert.equal(rotated.status, 200);
    const newSecret = rotated.body.value;
    assert.match(newSecret, /^[0-9a-f]{64}$/);
    assert.notEqual(newSecret, initialSecret);
    assert.equal(fs.readFileSync(path.join(bridgeState, "mcp-path.txt"), "utf8"), newSecret);
    assert.equal((await postCap(initialSecret)).status, 404);
    assert.equal((await postCap(newSecret)).status, 200);
    assert.equal((await rpc(base, "client-tok", "tools/list")).status, 200);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("MCP Origin allowlist entries and Gemini URL token encoding edge cases", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mcpedge-"));
  const initPayload = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
  const makeBridge = (name) => {
    const dir = makeTempBridgeRoot(tmpBase, name);
    fs.writeFileSync(path.join(dir, "projects.json"), "{}", "utf8");
    return dir;
  };
  const postInit = (url, headers = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(initPayload)
    });

  try {
    {
      const bridgeState = makeBridge("custom-origin");
      const server = createBridgeServer({
        bridgeRoot: bridgeState,
        nodeId: "custom",
        authMode: "bearer",
        authToken: "custom-tok",
        mcpAllowedOrigins: ["https://inspector.example/"]
      });
      await listenOn(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const res = await postInit(`${base}/mcp`, {
          Authorization: "Bearer custom-tok",
          Origin: "https://inspector.example"
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("access-control-allow-origin"), "https://inspector.example");
        assert.equal((await res.json()).result.serverInfo.name, "astra-gemini");
      } finally {
        server.close();
      }
    }

    {
      const bridgeState = makeBridge("short-token");
      const server = createBridgeServer({
        bridgeRoot: bridgeState,
        nodeId: "short",
        authMode: "bearer",
        authToken: "short-tok",
        mcpPathToken: "short",
        publicUrl: "https://short.example.com"
      });
      await listenOn(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const status = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "short-tok" } }).then((r) => r.json());
        assert.equal(status.publicGeminiMcpUrl, null);
        const res = await postInit(`${base}/mcp/short`);
        assert.equal(res.status, 404);
        await res.text();
      } finally {
        server.close();
      }
    }

    {
      const bridgeState = makeBridge("special-token");
      const specialToken = "x".repeat(40) + "a/b?c%d";
      const server = createBridgeServer({
        bridgeRoot: bridgeState,
        nodeId: "special",
        authMode: "bearer",
        authToken: "special-tok",
        mcpPathToken: specialToken,
        geminiFetch: (url, init) => fetch(base + new URL(url).pathname, init),
        publicUrl: "https://special.example.com"
      });
      await listenOn(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        let status;
        for (let i = 0; i < 50; i++) {
          status = await fetch(base + "/api/status", { headers: { "X-Astra-Admin": "special-tok" } }).then((r) => r.json());
          if (status.publicGeminiMcpUrl) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const encodedToken = encodeURIComponent(specialToken);
        assert.equal(status.publicGeminiMcpUrl, `https://special.example.com/mcp/${encodedToken}`);
        const res = await postInit(`${base}/mcp/${encodedToken}`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).result.serverInfo.name, "astra-gemini");
      } finally {
        server.close();
      }
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini public console: opt-in Host/Origin gating + admin lockout", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pubcon-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(projectsConfig, "{}", "utf8");

  const token = "pubcon-tok";
  const pub = "https://astra.example.com";
  const pubHost = "astra.example.com";

  const raw = (port, p, method, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path: p, method, headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
        );
      });
      req.on("error", reject);
      req.end();
    });
  const pubGet = (port, p, extra = {}) =>
    raw(port, p, "GET", { host: pubHost, "x-forwarded-for": "1.2.3.4", ...extra });
  const pubGetJson = async (port, p, extra = {}) => {
    const r = await pubGet(port, p, extra);
    return { status: r.status, headers: r.headers, json: JSON.parse(r.body) };
  };

  // 默认关闭：公网 Host + 转发头依旧 403
  const offServer = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "o",
    authMode: "bearer",
    authToken: token,
    publicUrl: pub,
    publicConsole: false
  });
  await new Promise((r) => offServer.listen(0, "127.0.0.1", r));
  const offPort = offServer.address().port;
  try {
    const res = await pubGet(offPort, "/api/status", { "x-astra-admin": token });
    assert.equal(res.status, 403);
  } finally {
    offServer.close();
  }

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "o",
    authMode: "bearer",
    authToken: token,
    publicUrl: pub,
    publicConsole: true
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    // 正确 Host + 无 Origin + 正确密钥 → 200
    const ok = await pubGetJson(port, "/api/status", { "x-astra-admin": token });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.publicConsole, true);
    assert.equal(ok.json.publicMcpUrl, `${pub}/mcp`);

    // Host 不对 / Origin 不匹配 / cross-site → 403
    const badHost = await raw(port, "/api/status", "GET", {
      host: "evil.example.com",
      "x-forwarded-for": "1.2.3.4",
      "x-astra-admin": token
    });
    assert.equal(badHost.status, 403);
    const badOrigin = await pubGet(port, "/api/status", { origin: "https://evil.example.com", "x-astra-admin": token });
    assert.equal(badOrigin.status, 403);
    const goodOrigin = await pubGet(port, "/api/status", { origin: pub, "x-astra-admin": token });
    assert.equal(goodOrigin.status, 200);
    const crossSite = await pubGet(port, "/api/status", { "sec-fetch-site": "cross-site", "x-astra-admin": token });
    assert.equal(crossSite.status, 403);

    // /remote/* 公网一律拒绝
    const remote = await raw(port, "/remote/x/mcp", "POST", {
      host: pubHost,
      "x-forwarded-for": "1.2.3.4",
      "x-astra-admin": token
    });
    assert.equal(remote.status, 403);

    // 公网 /ui 附带安全头
    const ui = await pubGet(port, "/ui");
    assert.equal(ui.status, 200);
    assert.equal(ui.headers["x-frame-options"], "DENY");
    assert.equal(ui.headers["referrer-policy"], "no-referrer");
    assert.match(ui.headers["content-security-policy"], /frame-ancestors 'none'/);

    // 锁定：缺密钥不计数（1），再 10 次错密钥（此时 >10 判据未达 → 正确密钥仍可用），
    // 第 11 次错密钥后锁定，公网正确密钥 429，本机仍 200。
    const noKey = await pubGetJson(port, "/api/status");
    assert.equal(noKey.status, 401);
    for (let i = 0; i < 10; i++) {
      const r = await pubGet(port, "/api/status", { "x-astra-admin": "wrong" });
      assert.equal(r.status, 401);
    }
    const stillOk = await pubGet(port, "/api/status", { "x-astra-admin": token });
    assert.equal(stillOk.status, 200);
    const eleventh = await pubGet(port, "/api/status", { "x-astra-admin": "wrong" });
    assert.equal(eleventh.status, 401);
    const locked = await pubGetJson(port, "/api/status", { "x-astra-admin": token });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, "admin_locked");
    const localOk = await raw(port, "/api/status", "GET", { "x-astra-admin": token });
    assert.equal(localOk.status, 200);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("docker settings-init: env seeds nodeId/upstream on first boot only, LAN flags forced off", () => {
  const script = path.join(REPO_ROOT, "docker", "settings-init.mjs");
  const runInit = (dir, env = {}) =>
    spawnSync(process.execPath, [script], {
      env: { ...process.env, ASTRA_BRIDGE_ROOT: dir, ...env },
      encoding: "utf8"
    });

  const d = fs.mkdtempSync(path.join(os.tmpdir(), "astra-si1-"));
  try {
    const r1 = runInit(d, {
      ASTRA_NODE_ID: "seeded-node",
      ASTRA_UPSTREAM_URL: "wss://up.example.com/ws/tree",
      ASTRA_UPSTREAM_TOKEN: "up-tok",
      ASTRA_PUBLIC_URL: "https://pub.example.com"
    });
    assert.equal(r1.status, 0, r1.stderr);
    const s1 = JSON.parse(fs.readFileSync(path.join(d, "settings.json"), "utf8"));
    assert.equal(s1.nodeId, "seeded-node");
    assert.equal(s1.upstream.enabled, true);
    assert.equal(s1.upstream.url, "wss://up.example.com/ws/tree");
    assert.equal(s1.upstream.token, "up-tok");
    assert.equal(s1.advertiseLan, false);
    assert.equal(s1.p2p.upnp, false);
    // ASTRA_PUBLIC_URL 不再写入 settings（服务端直接回退 env）
    assert.equal(s1.publicUrl, "");

    // 二次启动：控制台修改过的设置不被 env 覆盖，容器约束仍强制
    const s2in = { ...s1, nodeId: "console-renamed", publicUrl: "https://console.example.com" };
    fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify(s2in), "utf8");
    const r2 = runInit(d, {
      ASTRA_NODE_ID: "other-node",
      ASTRA_UPSTREAM_URL: "wss://other.example.com/ws/tree"
    });
    assert.equal(r2.status, 0, r2.stderr);
    const s2 = JSON.parse(fs.readFileSync(path.join(d, "settings.json"), "utf8"));
    assert.equal(s2.nodeId, "console-renamed");
    assert.equal(s2.publicUrl, "https://console.example.com");
    assert.equal(s2.upstream.url, "wss://up.example.com/ws/tree");
    assert.equal(s2.advertiseLan, false);
    assert.equal(s2.p2p.upnp, false);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Astra Gemini keepalive: parent sweeps dead children, child reconnects on silent upstream", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-keepalive-"));
  const parentDir = makeTempBridgeRoot(tmpBase, "parent");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");
  fs.writeFileSync(path.join(parentDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(leafDir, "projects.json"), "{}", "utf8");

  const parent = createBridgeServer({
    bridgeRoot: parentDir,
    nodeId: "p",
    authMode: "bearer",
    authToken: "t",
    joinToken: "j",
    heartbeatIntervalMs: 200
  });
  await new Promise((r) => parent.listen(0, "127.0.0.1", r));
  const parentPort = parent.address().port;

  const silentSockets = [];
  const silent = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  silent.on("upgrade", (req, socket, head) => {
    const w = acceptWebSocketUpgrade(req, socket, head);
    if (!w) return;
    silentSockets.push(w);
    w.on("message", () => {});
    w.on("close", () => {});
    w.on("error", () => {});
  });
  await new Promise((r) => silent.listen(0, "127.0.0.1", r));
  const silentPort = silent.address().port;

  const leaf = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    authMode: "bearer",
    authToken: "lt",
    joinToken: "lj",
    heartbeatIntervalMs: 200,
    upstream: { enabled: true, url: `ws://127.0.0.1:${silentPort}/ws/tree`, token: "x" }
  });
  await new Promise((r) => leaf.listen(0, "127.0.0.1", r));

  try {
    const ghost = await connectWebSocket(`ws://127.0.0.1:${parentPort}/ws/tree`, {
      headers: { Authorization: "Bearer j" }
    });
    ghost.sendJson({ type: "node/register", nodeId: "ghost", nodeSecret: "a".repeat(64), protocolVersion: PROTOCOL_VERSION, projects: [] });
    const ghostOnline = () =>
      (parent.tree.getTreeStatus().children || []).some((c) => c.nodeId === "ghost" && c.online);
    assert.equal(await waitUntil(ghostOnline), true);

    const ghostClosed = new Promise((resolve) => ghost.on("close", (code) => resolve(code)));
    assert.equal(await Promise.race([ghostClosed, new Promise((r) => setTimeout(() => r(0), 3000))]), 1006);
    const ghostGone = () =>
      (parent.tree.getTreeStatus().children || []).some((c) => c.nodeId === "ghost" && !c.online);
    assert.equal(await waitUntil(ghostGone), true);

    assert.equal(await waitUntil(() => silentSockets.length >= 2, 8000), true);
  } finally {
    leaf.close();
    silent.closeAllConnections?.();
    silent.close();
    parent.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini relay timeout: relayed exec_verify uses tool timeout + hop grace", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-relayto-"));
  const leafRepo = path.join(tmpBase, "leaf-repo");
  initTempGitRepo(leafRepo);

  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const branchDir = makeTempBridgeRoot(tmpBase, "branch");
  const leafDir = makeTempBridgeRoot(tmpBase, "leaf");

  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(branchDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(
    path.join(leafDir, "projects.json"),
    JSON.stringify({ "leaf-app": { root: leafRepo, mode: "direct", sdks: ["git"] } }, null, 2),
    "utf8"
  );

  const rootServer = createBridgeServer({
    bridgeRoot: rootDir,
    nodeId: "root",
    authMode: "bearer",
    authToken: "r-tok",
    joinToken: "r-join",
    relayBaseTimeoutMs: 500,
    directEnabled: false
  });
  await new Promise((r) => rootServer.listen(0, "127.0.0.1", r));
  const rootPort = rootServer.address().port;
  const rootUrl = `http://127.0.0.1:${rootPort}`;

  const branchServer = createBridgeServer({
    bridgeRoot: branchDir,
    nodeId: "branch",
    authMode: "bearer",
    authToken: "b-tok",
    joinToken: "b-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "r-join" }
  });
  await new Promise((r) => branchServer.listen(0, "127.0.0.1", r));
  const branchPort = branchServer.address().port;

  const leafServer = createBridgeServer({
    bridgeRoot: leafDir,
    nodeId: "leaf",
    authMode: "bearer",
    authToken: "l-tok",
    joinToken: "l-join",
    upstream: { enabled: true, url: `ws://127.0.0.1:${branchPort}/ws/tree`, token: "b-join" }
  });
  await new Promise((r) => leafServer.listen(0, "127.0.0.1", r));

  try {
    const propagated = await waitUntil(async () => {
      const res = await rpc(rootUrl, "r-tok", "tools/call", { name: "list_projects", arguments: {} });
      return (JSON.parse(res.body.result.content[0].text) || []).some((p) => p.project === "branch/leaf/leaf-app" && p.online);
    });
    assert.equal(propagated, true);

    const res = (await rpc(rootUrl, "r-tok", "tools/call", {
      name: "exec_verify",
      arguments: {
        project: "branch/leaf/leaf-app",
        timeoutMs: 5000,
        script: `await new Promise((r) => setTimeout(r, 1500)); return "ok-slept";`
      }
    })).body.result.structuredContent;
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result, "ok-slept");
    assert.ok(rootServer.tree.getTreeStatus().directStats.relayCalls >= 1);
  } finally {
    leafServer.close();
    branchServer.close();
    rootServer.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
test("Astra Gemini protocol handshake: version mismatch closed 1008, no auto-reconnect", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-proto-"));
  const parentDir = makeTempBridgeRoot(tmpBase, "parent");
  const childDir = makeTempBridgeRoot(tmpBase, "child");
  fs.writeFileSync(path.join(parentDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(childDir, "projects.json"), "{}", "utf8");

  const parent = createBridgeServer({
    bridgeRoot: parentDir, nodeId: "root", authMode: "bearer", authToken: "pt", joinToken: "pj"
  });
  await new Promise((r) => parent.listen(0, "127.0.0.1", r));
  const parentPort = parent.address().port;
  const parentUrl = `http://127.0.0.1:${parentPort}`;

  const child = createBridgeServer({
    bridgeRoot: childDir, nodeId: "v99", authMode: "bearer", authToken: "ct", joinToken: "cj",
    protocolVersion: 99,
    upstream: { enabled: true, url: `ws://127.0.0.1:${parentPort}/ws/tree`, token: "pj" }
  });
  await new Promise((r) => child.listen(0, "127.0.0.1", r));

  try {
    assert.equal(
      await waitUntil(() => /mismatch/i.test(child.tree.getTreeStatus().upstream.lastError || ""), 5000),
      true
    );
    const up = child.tree.getTreeStatus().upstream;
    assert.equal(up.connected, false);
    assert.match(up.lastError, /protocol version mismatch: parent=1 child=99/);

    await new Promise((r) => setTimeout(r, 3000));
    const st = await fetch(`${parentUrl}/api/status`, { headers: { "X-Astra-Admin": "pt" } }).then((r) => r.json());
    const rejects = (st.logs || []).filter(
      (l) => l.event === "节点被拒" && String(l.detail || "").includes("协议版本不匹配")
    );
    assert.equal(rejects.length, 1);
    assert.ok(!(st.tree.children || []).some((c) => c.nodeId === "v99"));
    assert.equal(child.tree.getTreeStatus().upstream.connected, false);
  } finally {
    child.close();
    parent.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini revert: any .. ref rejected and grant API gone", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-badref-"));
  const demoRepo = path.join(tmpBase, "demo-repo");
  initTempGitRepo(demoRepo);
  const bridgeDir = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeDir, "projects.json"), JSON.stringify({ demo: { root: demoRepo, mode: "direct", sdks: ["git"] } }), "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeDir, nodeId: "solo", authMode: "bearer", authToken: "t", joinToken: "j"
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const ref of ["../x", "a/../b", "..", "../../x/y"]) {
      const res = (await rpc(baseUrl, "t", "tools/call", {
        name: "pull_snapshot", arguments: { project: ref }
      })).body;
      assert.equal(res.result.isError, true, ref);
      assert.match(res.result.content[0].text, /非法的项目路径/);
    }
    const grant = await fetch(`${baseUrl}/api/tree/children/x/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "t" },
      body: JSON.stringify({ canCallTree: true })
    });
    assert.equal(grant.status, 404);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Astra Gemini nodes.json migration: legacy string bindings upgraded on registration", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-mig-"));
  const rootDir = makeTempBridgeRoot(tmpBase, "root");
  const childDir = makeTempBridgeRoot(tmpBase, "child");
  fs.writeFileSync(path.join(rootDir, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(childDir, "projects.json"), "{}", "utf8");

  const nodeSecret = "c".repeat(64);
  fs.writeFileSync(path.join(childDir, "settings.json"), JSON.stringify({ nodeId: "migkid", nodeSecret }), "utf8");
  const secretHash = crypto.createHash("sha256").update(nodeSecret, "utf8").digest("hex");
  fs.writeFileSync(path.join(rootDir, "nodes.json"), JSON.stringify({ migkid: secretHash }), "utf8");

  const root = createBridgeServer({
    bridgeRoot: rootDir, nodeId: "root", authMode: "bearer", authToken: "rt", joinToken: "rj", heartbeatIntervalMs: 200
  });
  await new Promise((r) => root.listen(0, "127.0.0.1", r));
  const rootPort = root.address().port;

  const child = createBridgeServer({
    bridgeRoot: childDir, nodeId: "migkid", authMode: "bearer", authToken: "ct", joinToken: "cj", heartbeatIntervalMs: 200,
    upstream: { enabled: true, url: `ws://127.0.0.1:${rootPort}/ws/tree`, token: "rj" }
  });
  await new Promise((r) => child.listen(0, "127.0.0.1", r));

  try {
    const online = () => (root.tree.getTreeStatus().children || []).some((c) => c.nodeId === "migkid" && c.online);
    assert.equal(await waitUntil(online), true);
    const bindings = JSON.parse(fs.readFileSync(path.join(rootDir, "nodes.json"), "utf8"));
    assert.deepEqual(bindings.migkid, { secretHash });
  } finally {
    child.close();
    root.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

async function projectFixture(t, entries) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-projects-"));
  const bridgeRoot = makeTempBridgeRoot(tmp, "bridge");
  const file = path.join(bridgeRoot, "projects.json");
  const root = path.join(tmp, "repo");
  initTempGitRepo(root);
  const initial = Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, { root, ...entry }]));
  fs.writeFileSync(file, JSON.stringify(initial));
  let server, url;
  async function restart() {
    if (server) await new Promise(resolve => server.close(resolve));
    server = createBridgeServer({ bridgeRoot, projectsConfigPath: file, authMode: "none" });
    await listenOn(server);
    url = 'http://127.0.0.1:' + server.address().port;
  }
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await restart();
  return {
    file, root, initial, restart,
    get tree() { return server.tree; },
    status: () => fetch(url + "/api/status").then(res => res.json()),
    read: () => JSON.parse(fs.readFileSync(file, "utf8")),
    save: body => fetch(url + "/api/projects", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    }),
    call: async (name, args) => (await rpc(url, "", "tools/call", { name, arguments: args })).body.result
  };
}

test("legacy projects require review until permissions are explicit", async t => {
  const f = await projectFixture(t, {
    missing: {}, partial: { mode: "direct" }, wildcard: { sdks: "*" },
    granted: { mode: "direct", sdks: ["npm"], allowedScripts: ["test"] },
    empty: { mode: "direct", sdks: [] }
  });
  await f.save({ project: "missing", intent: "update", description: "edited" });
  await f.restart();
  const { projects } = await f.status();
  for (const project of ["missing", "partial", "wildcard"]) {
    const row = projects.find(p => p.project === project);
    assert.equal(row.mode, "readonly");
    assert.equal(row.needsPermissionReview, true);
    assert.deepEqual(row.sdks, ["fs_read"]);
    assert.equal((await f.call("exec_verify", { project, script: "return 1" })).isError, true);
  }
  assert.deepEqual(f.read().granted, f.initial.granted);
  const script = 'return await sdk.npm.run("test")';
  const run = await f.call("exec_verify", { project: "granted", script });
  assert.equal(run.structuredContent.result.ok, true);
  assert.match(run.structuredContent.result.tail, /ALL_TESTS_OK/);
  assert.equal((await f.call("exec_verify", { project: "empty", script: "return 1" })).isError, true);
  assert.equal((await f.save({ project: "wildcard", intent: "update", mode: "readonly", sdks: ["fs_read"] })).status, 200);
  await f.restart();
  assert.ok(!(await f.status()).projects.find(p => p.project === "wildcard").needsPermissionReview);
});

for (const forwarded of [false, true]) {
  test("project grants apply on the next request via " + (forwarded ? "tree" : "local MCP"), async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-grants-"));
    const root = path.join(tmp, "repo");
    initTempGitRepo(root);
    const file = path.join(root, "app.js");
    const marker = path.join(root, "runs");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node test.cjs", build: "node test.cjs" } }));
    fs.writeFileSync(path.join(root, "test.cjs"), 'require("node:fs").appendFileSync("runs", "x")');
    const servers = [];
    t.after(async () => {
      for (const server of servers.reverse()) await new Promise(resolve => server.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    async function start(nodeId, upstream) {
      const bridgeRoot = makeTempBridgeRoot(tmp, nodeId);
      fs.writeFileSync(path.join(bridgeRoot, "projects.json"), "{}");
      const server = createBridgeServer({ bridgeRoot, nodeId, authMode: "bearer", authToken: "client", joinToken: "join", upstream });
      await listenOn(server);
      servers.push(server);
      return "http://127.0.0.1:" + server.address().port;
    }
    const parent = forwarded && await start("parent");
    const target = await start("leaf", parent ? { enabled: true, url: parent.replace("http:", "ws:") + "/ws/tree", token: "join" } : undefined);
    const project = forwarded ? "leaf/demo" : "demo";
    const call = async (name, args = {}) => (await rpc(parent || target, "client", "tools/call", {
      name, arguments: { project, ...args }
    })).body.result;
    async function save(fields, intent = "update") {
      const res = await fetch(target + "/api/projects", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Astra-Admin": "client" },
        body: JSON.stringify({ intent, project: "demo", ...fields })
      });
      assert.equal(res.status, 200);
    }
    await save({ root }, "create");
    if (parent) assert.ok(await waitUntil(async () => {
      const list = await rpc(parent, "client", "tools/call", { name: "list_projects", arguments: {} });
      return JSON.parse(list.body.result.content[0].text).some(p => p.project === project && p.online);
    }));
    const patch = (a, b) => call("apply_patch", { patch: `--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-export const answer = ${a};\n+export const answer = ${b};\n` });
    const run = script => call("exec_verify", { script });
    const testScript = 'return await sdk.npm.run("test")';
    const names = async () => (await call("list_sdks")).structuredContent.sdks.map(s => s.name);
    async function checkReadonly(value) {
      assert.equal((await patch(value, value + 1)).isError, true);
      assert.equal((await run("return 1")).isError, true);
      assert.equal((await run(testScript)).isError, true);
      assert.equal(fs.readFileSync(file, "utf8"), "export const answer = " + value + ";\n");
      assert.ok((await call("pull_snapshot")).structuredContent.files.some(f => f.path === "app.js"));
    }
    assert.deepEqual(await names(), ["fs_read"]);
    await checkReadonly(41);
    assert.ok(!fs.existsSync(marker));
    await save({ mode: "direct", sdks: ["npm", "fs_read"], allowedScripts: ["test"] });
    const applied = (await patch(41, 42)).structuredContent;
    assert.equal(applied.ok, true);
    const restore = () => fetch(target + "/api/backups/rollback", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Astra-Admin": "client" },
      body: JSON.stringify({ project: "demo", backupId: applied.backupId })
    });
    assert.equal((await run(testScript)).structuredContent.result.ok, true);
    assert.equal((await run('return await sdk.npm.run("build")')).structuredContent.result.ok, false);
    await save({ mode: "readonly" });
    await checkReadonly(42);
    assert.equal((await restore()).status, 400);
    assert.equal(fs.readFileSync(file, "utf8"), "export const answer = 42;\n");
    assert.equal(fs.readFileSync(marker, "utf8"), "x");
    await save({ mode: "direct" });
    assert.equal((await (await restore()).json()).ok, true);
    assert.equal(fs.readFileSync(file, "utf8"), "export const answer = 41;\n");
    assert.deepEqual(await names(), ["fs_read"]);
    await save({ sdks: [] });
    const stale = await fetch(target + "/api/projects", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Astra-Admin": "client" },
      body: JSON.stringify({ intent: "update", project: "demo", mode: "readonly", sdks: ["fs_read"],
        expectedPermissions: { mode: "direct", sdks: ["fs_read"] } })
    });
    assert.equal(stale.status, 400);
    assert.equal((await run("return 1")).isError, true);
    assert.deepEqual(await names(), []);
  });
}

test("project save preserves restrictions on description edit", async t => {
  const f = await projectFixture(t, { demo: { mode: "readonly", deny: ["sample.py"], allowedScripts: ["lint"], sdks: ["git"] } });
  const { root, mode, sdks } = f.initial.demo;
  const res = await f.save({ project: "demo", root, mode, sdks, description: "edited" });
  assert.equal(res.status, 200);
  await f.restart();
  assert.deepEqual(f.read().demo, { ...f.initial.demo, description: "edited" });
  const args = { project: "demo" };
  const files = (await f.call("pull_snapshot", args)).structuredContent.files.map(file => file.path);
  assert.ok(files.includes("app.js"));
  assert.ok(!files.includes("sample.py"));
  assert.deepEqual((await f.call("list_sdks", args)).structuredContent.sdks, []);
  const project = getProject(f.file, "demo");
  for (const createSdk of [createNpmSdk, createPnpmSdk]) {
    assert.deepEqual(createSdk({ project }).listScripts().allowed, ["lint"]);
  }
});

test("project save patches successive aliases without materializing legacy defaults", async t => {
  const f = await projectFixture(t, { old: { extension: 42 }, all: { sdks: "*" }, untouched: { sdks: [] } });
  for (const project of ["old", "all"]) {
    assert.equal((await f.save({ project, description: project })).status, 200);
  }
  assert.deepEqual(f.read(), {
    old: { ...f.initial.old, description: "old" },
    all: { ...f.initial.all, description: "all" },
    untouched: f.initial.untouched
  });
});

test("project save distinguishes empty grants from restoring script defaults", async t => {
  const f = await projectFixture(t, {});
  const project = "new";
  assert.equal((await f.save({ project, root: f.root, mode: "direct", sdks: "*", deny: ["sample.py"], allowedScripts: ["test"] })).status, 200);
  assert.equal(f.read().new.sdks, "*");
  assert.equal((await f.save({ project, sdks: [], deny: [], allowedScripts: [] })).status, 200);
  await f.restart();
  assert.deepEqual((await f.call("list_sdks", { project })).structuredContent.sdks, []);
  const files = (await f.call("pull_snapshot", { project })).structuredContent.files;
  assert.ok(files.some(file => file.path === "sample.py"));
  assert.ok(!files.some(file => file.path === ".env"));
  for (const createSdk of [createNpmSdk, createPnpmSdk]) {
    const sdk = createSdk({ project: getProject(f.file, project) });
    assert.deepEqual(sdk.listScripts().available, {});
    assert.equal(sdk.run("test").ok, false);
  }
  assert.equal((await f.save({ project, allowedScripts: null })).status, 200);
  assert.ok(createNpmSdk({ project: getProject(f.file, project) }).listScripts().available.test);
  assert.deepEqual(f.read().new.sdks, []);
});

test("project save rejects stale create and update intents before publishing", async t => {
  const f = await projectFixture(t, { demo: { mode: "readonly", sdks: [], deny: ["sample.py"] } });
  const publish = t.mock.method(f.tree, "pushRegistrationToUpstream", () => {});
  const edit = { project: "demo", root: path.dirname(f.root), intent: "update" };
  fs.writeFileSync(f.file, "{}");
  assert.equal((await f.save(edit)).status, 400);
  assert.deepEqual(f.read(), {});
  assert.equal(publish.mock.callCount(), 0);
  const create = { ...f.initial.demo, project: "demo", intent: "create" };
  assert.equal((await f.save(create)).status, 200);
  const saved = f.read();
  assert.equal((await f.save({ ...create, mode: "direct" })).status, 400);
  assert.equal((await f.save({ ...edit, intent: null })).status, 400);
  assert.deepEqual(f.read(), saved);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal((await f.save(edit)).status, 200);
  assert.deepEqual(f.read().demo, { ...saved.demo, root: edit.root });
});

test("project save follows a managed configuration symlink", async t => {
  const f = await projectFixture(t, { demo: { sdks: [], deny: ["sample.py"] } });
  const target = path.join(f.root, "managed.json");
  fs.renameSync(f.file, target);
  try {
    fs.symlinkSync(path.relative(path.dirname(f.file), target), f.file, "file");
  } catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") return t.skip("Creating file symlinks requires Windows privileges");
    throw err;
  }
  assert.equal((await f.save({ project: "demo", description: "edited" })).status, 200);
  assert.ok(fs.lstatSync(f.file).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")).demo, { ...f.initial.demo, description: "edited" });
});

test("project save rejects invalid input and failed replacements without publishing", async t => {
  const f = await projectFixture(t, { demo: { sdks: [], description: "before" } });
  const before = fs.readFileSync(f.file);
  const publish = t.mock.method(f.tree, "pushRegistrationToUpstream", () => {});
  for (const patch of [
    { project: ["demo"] }, { project: "missing" }, { root: " " }, { root: false }, { mode: null },
    { description: 0 }, { deny: [1] }, { deny: null }, { sdks: {} }, { sdks: null }, { sdks: [false] },
    { allowedScripts: "*" }, { allowedScripts: [""] }
  ]) {
    assert.equal((await f.save({ project: "demo", ...patch })).status, 400, JSON.stringify(patch));
  }
  const dir = path.dirname(f.file);
  const names = fs.readdirSync(dir);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== f.file) return rename(from, to);
    throw Object.assign(new Error("replace failed"), { code: "EACCES" });
  });
  const res = await f.save({ project: "demo", description: "after" });
  fault.mock.restore();
  assert.equal(res.ok, false);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(dir), names);
  assert.equal((await f.status()).projects.find(p => p.project === "demo").description, "before");
  assert.equal(publish.mock.callCount(), 0);
  assert.equal((await f.save({ project: "demo", description: "retry" })).status, 200);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(f.read().demo.description, "retry");
});

function listenOn(server) {
  return new Promise((r) => server.listen(0, "127.0.0.1", r));
}

async function rpcRemote(baseUrl, target, token, method, params = {}) {
  const res = await fetch(`${baseUrl}/remote/${encodeURIComponent(target)}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function remoteStatus(node) {
  const baseUrl = typeof node === "string" ? node : node.baseUrl;
  const headers = node && node.adminKey ? { "X-Astra-Admin": node.adminKey } : {};
  return fetch(`${baseUrl}/api/remote`, { headers }).then((r) => r.json());
}

async function startRemoteNode(tmpBase, name, {
  rvUrl, rvToken, authToken, joinToken, candidates, windowMs = 800, demoRoot = null,
  authMode = "bearer", channelIdleMs, channelPingMs, idleSweepMs
}) {
  const dir = makeTempBridgeRoot(tmpBase, name);
  const projects = demoRoot
    ? { demo: { root: demoRoot, mode: "direct", sdks: ["git", "fs_read"] } }
    : {};
  fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify(projects, null, 2), "utf8");
  const server = createBridgeServer({
    bridgeRoot: dir,
    nodeId: name,
    authMode,
    authToken,
    joinToken,
    rendezvous: { url: rvUrl, token: rvToken },
    p2pPort: 0,
    p2pCandidates: candidates,
    p2pDirectWindowMs: windowMs,
    channelIdleMs,
    channelPingMs,
    idleSweepMs,
    upnp: false,
    heartbeatIntervalMs: 200
  });
  await listenOn(server);
  return { server, dir, baseUrl: `http://127.0.0.1:${server.address().port}`, adminKey: authToken || "" };
}

async function waitRvConnected(...nodes) {
  for (const n of nodes) {
    const ok = await waitUntil(async () => (await remoteStatus(n)).rendezvous?.connected === true, 8000);
    assert.equal(ok, true, `rendezvous not connected on ${typeof n === "string" ? n : n.baseUrl}`);
  }
}

test("remote identity: ag1- address, self-signed X509 verify, mutual TLS 1.3 channel", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-ident-"));
  const dir = path.join(tmpBase, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const identity = loadIdentity(dir);
  assert.match(identity.address, /^ag1-[a-z2-7]{32}$/);
  assert.equal(loadIdentity(dir).address, identity.address);
  assert.ok(fs.existsSync(path.join(dir, "identity.json")));

  const x509 = new crypto.X509Certificate(identity.certPem);
  assert.equal(x509.verify(identity.publicKey), true);
  assert.equal(x509.subject.includes(`CN=${identity.address}`), true);

  const server = net.createServer();
  const serverChannels = [];
  server.on("connection", (sock) => {
    serverChannels.push(openChannel({ duplex: sock, role: "server", identity }));
  });
  await listenOn(server);
  const port = server.address().port;

  try {
    const cli = await openChannel({
      duplex: net.connect({ host: "127.0.0.1", port }),
      role: "client",
      identity,
      expectedPeerAddress: identity.address
    });
    const srv = await serverChannels[0];
    assert.equal(cli.peerAddress, identity.address);
    assert.equal(srv.peerAddress, identity.address);
    srv.onRequest(async ({ bodyText }) => ({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ ok: true, echo: bodyText })
    }));
    const res = await cli.request({ headers: { authorization: "Bearer x" }, body: '{"a":1}' });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).echo, '{"a":1}');
    cli.close();
    srv.close();

    await assert.rejects(
      openChannel({
        duplex: net.connect({ host: "127.0.0.1", port }),
        role: "client",
        identity,
        expectedPeerAddress: `ag1-${"q".repeat(32)}`
      }),
      /不匹配/
    );

    const certless = new Promise((resolve, reject) => {
      const raw = net.connect({ host: "127.0.0.1", port });
      raw.on("connect", () => {
        const s = tls.connect({
          socket: raw,
          minVersion: "TLSv1.3",
          rejectUnauthorized: false,
          ALPNProtocols: ["astra/1"],
          checkServerIdentity: () => undefined
        });
        s.on("secureConnect", () => resolve(s));
        s.on("error", reject);
      });
      raw.on("error", reject);
    });
    const tlsSock = await certless;
    await assert.rejects(serverChannels[serverChannels.length - 1], /未提供证书/);
    tlsSock.destroy();
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote rendezvous: token gate, hello signature, welcome address", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rv-"));
  const identity = loadIdentity(path.join(tmpBase, "node"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const base = `ws://127.0.0.1:${rv.server.address().port}`;

  try {
    await assert.rejects(
      connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer wrong" } }),
      /401|Unexpected|failed/i
    );

    const ws = await connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer rvt" } });
    const welcome = await new Promise((resolve, reject) => {
      ws.on("message", (text) => {
        const msg = JSON.parse(text);
        if (msg.t === "challenge") {
          const sig = crypto.sign(null, Buffer.from(`astra-rv-v1:${msg.nonce}`), identity.privateKey);
          ws.sendJson({
            t: "hello",
            protocolVersion: PROTOCOL_VERSION,
            spki: identity.spkiDer.toString("base64"),
            sig: sig.toString("base64")
          });
        } else if (msg.t === "welcome") {
          resolve(msg);
        }
      });
      ws.on("close", (code, reason) => reject(new Error(`closed ${code} ${reason}`)));
    });
    assert.equal(welcome.address, identity.address);
    assert.equal(typeof welcome.observedIp, "string");
    ws.close(1000, "bye");

    const badSig = await connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer rvt" } });
    const closeInfo = await new Promise((resolve) => {
      badSig.on("message", (text) => {
        const msg = JSON.parse(text);
        if (msg.t === "challenge") {
          badSig.sendJson({
            t: "hello",
            protocolVersion: PROTOCOL_VERSION,
            spki: identity.spkiDer.toString("base64"),
            sig: crypto.randomBytes(64).toString("base64")
          });
        }
      });
      badSig.on("close", (code, reason) => resolve({ code, reason }));
    });
    assert.equal(closeInfo.code, 1008);
  } finally {
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote direct: A proxies /remote/<addr>/mcp to B over P2P mutual TLS", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-direct-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const rvHttp = `http://127.0.0.1:${rv.server.address().port}`;

  const bRepo = path.join(tmpBase, "b-repo");
  initTempGitRepo(bRepo);
  let aCands = [];
  let bCands = [];
  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl, rvToken: "rvt", authToken: "tA", joinToken: "jA", candidates: () => aCands
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl, rvToken: "rvt", authToken: "tB", joinToken: "jB", candidates: () => bCands, demoRoot: bRepo
  });

  try {
    const statA = await remoteStatus(A);
    const statB = await remoteStatus(B);
    aCands = [`127.0.0.1:${statA.p2p.port}`];
    bCands = [`127.0.0.1:${statB.p2p.port}`];
    await waitRvConnected(A, B);

    const list = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/list");
    assert.equal(list.status, 200);
    const names = (list.body.result.tools || []).map((t) => t.name);
    assert.ok(names.includes("pull_snapshot"));

    const snap = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "demo" }
    });
    assert.equal(snap.status, 200);
    assert.notEqual(snap.body.result.isError, true);
    assert.match(JSON.stringify(snap.body.result), /app\.js/);

    const statA2 = await remoteStatus(A);
    assert.equal(statA2.channels.length >= 1, true);
    assert.equal(statA2.channels[0].mode, "direct");
    assert.equal(statA2.channels[0].peer, statB.address);

    const health = await fetch(`${rvHttp}/health`).then((r) => r.json());
    assert.equal(health.relayedBytes, 0);

    const [p1, p2] = await Promise.all([
      rpcRemote(A.baseUrl, statB.address, "tB", "tools/list"),
      rpcRemote(A.baseUrl, statB.address, "tB", "tools/list")
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    const statA3 = await remoteStatus(A);
    assert.equal(statA3.channels.filter((c) => c.direction === "out" && c.peer === statB.address).length, 1);

    const reverse = await rpcRemote(B.baseUrl, statA.address, "tA", "tools/list");
    assert.equal(reverse.status, 200);
    const statB2 = await remoteStatus(B);
    assert.equal(
      statB2.channels.filter((c) => c.direction === "out" && c.peer === statA.address).length,
      1
    );

    const bad = await rpcRemote(A.baseUrl, statB.address, "wrong-token", "tools/list");
    assert.equal(bad.status, 401);
  } finally {
    A.server.close();
    B.server.close();
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote relay fallback: ciphertext-only bytes over rendezvous when direct fails", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-relay-"));
  const captured = [];
  const rv = createRendezvousServer({ token: "rvt", onRelayChunk: (buf) => captured.push(Buffer.from(buf)) });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const rvHttp = `http://127.0.0.1:${rv.server.address().port}`;

  const bRepo = path.join(tmpBase, "b-repo");
  initTempGitRepo(bRepo);
  const dead = ["127.0.0.1:9"];
  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl, rvToken: "rvt", authToken: "tA", joinToken: "jA", candidates: () => dead, windowMs: 600
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl, rvToken: "rvt", authToken: "relayTokB-7c9e2f41", joinToken: "jB", candidates: () => dead, windowMs: 600, demoRoot: bRepo
  });

  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);

    const list = await rpcRemote(A.baseUrl, statB.address, "relayTokB-7c9e2f41", "tools/list");
    assert.equal(list.status, 200);

    const statA2 = await remoteStatus(A);
    assert.equal(statA2.channels.length >= 1, true);
    assert.equal(statA2.channels[0].mode, "relay");

    const ok = await waitUntil(async () => {
      const h = await fetch(`${rvHttp}/health`).then((r) => r.json());
      return h.relayedBytes > 0;
    }, 4000);
    assert.equal(ok, true);

    const blob = Buffer.concat(captured).toString("latin1");
    assert.equal(blob.includes("relayTokB-7c9e2f41"), false);
    assert.equal(blob.includes("tools/list"), false);
  } finally {
    A.server.close();
    B.server.close();
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote aliases, unknown target 404, offline target 502", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-alias-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;

  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl, rvToken: "rvt", authToken: "tA", joinToken: "jA", candidates: () => []
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl, rvToken: "rvt", authToken: "tB", joinToken: "jB", candidates: () => []
  });

  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);

    const add = await fetch(`${A.baseUrl}/api/remote/aliases`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "tA" },
      body: JSON.stringify({ alias: "bb", address: statB.address })
    }).then((r) => r.json());
    assert.equal(add.ok, true);
    assert.equal(add.remotes.bb, statB.address);

    const list = await rpcRemote(A.baseUrl, "bb", "tB", "tools/list");
    assert.equal(list.status, 200);

    const unknown = await rpcRemote(A.baseUrl, "nosuch", "tB", "tools/list");
    assert.equal(unknown.status, 404);

    const offline = await rpcRemote(A.baseUrl, `ag1-${"a".repeat(32)}`, "tB", "tools/list");
    assert.equal(offline.status, 502);
    assert.match(offline.body.error, /不在线/);
  } finally {
    A.server.close();
    B.server.close();
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote remoteAllowFrom: B rejects A not on allowlist", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-allow-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;

  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl, rvToken: "rvt", authToken: "tA", joinToken: "jA", candidates: () => []
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl, rvToken: "rvt", authToken: "tB", joinToken: "jB", candidates: () => []
  });

  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);

    const allow = await fetch(`${B.baseUrl}/api/remote/allow`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Astra-Admin": "tB" },
      body: JSON.stringify({ addresses: [`ag1-${"z".repeat(32)}`] })
    }).then((r) => r.json());
    assert.equal(allow.ok, true);

    const res = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/list");
    assert.equal(res.status, 502);
    assert.match(res.body.error, /允许列表/);
  } finally {
    A.server.close();
    B.server.close();
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote p2p preamble: garbage and unknown sid closed before TLS", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pre-"));
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl: "", rvToken: "", authToken: "tB", joinToken: "jB", candidates: () => []
  });
  try {
    const statB = await remoteStatus(B);
    const p2pPort = statB.p2p.port;
    assert.ok(p2pPort > 0);

    for (const payload of ["GARBAGE NOT A PREAMBLE\n", "ASTRA-P2P/1 deadbeefdeadbeef\n"]) {
      const closed = await new Promise((resolve) => {
        const sock = net.connect({ host: "127.0.0.1", port: p2pPort });
        const timer = setTimeout(() => {
          sock.destroy();
          resolve(false);
        }, 2500);
        sock.on("connect", () => sock.write(payload));
        sock.on("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        sock.on("error", () => {});
      });
      assert.equal(closed, true, `socket not closed for ${JSON.stringify(payload)}`);
    }
  } finally {
    B.server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("upnp: fake IGD controlURL parsing, AddPortMapping fields, DeletePortMapping on stop", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-upnp-"));
  const soapCalls = [];
  const igd = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/desc.xml") {
      const port = igd.address().port;
      res.writeHead(200, { "content-type": "text/xml" }).end(
        `<?xml version="1.0"?><root><URLBase>http://127.0.0.1:${port}/</URLBase>` +
          `<device><serviceList><service>` +
          `<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>` +
          `<controlURL>/ctl</controlURL>` +
          `</service></serviceList></device></root>`
      );
      return;
    }
    if (req.method === "POST" && req.url === "/ctl") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const action = /#(\w+)"/.exec(req.headers.soapaction || "")?.[1] || "";
        soapCalls.push({ action, text });
        let body = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>';
        if (action === "GetExternalIPAddress") {
          body += '<u:GetExternalIPAddressResponse xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:1"><NewExternalIPAddress>203.0.113.7</NewExternalIPAddress></u:GetExternalIPAddressResponse>';
        } else {
          body += `<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:1"/>`;
        }
        body += "</s:Body></s:Envelope>";
        res.writeHead(200, { "content-type": "text/xml" }).end(body);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await listenOn(igd);

  try {
    const mgr = createUpnpManager({
      port: 3940,
      internalIp: "192.168.1.50",
      location: `http://127.0.0.1:${igd.address().port}/desc.xml`
    });
    const st = await mgr.start();
    assert.equal(st.state, "mapped");
    assert.equal(st.externalAddr, "203.0.113.7:3940");

    const add = soapCalls.find((c) => c.action === "AddPortMapping");
    assert.ok(add);
    assert.match(add.text, /<NewExternalPort>3940<\/NewExternalPort>/);
    assert.match(add.text, /<NewInternalPort>3940<\/NewInternalPort>/);
    assert.match(add.text, /<NewProtocol>TCP<\/NewProtocol>/);
    assert.match(add.text, /<NewInternalClient>192\.168\.1\.50<\/NewInternalClient>/);
    assert.match(add.text, /astra-gemini/);
    assert.match(add.text, /<NewLeaseDuration>3600<\/NewLeaseDuration>/);

    await mgr.stop();
    assert.equal(soapCalls.some((c) => c.action === "DeletePortMapping"), true);
  } finally {
    igd.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote auth guard: authMode none node rejects remote channel requests with 403", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-authnone-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const A = await startRemoteNode(tmpBase, "nodeA", {
    rvUrl, rvToken: "rvt", authToken: "tA", joinToken: "jA", candidates: () => []
  });
  const B = await startRemoteNode(tmpBase, "nodeB", {
    rvUrl, rvToken: "rvt", joinToken: "jB", candidates: () => [], authMode: "none"
  });
  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);
    for (const token of [null, "anything"]) {
      const res = await rpcRemote(A.baseUrl, statB.address, token, "tools/list");
      assert.equal(res.status, 403);
      assert.match(res.body.error, /未启用鉴权/);
    }
  } finally {
    A.server.close();
    B.server.close();
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("remote idle: channel closes after channelIdleMs despite ping/pong traffic", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-idle-"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const rvUrl = `ws://127.0.0.1:${rv.server.address().port}`;
  const opts = {
    rvUrl, rvToken: "rvt", candidates: () => [],
    channelPingMs: 50, channelIdleMs: 400, idleSweepMs: 150
  };
  const A = await startRemoteNode(tmpBase, "nodeA", { ...opts, authToken: "tA", joinToken: "jA" });
  const B = await startRemoteNode(tmpBase, "nodeB", { ...opts, authToken: "tB", joinToken: "jB" });
  try {
    const statB = await remoteStatus(B);
    await waitRvConnected(A, B);
    const res = await rpcRemote(A.baseUrl, statB.address, "tB", "tools/list");
    assert.equal(res.status, 200);
    assert.equal((await remoteStatus(A)).channels.length >= 1, true);
    const closed = await waitUntil(async () => (await remoteStatus(A)).channels.length === 0, 5000);
    assert.equal(closed, true, "idle channel was not closed");
  } finally {
    A.server.close();
    B.server.close();
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("rendezvous relay: duplicate role join and wrong key rejected with 403", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-dupleg-"));
  const idA = loadIdentity(path.join(tmpBase, "na"));
  const idB = loadIdentity(path.join(tmpBase, "nb"));
  const rv = createRendezvousServer({ token: "rvt" });
  await listenOn(rv.server);
  const base = `ws://127.0.0.1:${rv.server.address().port}`;

  const mkNode = async (id) => {
    const ws = await connectWebSocket(`${base}/rv`, { headers: { authorization: "Bearer rvt" } });
    const queue = [];
    const waiters = [];
    ws.on("message", (t) => {
      const m = JSON.parse(t);
      if (m.t === "challenge") {
        const sig = crypto.sign(null, Buffer.from(`astra-rv-v1:${m.nonce}`), id.privateKey);
        ws.sendJson({
          t: "hello",
          protocolVersion: PROTOCOL_VERSION,
          spki: id.spkiDer.toString("base64"),
          sig: sig.toString("base64")
        });
        return;
      }
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i](m)) {
          waiters.splice(i, 1);
          return;
        }
      }
      queue.push(m);
    });
    const next = (pred) =>
      new Promise((resolve) => {
        const i = queue.findIndex(pred);
        if (i >= 0) return resolve(queue.splice(i, 1)[0]);
        waiters.push((m) => {
          if (!pred(m)) return false;
          resolve(m);
          return true;
        });
      });
    await next((m) => m.t === "welcome");
    return { ws, next };
  };

  try {
    const nodeA = await mkNode(idA);
    const nodeB = await mkNode(idB);
    nodeA.ws.sendJson({ t: "connect", id: "c1", to: idB.address, candidates: [] });
    const incoming = await nodeB.next((m) => m.t === "incoming");
    nodeB.ws.sendJson({ t: "accept", sid: incoming.sid, candidates: [] });
    const connOk = await nodeA.next((m) => m.t === "connect-ok");

    const leg1 = await connectWebSocket(
      `${base}/rv/relay?sid=${connOk.sid}&role=a&key=${connOk.relayKey}`,
      { headers: { authorization: "Bearer rvt" } }
    );
    assert.ok(leg1);
    await assert.rejects(
      connectWebSocket(`${base}/rv/relay?sid=${connOk.sid}&role=a&key=${connOk.relayKey}`, {
        headers: { authorization: "Bearer rvt" }
      }),
      /403/
    );
    await assert.rejects(
      connectWebSocket(`${base}/rv/relay?sid=${connOk.sid}&role=b&key=badkey`, {
        headers: { authorization: "Bearer rvt" }
      }),
      /403/
    );
    leg1.close(1000, "done");
    nodeA.ws.close(1000, "done");
    nodeB.ws.close(1000, "done");
  } finally {
    rv.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("cargo SDK: whitelist rejection, package validation, missing manifest, real cargo check", (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-cargo-"));
  try {
    const sdk = createCargoSdk({ bridgeRoot: tmpBase, project: { root: tmpBase, deny: [] } });
    assert.equal(sdk.run("install").ok, false);
    assert.equal(sdk.run("run").ok, false);
    assert.equal(sdk.run("check").ok, false); // 无 Cargo.toml

    fs.writeFileSync(
      path.join(tmpBase, "Cargo.toml"),
      '[package]\nname = "tiny"\nversion = "0.1.0"\nedition = "2021"\n',
      "utf8"
    );
    fs.mkdirSync(path.join(tmpBase, "src"));
    fs.writeFileSync(path.join(tmpBase, "src", "lib.rs"), "pub fn add(a: i32, b: i32) -> i32 { a + b }\n", "utf8");

    assert.equal(sdk.run("check", { package: "-x" }).ok, false);
    assert.equal(sdk.run("check", { package: "a;b" }).ok, false);

    const hasCargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
    if (hasCargo.error || hasCargo.status !== 0) {
      t.skip("cargo toolchain unavailable");
      return;
    }
    const info = sdk.info();
    assert.equal(info.ok, true);
    assert.equal(info.hasManifest, true);
    const res = sdk.run("check");
    assert.equal(res.ok, true, res.error || res.tail);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("go SDK: whitelist rejection, pkg/run validation, missing go.mod, real go vet", (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-go-"));
  try {
    const sdk = createGoSdk({ bridgeRoot: tmpBase, project: { root: tmpBase, deny: [] } });
    assert.equal(sdk.run("install").ok, false);
    assert.equal(sdk.run("run").ok, false);
    assert.equal(sdk.run("vet").ok, false); // 无 go.mod

    fs.writeFileSync(path.join(tmpBase, "go.mod"), "module example.com/tiny\n\ngo 1.22\n", "utf8");
    fs.writeFileSync(path.join(tmpBase, "main.go"), "package main\n\nfunc main() {}\n", "utf8");

    assert.equal(sdk.run("vet", { pkg: "-x" }).ok, false);
    assert.equal(sdk.run("vet", { pkg: "a;b" }).ok, false);
    assert.equal(sdk.run("build", { run: "TestX" }).ok, false); // run 仅限 test
    assert.equal(sdk.run("test", { run: "-x" }).ok, false);
    assert.equal(sdk.run("test", { run: "a;b" }).ok, false);

    const hasGo = spawnSync("go", ["version"], { encoding: "utf8" });
    if (hasGo.error || hasGo.status !== 0) {
      t.skip("go toolchain unavailable");
      return;
    }
    const info = sdk.info();
    assert.equal(info.ok, true);
    assert.equal(info.module, "example.com/tiny");
    const res = sdk.run("vet", { pkg: "./..." });
    assert.equal(res.ok, true, res.error || res.tail);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("npm SDK: manager auto-detect via packageManager field and lockfiles", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pm-"));
  try {
    const pkg = { name: "demo", scripts: { test: "node -e 1" } };
    const write = (obj) => fs.writeFileSync(path.join(tmpBase, "package.json"), JSON.stringify(obj), "utf8");
    const make = () =>
      createNpmSdk({ bridgeRoot: tmpBase, project: { root: tmpBase, deny: [], allowedScripts: ["test"] } });

    write(pkg);
    fs.writeFileSync(path.join(tmpBase, "yarn.lock"), "", "utf8");
    assert.equal(make().listScripts().manager, "yarn");

    write({ ...pkg, packageManager: "bun@1.1.0" });
    assert.equal(make().listScripts().manager, "bun"); // packageManager 优先于 lockfile

    fs.rmSync(path.join(tmpBase, "yarn.lock"));
    assert.equal(make().listScripts().manager, "bun");

    write(pkg);
    assert.equal(make().listScripts().manager, "npm");
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("git SDK: diff hides denied files, show/blame enforce deny and validate args", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-gitsdk-"));
  try {
    const repo = path.join(tmpBase, "repo");
    fs.mkdirSync(repo, { recursive: true });
    spawnSync("git", ["init"], { cwd: repo });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    spawnSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    fs.writeFileSync(path.join(repo, ".env"), "SECRET_KEY=topsecret\n", "utf8");
    fs.writeFileSync(path.join(repo, "src.txt"), "line one\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo });
    spawnSync("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, ".env"), "SECRET_KEY=newsecret\n", "utf8");
    fs.writeFileSync(path.join(repo, "src.txt"), "line one\nline two\n", "utf8");

    const sdk = createGitSdk({ bridgeRoot: tmpBase, project: { root: repo, deny: [], mode: "direct" } });

    const d = sdk.diff();
    assert.equal(d.ok, true);
    assert.ok(!d.diff.includes("newsecret"), "diff leaked denied .env content");
    assert.ok(d.diff.includes("line two"));
    assert.ok(d.hiddenCount >= 1);

    const stat = sdk.diff({ statOnly: true });
    assert.equal(stat.ok, true);
    assert.ok(!stat.diff.includes(".env"), "stat diff leaked denied .env name");
    assert.ok(stat.hiddenCount >= 1);

    assert.equal(sdk.show("--output=x").ok, false);
    assert.equal(sdk.show("HEAD", ".env").ok, false);
    assert.equal(sdk.show("HEAD", "../outside").ok, false);
    const sh = sdk.show("HEAD", "src.txt");
    assert.equal(sh.ok, true);
    assert.match(sh.content, /line one/);
    const headStat = sdk.show("HEAD");
    assert.equal(headStat.ok, true);
    assert.match(headStat.stat, /src\.txt/);

    const bl = sdk.blame("src.txt");
    assert.equal(bl.ok, true);
    assert.ok(Array.isArray(bl.lines) && bl.lines.length >= 1);
    assert.equal(sdk.blame(".env").ok, false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("admin API key: /api/* requires X-Astra-Admin, /ui exempt, client-token fallback", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-adminkey-"));
  try {
    const bridgeDir = makeTempBridgeRoot(tmpBase, "bridge");
    fs.writeFileSync(path.join(bridgeDir, "projects.json"), "{}", "utf8");
    const server = createBridgeServer({
      bridgeRoot: bridgeDir,
      nodeId: "ak",
      authMode: "bearer",
      authToken: "client-tok",
      adminKey: "admin-secret"
    });
    await listenOn(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const noKey = await fetch(`${base}/api/status`);
      assert.equal(noKey.status, 401);
      assert.equal((await noKey.json()).code, "admin_auth_required");
      const wrong = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "nope" } });
      assert.equal(wrong.status, 401);
      const clientTok = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "client-tok" } });
      assert.equal(clientTok.status, 401);
      const good = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } });
      assert.equal(good.status, 200);
      assert.equal((await fetch(`${base}/ui`)).status, 200);
    } finally {
      server.close();
    }

    const bridge2 = makeTempBridgeRoot(tmpBase, "bridge2");
    fs.writeFileSync(path.join(bridge2, "projects.json"), "{}", "utf8");
    const server2 = createBridgeServer({
      bridgeRoot: bridge2,
      nodeId: "ak2",
      authMode: "bearer",
      authToken: "client-tok2"
    });
    await listenOn(server2);
    try {
      const res = await fetch(`http://127.0.0.1:${server2.address().port}/api/status`, {
        headers: { "X-Astra-Admin": "client-tok2" }
      });
      assert.equal(res.status, 200);
    } finally {
      server2.close();
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

function assertAclOwnerOnly(filePath) {
  if (process.platform === "win32") {
    const sys32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
    const out = spawnSync(path.join(sys32, "icacls.exe"), [filePath], { encoding: "utf8" }).stdout || "";
    const who = spawnSync(path.join(sys32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout || "";
    const firstLine = who.split(/\r?\n/).find((l) => l.trim()) || "";
    const sid = String(firstLine.split(",")[1] || "").trim().replace(/^"|"$/g, "");
    const account = String(firstLine.split(",")[0] || "").trim().replace(/^"|"$/g, "");
    assert.ok(sid || account, `无法解析当前用户 SID: ${who}`);
    const outLower = out.toLowerCase();
    assert.ok(
      outLower.includes(sid.toLowerCase()) || (account && outLower.includes(account.toLowerCase())),
      `icacls 输出未包含当前用户 ${account || sid}: ${out}`
    );
    for (const line of out.split(/\r?\n/)) {
      const ace = line.replace(filePath, "");
      assert.ok(!/authenticated users|everyone|\busers\b/i.test(ace), `ACL 中不应出现其他主体: ${line}`);
    }
  } else {
    assert.equal(fs.statSync(filePath).mode & 0o077, 0, `${filePath} 权限应仅属主可读写`);
  }
}

test("secret file ACLs: writeSecretFile + startup hardenSecretFiles restrict to owner", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-acl-"));
  try {
    const fresh = path.join(tmpBase, "fresh-secret.txt");
    writeSecretFile(fresh, "s3cr3t");
    assert.equal(fs.readFileSync(fresh, "utf8"), "s3cr3t");
    assertAclOwnerOnly(fresh);

    const bridgeDir = makeTempBridgeRoot(tmpBase, "bridge");
    fs.writeFileSync(path.join(bridgeDir, "projects.json"), "{}", "utf8");
    const server = createBridgeServer({ bridgeRoot: bridgeDir, nodeId: "acl", authMode: "none" });
    await listenOn(server);
    try {
      assertAclOwnerOnly(path.join(bridgeDir, "identity.json"));
      assertAclOwnerOnly(path.join(bridgeDir, "settings.json"));
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

async function adminPost(baseUrl, apiPath, body, adminKey) {
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Astra-Admin": adminKey },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("secrets rotate: client/join/admin rotation updates memory + file", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rotate-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  // 模拟 entrypoint/tray：密钥来自 bridgeRoot 下的文件
  fs.writeFileSync(path.join(bridgeState, "token.txt"), "file-tok", "utf8");
  fs.writeFileSync(path.join(bridgeState, "join-token.txt"), "join-tok", "utf8");
  fs.writeFileSync(path.join(bridgeState, "admin-key.txt"), "admin-secret", "utf8");
  fs.writeFileSync(path.join(bridgeState, "mcp-path.txt"), "a".repeat(64), "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "rot",
    authMode: "bearer",
    authToken: "file-tok",
    joinToken: "join-tok",
    adminKey: "admin-secret"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const st0 = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } }).then((r) => r.json());
    assert.deepEqual(st0.rotatable, { client: true, join: true, admin: true, mcpPath: true });

    const bad = await adminPost(base, "/api/secrets/rotate", { kind: "bogus" }, "admin-secret");
    assert.equal(bad.status, 400);

    const rotClient = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "admin-secret");
    assert.equal(rotClient.status, 200);
    const newClient = rotClient.body.value;
    assert.match(newClient, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(path.join(bridgeState, "token.txt"), "utf8"), newClient);
    assert.equal((await rpc(base, "file-tok", "tools/list")).status, 401);
    assert.equal((await rpc(base, newClient, "tools/list")).status, 200);

    const rotJoin = await adminPost(base, "/api/secrets/rotate", { kind: "join" }, "admin-secret");
    assert.equal(rotJoin.status, 200);
    const newJoin = rotJoin.body.value;
    assert.equal(fs.readFileSync(path.join(bridgeState, "join-token.txt"), "utf8"), newJoin);
    const st1 = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } }).then((r) => r.json());
    assert.equal(st1.joinToken, newJoin);

    const rotAdmin = await adminPost(base, "/api/secrets/rotate", { kind: "admin" }, "admin-secret");
    assert.equal(rotAdmin.status, 200);
    const newAdmin = rotAdmin.body.value;
    assert.equal(fs.readFileSync(path.join(bridgeState, "admin-key.txt"), "utf8"), newAdmin);
    const oldKey = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "admin-secret" } });
    assert.equal(oldKey.status, 401);
    const newKey = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": newAdmin } });
    assert.equal(newKey.status, 200);
    // 密钥值不出现在日志里
    const st2 = await newKey.json();
    assert.equal(JSON.stringify(st2.logs).includes(newAdmin), false);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("secrets rotate: env-pinned secret -> 409 and rotatable=false", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pinned-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  // 没有任何密钥文件 → 值完全由 env 固定
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "pin",
    authMode: "bearer",
    authToken: "pinned-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const res = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "pinned-tok");
    assert.equal(res.status, 409);
    assert.match(res.body.error, /环境变量固定/);
    const st = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "pinned-tok" } }).then((r) => r.json());
    assert.deepEqual(st.rotatable, { client: false, join: false, admin: false, mcpPath: false });

    // 文件存在但内容与当前值不一致（如手动改过文件）→ 仍视为 env 固定
    fs.writeFileSync(path.join(bridgeState, "token.txt"), "different-tok", "utf8");
    const res2 = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "pinned-tok");
    assert.equal(res2.status, 409);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("secrets rotate: admin fallback follows rotated client token", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-admfb-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  fs.writeFileSync(path.join(bridgeState, "token.txt"), "fb-tok", "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "fb",
    authMode: "bearer",
    authToken: "fb-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 未设独立管理密钥 → 管理密钥回退为客户端 Token
    const before = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "fb-tok" } });
    assert.equal(before.status, 200);
    const rot = await adminPost(base, "/api/secrets/rotate", { kind: "client" }, "fb-tok");
    assert.equal(rot.status, 200);
    const newTok = rot.body.value;
    const oldAsAdmin = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": "fb-tok" } });
    assert.equal(oldAsAdmin.status, 401);
    const newAsAdmin = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": newTok } });
    assert.equal(newAsAdmin.status, 200);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("publicConsole via POST /api/settings toggles public-Host access to /ui", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-pubset-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const token = "pubset-tok";
  const pub = "https://astra.example.com";
  const prevEnv = process.env.ASTRA_PUBLIC_CONSOLE;
  delete process.env.ASTRA_PUBLIC_CONSOLE;

  // 不传 options.publicConsole：走 settings/env 回退路径
  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "ps",
    authMode: "bearer",
    authToken: token,
    publicUrl: pub
  });
  await listenOn(server);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const pubUi = () =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: "/ui", method: "GET", headers: { host: "astra.example.com", "x-forwarded-for": "1.2.3.4" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });

  try {
    assert.equal(await pubUi(), 403);
    const on = await adminPost(base, "/api/settings", { publicConsole: true }, token);
    assert.equal(on.status, 200);
    assert.equal(await pubUi(), 200);
    const st = await fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": token } }).then((r) => r.json());
    assert.equal(st.settings.publicConsole, true);
    assert.equal(st.publicConsole, true);
    const off = await adminPost(base, "/api/settings", { publicConsole: false }, token);
    assert.equal(off.status, 200);
    assert.equal(await pubUi(), 403);
  } finally {
    if (prevEnv === undefined) delete process.env.ASTRA_PUBLIC_CONSOLE;
    else process.env.ASTRA_PUBLIC_CONSOLE = prevEnv;
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("settings.publicUrl takes precedence over ASTRA_PUBLIC_URL env", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-puburl-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");

  const token = "envtok";
  const prevEnv = process.env.ASTRA_PUBLIC_URL;
  process.env.ASTRA_PUBLIC_URL = "https://env.example.com";

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "eu",
    authMode: "bearer",
    authToken: token
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const getStatus = () => fetch(`${base}/api/status`, { headers: { "X-Astra-Admin": token } }).then((r) => r.json());

  try {
    const st0 = await getStatus();
    assert.equal(st0.publicMcpUrl, "https://env.example.com/mcp");

    const saved = await adminPost(base, "/api/settings", { publicUrl: "https://cfg.example.com" }, token);
    assert.equal(saved.status, 200);
    const st1 = await getStatus();
    assert.equal(st1.publicMcpUrl, "https://cfg.example.com/mcp");
  } finally {
    if (prevEnv === undefined) delete process.env.ASTRA_PUBLIC_URL;
    else process.env.ASTRA_PUBLIC_URL = prevEnv;
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});


function rawHttpRequest(port, reqPath, { method = "POST", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(body, "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          "Content-Length": buf.length,
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = res.headers["content-encoding"] || "";
          const text = enc === "gzip" ? zlib.gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8");
          resolve({ status: res.statusCode, headers: res.headers, rawBytes: rawBuf.length, text });
        });
      }
    );
    req.on("error", reject);
    if (buf.length > 0) req.write(buf);
    req.end();
  });
}

test("MCP Vary header merging: allowed Origin + gzip preserves both Accept-Encoding and Origin", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-vary-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  const secret = "d".repeat(64);

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "vary-node",
    authMode: "bearer",
    authToken: "vary-tok",
    mcpPathToken: secret
  });
  await listenOn(server);
  const { port } = server.address();

  try {
    for (const [reqPath, authHeaders] of [
      ["/mcp", { Authorization: "Bearer vary-tok" }],
      [`/mcp/${secret}`, {}]
    ]) {
      const gzRes = await rawHttpRequest(port, reqPath, {
        headers: {
          "Content-Type": "application/json",
          Origin: "https://gemini.google.com",
          "Accept-Encoding": "gzip",
          ...authHeaders
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers["content-encoding"], "gzip");
      assert.equal(gzRes.headers["access-control-allow-origin"], "https://gemini.google.com");
      assert.equal(gzRes.headers["vary"], "Accept-Encoding, Origin");
      assert.equal(JSON.parse(gzRes.text).result.tools.length, 5);

      const smallRes = await rawHttpRequest(port, reqPath, {
        headers: {
          "Content-Type": "application/json",
          Origin: "https://gemini.google.com",
          "Accept-Encoding": "gzip",
          ...authHeaders
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
      });
      assert.equal(smallRes.status, 200);
      assert.equal(smallRes.headers["content-encoding"], undefined);
      assert.equal(smallRes.headers["vary"], "Origin");
    }
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("MCP JSON-RPC 2.0 hygiene: non-object/batch -32600, hasOwn id notifications 202, Content-Type enforcement", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-rpc-hygiene-"));
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  fs.writeFileSync(path.join(bridgeState, "projects.json"), "{}", "utf8");
  const secret = "e".repeat(64);

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    nodeId: "rpc-hygiene",
    authMode: "bearer",
    authToken: "rpc-tok",
    mcpPathToken: secret
  });
  await listenOn(server);
  const { port } = server.address();

  try {
    // (c) Top-level null, [], batch array, primitives, and methodless object return 400 + -32600
    for (const rawBody of [
      "null",
      "[]",
      JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
      "123",
      "true",
      JSON.stringify("hello"),
      "{}",
      JSON.stringify({ jsonrpc: "2.0", id: 1 })
    ]) {
      const res = await rawHttpRequest(port, `/mcp/${secret}`, {
        headers: { "Content-Type": "application/json" },
        body: rawBody
      });
      assert.equal(res.status, 400, `expected 400 for body ${rawBody}`);
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.jsonrpc, "2.0");
      assert.equal(parsed.error.code, -32600, `expected -32600 for body ${rawBody}`);
    }

    // Notifications without "id" (and client responses without "method") return 202 empty body
    for (const notifObj of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } },
      { jsonrpc: "2.0", method: "custom/progress", params: {} },
      { jsonrpc: "2.0", id: 99, result: {} }
    ]) {
      const res = await rawHttpRequest(port, `/mcp/${secret}`, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notifObj)
      });
      assert.equal(res.status, 202);
      assert.equal(res.headers["content-length"], "0");
      assert.equal(res.text, "");
    }

    // Explicit "id": null is treated as a normal request, NOT a notification
    const nullIdPing = await rawHttpRequest(port, `/mcp/${secret}`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })
    });
    assert.equal(nullIdPing.status, 200);
    assert.deepEqual(JSON.parse(nullIdPing.text), { jsonrpc: "2.0", id: null, result: {} });

    const nullIdUnknown = await rawHttpRequest(port, `/mcp/${secret}`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "notifications/initialized" })
    });
    assert.equal(nullIdUnknown.status, 200);
    const nullIdUnknownJson = JSON.parse(nullIdUnknown.text);
    assert.equal(nullIdUnknownJson.id, null);
    assert.equal(nullIdUnknownJson.error.code, -32601);

    // (d) Non-JSON or missing Content-Type is rejected on both /mcp and /mcp/<secret>
    const validBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    for (const [reqPath, authHeaders] of [
      ["/mcp", { Authorization: "Bearer rpc-tok" }],
      [`/mcp/${secret}`, {}]
    ]) {
      for (const ctHeaders of [
        {},
        { "Content-Type": "text/plain" },
        { "Content-Type": "application/x-www-form-urlencoded" }
      ]) {
        const badCt = await rawHttpRequest(port, reqPath, {
          headers: { Origin: "https://gemini.google.com", ...authHeaders, ...ctHeaders },
          body: validBody
        });
        assert.equal(badCt.status, 415);
        assert.equal(badCt.headers["access-control-allow-origin"], "https://gemini.google.com");
        assert.equal(JSON.parse(badCt.text).error.code, -32600);
      }

      const okCharset = await rawHttpRequest(port, reqPath, {
        headers: { "Content-Type": "application/json; charset=utf-8", ...authHeaders },
        body: validBody
      });
      assert.equal(okCharset.status, 200);
    }

    // Wrong capability secret still returns 404 before Content-Type check; unauth /mcp returns 401 first
    const wrongCapPlain = await rawHttpRequest(port, `/mcp/${"f".repeat(64)}`, {
      headers: { "Content-Type": "text/plain" },
      body: validBody
    });
    assert.equal(wrongCapPlain.status, 404);

    const unauthPlain = await rawHttpRequest(port, "/mcp", {
      headers: { "Content-Type": "text/plain" },
      body: validBody
    });
    assert.equal(unauthPlain.status, 401);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("expectedHashes strict fail-closed validation and multi-prefix ././ path normalization", async () => {
  assert.equal(normalizeExpectedHashes(undefined), null);
  assert.equal(normalizeExpectedHashes(null), null);
  for (const invalid of ["", "   ", 123, 0, true, false, "123", "true", "null", '"str"', { "app.js": "" }, { "app.js": 123 }]) {
    assert.throws(() => normalizeExpectedHashes(invalid), /Invalid expectedHashes/);
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "astra-lock-strict-"));
  const repo = path.join(tmpBase, "repo");
  const bridgeState = makeTempBridgeRoot(tmpBase, "bridge");
  initTempGitRepo(repo);

  const projectsConfig = path.join(bridgeState, "projects.json");
  fs.writeFileSync(projectsConfig, JSON.stringify({ demo: { root: repo, mode: "direct", sdks: ["git"] } }), "utf8");

  const server = createBridgeServer({
    bridgeRoot: bridgeState,
    projectsConfigPath: projectsConfig,
    nodeId: "strict-lock",
    authMode: "bearer",
    authToken: "strict-tok"
  });
  await listenOn(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = "--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-export const answer = 41;\n+export const answer = 99;\n";

  try {
    for (const badLock of ["", "   ", 123, true, "123", "null", { "app.js": "" }]) {
      const res = (await rpc(base, "strict-tok", "tools/call", {
        name: "apply_patch",
        arguments: { project: "demo", patch, expectedHashes: badLock }
      })).body.result;
      assert.equal(res.isError, true, `expected isError for expectedHashes=${JSON.stringify(badLock)}`);
      assert.match(res.content[0].text, /Invalid expectedHashes/);
    }
    // Verify file on disk was never modified when invalid expectedHashes rejected the patch
    assert.equal(fs.readFileSync(path.join(repo, "app.js"), "utf8"), "export const answer = 41;\n");

    // Multi-layer ././ prefix normalization in snapshot knownHashes and patch expectedHashes
    const snap0 = (await rpc(base, "strict-tok", "tools/call", {
      name: "pull_snapshot",
      arguments: { project: "demo", paths: ["././app.js"], includeContent: false }
    })).body.result.structuredContent;
    assert.equal(snap0.files.length, 1);
    const appSha = snap0.files[0].sha256;

    const snapDedup = (await rpc(base, "strict-tok", "tools/call", {
      name: "pull_snapshot",
      arguments: {
        project: "demo",
        includeContent: false,
        knownHashes: [{ path: "././app.js", hash: appSha }, { path: "././gone.js", hash: "0".repeat(64) }]
      }
    })).body.result.structuredContent;
    assert.ok(snapDedup.unchangedPaths.includes("app.js"));
    assert.deepEqual(snapDedup.deleted, ["gone.js"]);

    const okMultiDot = (await rpc(base, "strict-tok", "tools/call", {
      name: "apply_patch",
      arguments: {
        project: "demo",
        patch,
        expectedHashes: [{ path: "././app.js", hash: appSha }],
        dryRun: true
      }
    })).body.result.structuredContent;
    assert.equal(okMultiDot.ok, true, okMultiDot.error);
  } finally {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
