import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyPatch, listBackups, rollbackBackup } from "../src/patch.mjs";

const reserve = 64 * 1024 * 1024;
const full = () => Object.assign(new Error("write failed"), { code: "ENOSPC" });

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "astra-space-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  const cfg = { root, id: "demo", mode: "direct" };
  const file = name => path.join(root, name);
  const patch = ["a", "b"].map(name => {
    fs.writeFileSync(file(name), "old\n");
    return `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+new\n`;
  }).join("");
  return { base, root, file, apply: () => applyPatch(base, cfg, { patch }),
    rollback: (id, confirmation) => rollbackBackup(base, cfg, id, confirmation),
    contents: () => ["a", "b"].map(name => fs.readFileSync(file(name), "utf8")) };
}

function separateVolumes(t, root, free) {
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (folder, options) => {
    const result = stat(folder, options);
    if (folder === root && !options?.bigint) result.dev += 1;
    return result;
  });
  return t.mock.method(fs, "statfsSync", folder => ({ bsize: 1, bavail: free(folder === root) }));
}

test("patch and rollback can back up read-only files", t => {
  const f = fixture(t);
  fs.chmodSync(f.file("a"), 0o444);
  const applied = f.apply();
  assert.equal(applied.ok, true, applied.error);
  assert.deepEqual(f.contents(), ["new\n", "new\n"]);
  fs.chmodSync(f.file("b"), 0o444);
  const result = f.rollback(applied.backupId);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
});

test("rollback confirms oversized edits and saves a complete recovery point", t => {
  const f = fixture(t);
  const { backupId } = f.apply();
  fs.truncateSync(f.file("b"), reserve);
  fs.appendFileSync(f.file("b"), "x");
  const blocked = f.rollback(backupId);
  assert.deepEqual(blocked.conflicts.map(e => e.path), ["b"]);
  assert.equal(listBackups(f.base).length, 1);
  const space = t.mock.method(fs, "statfsSync", () => ({ bsize: 1, bavail: 2 * reserve - 1 }));
  assert.throws(() => f.rollback(backupId, blocked.confirmation), /备份目录.*空间不足/);
  assert.equal(fs.statSync(f.file("b")).size, reserve + 1);
  space.mock.restore();
  const result = f.rollback(backupId, blocked.confirmation);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
  assert.equal(f.rollback(result.recoveryId).ok, true);
  assert.equal(fs.statSync(f.file("b")).size, reserve + 1);
  const fd = fs.openSync(f.file("b"), "r");
  try {
    const tail = Buffer.alloc(1);
    fs.readSync(fd, tail, 0, 1, reserve);
    assert.equal(tail.toString(), "x");
  } finally {
    fs.closeSync(fd);
  }
});

test("patch refuses oversized originals before backup", t => {
  const f = fixture(t);
  fs.truncateSync(f.file("b"), reserve + 1);
  assert.throws(f.apply, /单文件超过 64 MiB/);
  assert.equal(fs.statSync(f.file("b")).size, reserve + 1);
  assert.equal(fs.readFileSync(f.file("a"), "utf8"), "old\n");
  assert.deepEqual(listBackups(f.base), []);
});

test("patch stops on unavailable disk statistics or insufficient backup space", t => {
  const f = fixture(t);
  const fault = t.mock.method(fs, "statfsSync", () => { throw new Error("EIO"); });
  assert.throws(f.apply, /无法检查.*可用空间/);
  fault.mock.restore();
  separateVolumes(t, f.root, project => project ? 2 * reserve : reserve + 100);
  assert.throws(f.apply, /备份目录.*空间不足/);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
  assert.deepEqual(listBackups(f.base), []);
});

test("patch and rollback reserve room for all files on the project volume", t => {
  const f = fixture(t);
  let free = reserve + 7;
  separateVolumes(t, f.root, project => project ? free : 2 * reserve);
  assert.throws(f.apply, /项目目录.*空间不足/);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
  free = 2 * reserve;
  const applied = f.apply();
  assert.equal(applied.ok, true, applied.error);
  free = reserve + 7;
  assert.throws(() => f.rollback(applied.backupId), /项目目录.*空间不足/);
  assert.deepEqual(f.contents(), ["new\n", "new\n"]);
  assert.equal(listBackups(f.base).length, 1);
  free = 2 * reserve;
  assert.equal(f.rollback(applied.backupId).ok, true);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
});

test("backup flush failure prevents patch and recovery writes", t => {
  const f = fixture(t);
  fs.chmodSync(f.file("a"), 0o444);
  const fault = t.mock.method(fs, "fsyncSync", () => { throw full(); });
  assert.throws(f.apply, /ENOSPC/);
  assert.equal(fs.statSync(f.file("a")).mode & 0o200, 0);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
  fault.mock.restore();
  const applied = f.apply();
  assert.equal(applied.ok, true, applied.error);
  t.mock.method(fs, "fsyncSync", () => { throw full(); });
  fs.chmodSync(f.file("a"), 0o444);
  assert.throws(() => f.rollback(applied.backupId), /ENOSPC/);
  assert.equal(fs.statSync(f.file("a")).mode & 0o200, 0);
  assert.deepEqual(f.contents(), ["new\n", "new\n"]);
  assert.equal(listBackups(f.base).find(m => m.backupId === applied.backupId).status, "completed");
});

test("persistent ENOSPC after git writes leaves the ready manifest recoverable", t => {
  const f = fixture(t);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.basename(dest) === "manifest.json" && f.contents()[0] === "new\n") throw full();
    return rename(src, dest);
  });
  const result = f.apply();
  fault.mock.restore();
  assert.equal(result.ok, false);
  assert.match(result.error, /ENOSPC/);
  assert.equal(listBackups(f.base).find(m => m.backupId === result.backupId).recoverable, true);
  const blocked = f.rollback(result.backupId);
  assert.ok(blocked.confirmation);
  assert.equal(f.rollback(result.backupId, blocked.confirmation).ok, true);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
});

test("interrupted rollback checks free space again before reusing a recovery point", t => {
  const f = fixture(t);
  const applied = f.apply();
  assert.equal(applied.ok, true, applied.error);
  const link = fs.linkSync;
  const fault = t.mock.method(fs, "linkSync", (src, dest) => {
    if (dest === f.file("b") && path.basename(src).startsWith(".astra-")) throw full();
    return link(src, dest);
  });
  const interrupted = f.rollback(applied.backupId);
  fault.mock.restore();
  assert.match(interrupted.error, /ENOSPC/);
  assert.deepEqual(interrupted.remaining, ["b"]);
  const low = t.mock.method(fs, "statfsSync", () => ({ bsize: 4096, bavail: 0 }));
  assert.throws(() => f.rollback(applied.backupId), /空间不足/);
  assert.deepEqual(f.contents(), ["old\n", "new\n"]);
  assert.deepEqual(listBackups(f.base).find(m => m.backupId === applied.backupId).remaining, ["b"]);
  low.mock.restore();
  const done = f.rollback(applied.backupId);
  assert.equal(done.ok, true, done.error);
  assert.equal(done.recoveryId, interrupted.recoveryId);
  assert.deepEqual(f.contents(), ["old\n", "old\n"]);
});
