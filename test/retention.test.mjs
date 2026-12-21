import { assertBackupCapacity, removeSelected, retentionPlan } from '../src/retention.mjs';
import { createBridgeServer } from '../src/server.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { applyPatch, rollbackBackup, backupPage, cleanupBackups } from '../src/patch.mjs';

function fixture(t, count) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-retention-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  assert.equal(spawnSync('git', ['init'], { cwd: root }).status, 0);
  const cfg = { id: 'demo', root, mode: 'direct' };
  const file = path.join(root, 'a');
  fs.writeFileSync(file, 'A\n');
  fs.writeFileSync(path.join(base, 'token.txt'), 'test-only');
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-A\n+B\n';
  const result = applyPatch(base, cfg, { patch });
  assert.ok(result.ok, result.error);
  const dir = path.join(base, '.bridge-backup', cfg.id, result.backupId);
  const manifest = d => path.join(d, 'manifest.json');
  const dirs = [dir];
  for (let i = 1; i < count; i++) {
    const m = JSON.parse(fs.readFileSync(manifest(dir)));
    m.createdAt = new Date(Date.parse(m.createdAt) - i * 1000).toISOString();
    m.backupId = m.createdAt.replace(/[:.]/g, '-') + '_abcdef123456';
    m.entryDigest = crypto.hash('sha256', JSON.stringify([m.project, m.backupId, m.kind, m.identity, m.entries]));
    const target = path.join(path.dirname(dir), m.backupId);
    fs.cpSync(dir, target, { recursive: true });
    fs.writeFileSync(manifest(target), JSON.stringify(m));
    dirs.push(target);
  }
  t.mock.method(Date, 'now', () => Date.parse('2100-01-01'));
  return { base, cfg, dirs, file, manifest, id: result.backupId };
}

test('retention scans past page 1 and only removes confirmed managed files', t => {
  const { base, dirs, file, cfg, id } = fixture(t, 53);
  fs.writeFileSync(path.join(dirs[51], 'private'), 'keep');
  const first = backupPage(base);
  assert.equal(first.backups.length, 50);
  assert.equal(first.total, 53);
  assert.equal(first.eligible, 51);
  assert.equal(backupPage(base, 2).backups.length, 3);
  assert.ok(dirs.every(d => fs.existsSync(d)));
  assert.equal(cleanupBackups(base, first.revision).removed, 51);
  assert.equal(fs.readFileSync(path.join(dirs[51], 'private'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
  assert.equal(fs.readFileSync(path.join(base, 'token.txt'), 'utf8'), 'test-only');
  assert.ok(rollbackBackup(base, cfg, id).ok);
  assert.equal(fs.readFileSync(file, 'utf8'), 'A\n');
});

test('damaged manifest blocks cleanup and invalidates an earlier confirmation', t => {
  const { base, dirs, manifest } = fixture(t, 3);
  const preview = backupPage(base);
  fs.writeFileSync(manifest(dirs[0]), '{');
  assert.equal(backupPage(base).blocked, true);
  assert.throws(() => cleanupBackups(base, preview.revision));
  assert.ok(dirs.every(d => fs.existsSync(d)));
});

test('cleanup cannot enter a rollback, even from another process', t => {
  const { base, cfg, id, dirs, file } = fixture(t, 3);
  const { revision } = backupPage(base);
  const copy = fs.copyFileSync;
  let checked = false;
  t.mock.method(fs, 'copyFileSync', (...args) => {
    if (!checked) {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e',
        'import { cleanupBackups } from "./src/patch.mjs"; cleanupBackups(process.argv[1], process.argv[2])', base, revision], { encoding: 'utf8' });
      assert.equal(child.status, 1);
      assert.match(child.stderr, /备份事务正在进行/);
      checked = true;
    }
    return copy(...args);
  });
  const restored = rollbackBackup(base, cfg, id);
  assert.ok(restored.ok, restored.error);
  assert.ok(checked);
  assert.throws(() => cleanupBackups(base, revision), /刷新/);
  assert.ok(dirs.every(d => fs.existsSync(d)));
  assert.equal(fs.readFileSync(file, 'utf8'), 'A\n');
  assert.ok(rollbackBackup(base, cfg, restored.recoveryId).ok);
  assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
});

test('pending transactions and referenced recovery records survive retention', t => {
  const { base, dirs, manifest } = fixture(t, 6);
  function change(i, fields) {
    const file = manifest(dirs[i]);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), ...fields }));
  }
  change(1, { status: 'pending' });
  change(2, { progress: { recoveryId: path.basename(dirs[3]), processed: [], remaining: ['a'] } });
  change(4, { status: 'failed' });
  const page = backupPage(base);
  assert.equal(cleanupBackups(base, page.revision).removed, 1);
  assert.deepEqual(dirs.map(d => fs.existsSync(d)), [true, true, true, true, true, false]);
});

test('admin preview and cleanup fail closed on live configuration corruption and restart', async t => {
  const { base, dirs } = fixture(t, 2);
  const options = { bridgeRoot: base, authMode: 'none', directEnabled: false, advertiseLan: false };
  const server = createBridgeServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/api/backups';
  const preview = await (await fetch(url)).json();
  assert.equal(preview.total, 2);
  const extended = await (await fetch(url + '?reserve=1')).json();
  assert.notEqual(extended.revision, preview.revision);
  const stale = await fetch(url + '/cleanup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: preview.revision, reserve: true }) });
  assert.equal(stale.status, 400);
  assert.ok(dirs.every(d => fs.existsSync(d)));
  const clean = () => fetch(url + '/cleanup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: preview.revision }) });
  for (const name of ['settings.json', 'projects.json']) {
    const file = path.join(base, name);
    const saved = fs.existsSync(file) ? fs.readFileSync(file) : '{}';
    fs.writeFileSync(file, '{');
    const response = await clean();
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /恢复.*重启/);
    assert.throws(() => createBridgeServer(options), /恢复.*重启/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
    assert.ok(dirs.every(d => fs.existsSync(d)));
    fs.writeFileSync(file, saved);
  }
  assert.equal((await (await clean()).json()).removed, 1);
});

test('capacity counts all history before writes, then releases the oldest eligible point', t => {
  const { base, dirs, cfg, id, file } = fixture(t, 3);
  t.mock.restoreAll();
  const stat = fs.lstatSync;
  const large = path.join(dirs[2], 'files', 'a');
  t.mock.method(fs, 'lstatSync', (name, ...args) => {
    const info = stat(name, ...args);
    if (args[0]?.bigint) return info;
    if (name === large) info.size = 1024 ** 3;
    return info;
  });
  const preview = backupPage(base);
  assert.ok(preview.bytes > 1024 ** 3);
  assert.equal(preview.eligible, 1);
  assert.throws(() => rollbackBackup(base, cfg, id), /1 GiB/);
  assert.ok(dirs.every(d => fs.existsSync(d)));
  assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
  assert.equal(cleanupBackups(base, preview.revision).removed, 1);
  assert.equal(fs.existsSync(dirs[2]), false);
  assert.ok(rollbackBackup(base, cfg, id).ok);
});

test('a missing latest payload never displaces the previous usable backup', t => {
  const { base, dirs } = fixture(t, 3);
  fs.unlinkSync(path.join(dirs[0], 'files', 'a'));
  const preview = backupPage(base);
  assert.ok(preview.blocked);
  assert.equal(preview.blockedReason, 'payload');
  assert.equal(preview.backups[0].status, 'payload_missing');
  assert.throws(() => cleanupBackups(base, preview.revision));
  assert.equal(fs.readFileSync(path.join(dirs[1], 'files', 'a'), 'utf8'), 'A\n');
});

test('200 pre-ready failures release capacity for the next patch', t => {
  const { base, cfg, file, dirs, manifest } = fixture(t, 200);
  t.mock.restoreAll();
  for (const [i, dir] of dirs.entries()) {
    const m = JSON.parse(fs.readFileSync(manifest(dir)));
    m.status = 'failed';
    delete m.ready;
    fs.writeFileSync(manifest(dir), JSON.stringify(m));
    if (i % 2) fs.unlinkSync(path.join(dir, 'files', 'a'));
  }
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n';
  assert.throws(() => applyPatch(base, cfg, { patch }), /200/);
  const page = backupPage(base);
  assert.equal(page.total, 200);
  assert.ok(page.eligible > 0);
  assert.equal(cleanupBackups(base, page.revision).removed, page.eligible);
  assert.ok(applyPatch(base, cfg, { patch }).ok);
  assert.equal(fs.readFileSync(file, 'utf8'), 'C\n');
  const next = backupPage(base);
  assert.ok(next.backups.some(b => b.status === 'completed'));
});

for (const step of ['manifest', 'directory']) {
  test('cleanup retries after EACCES removing the ' + step + ' and rejects unrelated missing manifests', t => {
    const { base, dirs, file, manifest } = fixture(t, 2);
    const method = step === 'manifest' ? 'unlinkSync' : 'rmdirSync';
    const original = fs[method];
    const mock = t.mock.method(fs, method, (target, ...args) => {
      if (step === 'manifest' ? path.basename(target) === 'manifest.json' : target.endsWith(path.basename(dirs[1]))) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return original(target, ...args);
    });
    const initial = backupPage(base);
    assert.throws(() => cleanupBackups(base, initial.revision), { code: 'EACCES' });
    mock.mock.restore();
    const retry = backupPage(base);
    assert.equal(retry.blocked, false);
    assert.equal(retry.eligible, 1);
    assert.equal(cleanupBackups(base, retry.revision).removed, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(dirs[0])), [path.basename(dirs[0])]);
    assert.ok(fs.existsSync(manifest(dirs[0])));
    assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
    fs.mkdirSync(dirs[1]);
    const damaged = backupPage(base);
    assert.ok(damaged.blocked);
    assert.throws(() => cleanupBackups(base, damaged.revision));
    assert.ok(fs.existsSync(dirs[1]));
  });
}

test('failed preparations never replace a completed point or a ready interrupted patch', t => {
  const { base, dirs, manifest } = fixture(t, 4);
  for (const i of [0, 1, 2]) {
    const m = JSON.parse(fs.readFileSync(manifest(dirs[i])));
    m.status = 'failed';
    if (i !== 1) delete m.ready;
    fs.writeFileSync(manifest(dirs[i]), JSON.stringify(m));
  }
  fs.writeFileSync(path.join(dirs[2], 'unknown'), 'keep');
  const preview = backupPage(base);
  assert.equal(cleanupBackups(base, preview.revision).removed, 1);
  assert.deepEqual(dirs.map(d => fs.existsSync(d)), [false, true, true, true]);
  assert.ok(backupPage(base).backups.some(b => b.recoverable));
  assert.equal(fs.readFileSync(path.join(dirs[3], 'files', 'a'), 'utf8'), 'A\n');
});

test('persistent ENOSPC on the first manifest leaves only recoverable preparation state', t => {
  const { base, cfg, dirs, file } = fixture(t, 2);
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n';
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (String(target).endsWith('.tmp')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(target, ...args);
  });
  assert.throws(() => applyPatch(base, cfg, { patch }), /ENOSPC/);
  fault.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
  const page = backupPage(base);
  assert.equal(page.blocked, false);
  assert.ok(page.eligible > 0);
  cleanupBackups(base, page.revision);
  assert.deepEqual(fs.readdirSync(path.dirname(dirs[0])), [path.basename(dirs[0])]);
  assert.ok(applyPatch(base, cfg, { patch }).ok);
});

test('960 MiB has a cleanup candidate before a 64 MiB write plus metadata', t => {
  const { base, dirs } = fixture(t, 3);
  t.mock.restoreAll();
  const current = backupPage(base).bytes;
  const stat = fs.lstatSync;
  const large = path.join(dirs[2], 'files', 'a');
  t.mock.method(fs, 'lstatSync', (name, ...args) => {
    const info = stat(name, ...args);
    if (args[0]?.bigint) return info;
    if (name === large && info) info.size += 960 * 1024 ** 2 - current;
    return info;
  });
  const page = backupPage(base);
  const nextWrite = 64 * 1024 ** 2 + 1024;
  assert.throws(() => assertBackupCapacity(base, nextWrite), /1 GiB/);
  assert.equal(page.bytes, 960 * 1024 ** 2);
  assert.equal(page.eligible, 1);
  assert.equal(cleanupBackups(base, page.revision).removed, 1);
  assert.doesNotThrow(() => assertBackupCapacity(base, nextWrite));
  assert.ok(fs.existsSync(dirs[0]));
});

test('reserve preview needs separate confirmation and protects the last point', t => {
  const { base, dirs } = fixture(t, 3);
  t.mock.restoreAll();
  const normal = backupPage(base);
  assert.equal(normal.eligible, 0);
  const reserve = backupPage(base, 1, true);
  assert.equal(reserve.eligible, 2);
  assert.throws(() => cleanupBackups(base, normal.revision, true));
  assert.equal(cleanupBackups(base, reserve.revision, true).removed, 2);
  assert.deepEqual(dirs.map(dir => fs.existsSync(dir)), [true, false, false]);
});

test('staged manifest can be reclaimed after publication fails but unexpected payloads are protected', t => {
  const { base, cfg, dirs } = fixture(t, 1);
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n';
  const rename = fs.renameSync;
  let staged;
  const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (path.basename(src).startsWith('.preparing-')) {
      staged = src;
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return rename(src, dest);
  });
  assert.throws(() => applyPatch(base, cfg, { patch }), /ENOSPC/);
  fault.mock.restore();
  const preview = backupPage(base);
  assert.equal(preview.eligible, 1);
  const unknown = path.join(staged, 'unknown');
  fs.writeFileSync(unknown, 'keep');
  assert.throws(() => cleanupBackups(base, preview.revision));
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'keep');
  fs.unlinkSync(unknown);
  const noRename = t.mock.method(fs, 'renameSync', () => assert.fail('staging must be cleaned in place'));
  assert.equal(cleanupBackups(base, backupPage(base).revision).removed, 1);
  assert.equal(noRename.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(path.dirname(dirs[0])), [path.basename(dirs[0])]);
});

for (const code of ['ENOSPC', 'EDQUOT']) {
  test(`cleanup after ready and failed writes both hit ${code} preserves ready backups`, t => {
    const { base, cfg, dirs, file, manifest } = fixture(t, 2);
    t.mock.restoreAll();
    const interrupted = JSON.parse(fs.readFileSync(manifest(dirs[1])));
    interrupted.status = 'pending';
    assert.equal(interrupted.ready, true);
    fs.writeFileSync(manifest(dirs[1]), JSON.stringify(interrupted));
    const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n';
    const writes = [];
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
      if (path.basename(dest) === 'manifest.json') {
        const m = JSON.parse(fs.readFileSync(src));
        writes.push([m.status, m.ready]);
        if (m.ready || m.status === 'failed') throw Object.assign(new Error('disk full'), { code });
      }
      return rename(src, dest);
    });
    const result = applyPatch(base, cfg, { patch });
    fault.mock.restore();
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(code));
    assert.deepEqual(writes, [['pending', undefined], ['pending', undefined], ['pending', true], ['failed', undefined]]);
    const dir = path.join(path.dirname(dirs[0]), result.backupId);
    const initial = JSON.parse(fs.readFileSync(manifest(dir)));
    assert.equal(initial.status, 'pending');
    assert.equal(initial.ready, undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
    const page = backupPage(base);
    assert.equal(page.eligible, 1);
    fs.writeFileSync(manifest(dir), JSON.stringify({ ...initial, ready: true }));
    assert.throws(() => cleanupBackups(base, page.revision), /刷新/);
    assert.equal(backupPage(base, 1, true).eligible, 0);
    fs.writeFileSync(manifest(dir), JSON.stringify(initial));
    assert.equal(cleanupBackups(base, backupPage(base).revision).removed, 1);
    assert.equal(fs.existsSync(dir), false);
    assert.ok(dirs.every(d => fs.existsSync(manifest(d))));
    assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
    assert.ok(applyPatch(base, cfg, { patch }).ok);
  });
}

test('regular cleanup at 900 MiB reclaims ten recent failed preparations for a 200 MiB write', t => {
  const { base, dirs, manifest, file } = fixture(t, 12);
  t.mock.restoreAll();
  const failed = dirs.slice(0, 10);
  const completed = dirs.slice(10);
  for (const dir of failed) {
    const m = JSON.parse(fs.readFileSync(manifest(dir)));
    m.status = 'failed';
    delete m.ready;
    fs.writeFileSync(manifest(dir), JSON.stringify(m));
  }
  const MiB = 1024 ** 2;
  const payloads = new Set(failed.map(dir => path.join(dir, 'files', 'a')));
  const padding = 900 * MiB - backupPage(base).bytes;
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (name, ...args) => {
    const info = stat(name, ...args);
    if (args[0]?.bigint) return info;
    if (info && payloads.has(name)) {
      info.size += Math.floor(padding / failed.length);
      if (name === path.join(failed[0], 'files', 'a')) info.size += padding % failed.length;
    }
    return info;
  });
  const preview = backupPage(base);
  assert.equal(preview.bytes, 900 * MiB);
  assert.throws(() => assertBackupCapacity(base, 200 * MiB), /1 GiB/);
  assert.equal(preview.eligible, 10);
  assert.equal(cleanupBackups(base, preview.revision).removed, 10);
  assert.doesNotThrow(() => assertBackupCapacity(base, 200 * MiB));
  assert.equal(backupPage(base).total, 2);
  for (const dir of completed) assert.equal(fs.readFileSync(path.join(dir, 'files', 'a'), 'utf8'), 'A\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'B\n');
});

function interruptRecovery(t, f, code, confirmation) {
  const writes = [];
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (path.basename(dest) === 'manifest.json') {
      const m = JSON.parse(fs.readFileSync(src));
      if (m.kind === 'recovery') {
        writes.push(m);
        if (m.status !== 'pending') throw Object.assign(new Error('disk full'), { code });
      }
    }
    return rename(src, dest);
  });
  try {
    assert.throws(() => rollbackBackup(f.base, f.cfg, f.id, confirmation), new RegExp(code));
  } finally {
    fault.mock.restore();
  }
  assert.deepEqual(writes.map(m => m.status), ['pending', 'completed', 'failed']);
  const dir = path.join(path.dirname(f.dirs[0]), writes[0].backupId);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.manifest(dir))), writes[0]);
  return dir;
}

for (const code of ['ENOSPC', 'EDQUOT']) {
  test(`orphan recovery preparation after ${code} can be cleaned without losing the original`, t => {
    const f = fixture(t, 1);
    const dir = interruptRecovery(t, f, code);
    const original = f.manifest(f.dirs[0]);
    const saved = fs.readFileSync(original);
    const pending = JSON.parse(fs.readFileSync(f.manifest(dir)));
    const preview = backupPage(f.base);
    assert.equal(preview.eligible, 1);
    assert.equal(backupPage(f.base, 1, true).eligible, 1);
    const legacy = { ...pending };
    delete legacy.preparing;
    legacy.entryDigest = crypto.hash('sha256', JSON.stringify([legacy.project, legacy.backupId, legacy.kind, legacy.identity, legacy.entries]));
    fs.writeFileSync(f.manifest(dir), JSON.stringify(legacy));
    const protectedPage = backupPage(f.base, 1, true);
    assert.equal(protectedPage.blocked, false);
    assert.equal(protectedPage.eligible, 0);
    fs.writeFileSync(f.manifest(dir), JSON.stringify({ ...pending, ready: true }));
    assert.equal(backupPage(f.base, 1, true).eligible, 0);
    fs.writeFileSync(f.manifest(dir), JSON.stringify(pending));
    fs.writeFileSync(original, JSON.stringify({ ...JSON.parse(saved), recoveryId: pending.backupId }));
    assert.throws(() => cleanupBackups(f.base, preview.revision));
    assert.equal(backupPage(f.base, 1, true).eligible, 0);
    fs.writeFileSync(original, saved);
    const reserve = code === 'EDQUOT';
    assert.equal(cleanupBackups(f.base, backupPage(f.base, 1, reserve).revision, reserve).removed, 1);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
    assert.ok(rollbackBackup(f.base, f.cfg, f.id).ok);
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'A\n');
  });
}

test('200 orphan recovery preparations release the count quota for a new patch', t => {
  const f = fixture(t, 1);
  const dir = interruptRecovery(t, f, 'ENOSPC');
  const m = JSON.parse(fs.readFileSync(f.manifest(dir)));
  assert.equal(m.preparing, true);
  const parent = path.dirname(dir);
  const saved = path.join(f.base, 'original');
  fs.renameSync(f.dirs[0], saved);
  for (let i = 1; i < 200; i++) {
    m.backupId = m.createdAt.replace(/[:.]/g, '-') + '_' + i.toString(16).padStart(12, '0');
    m.entryDigest = crypto.hash('sha256', JSON.stringify([m.project, m.backupId, m.kind, m.identity, m.entries, 'preparing']));
    const copy = path.join(parent, m.backupId);
    fs.cpSync(dir, copy, { recursive: true });
    fs.writeFileSync(f.manifest(copy), JSON.stringify(m));
  }
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n';
  assert.throws(() => applyPatch(f.base, f.cfg, { patch }), /200/);
  const page = backupPage(f.base);
  assert.equal(page.eligible, 200);
  assert.equal(backupPage(f.base, 1, true).eligible, 200);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 200);
  fs.renameSync(saved, f.dirs[0]);
  assert.ok(applyPatch(f.base, f.cfg, { patch }).ok);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'C\n');
});

test('resumed recovery preparation keeps the prior point and its carried values', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const b = path.join(f.cfg.root, 'b');
  fs.writeFileSync(b, 'old\n');
  const patch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-old\n+new\n';
  f.id = applyPatch(f.base, f.cfg, { patch }).backupId;
  const link = fs.linkSync;
  const fault = t.mock.method(fs, 'linkSync', (src, dest) => {
    if (dest === b && path.basename(src).startsWith('.astra-')) throw new Error('interrupted');
    return link(src, dest);
  });
  const first = rollbackBackup(f.base, f.cfg, f.id);
  fault.mock.restore();
  assert.deepEqual(first.remaining, ['b']);
  const prior = path.join(path.dirname(f.dirs[0]), first.recoveryId);
  const priorManifest = fs.readFileSync(f.manifest(prior));
  fs.writeFileSync(b, 'manual\n');
  const conflict = rollbackBackup(f.base, f.cfg, f.id);
  const orphan = interruptRecovery(t, f, 'EDQUOT', conflict.confirmation);
  const carried = JSON.parse(fs.readFileSync(f.manifest(orphan))).entries.find(e => e.path === 'a');
  assert.ok(carried.after);
  const page = backupPage(f.base);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(fs.existsSync(orphan), false);
  assert.deepEqual(fs.readFileSync(f.manifest(prior)), priorManifest);
  assert.equal(fs.readFileSync(path.join(prior, 'files', 'a'), 'utf8'), 'C\n');
  assert.equal(fs.readFileSync(b, 'utf8'), 'manual\n');
  const done = rollbackBackup(f.base, f.cfg, f.id, conflict.confirmation);
  assert.ok(done.ok, done.error);
  assert.ok(rollbackBackup(f.base, f.cfg, done.recoveryId).ok);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'C\n');
  assert.equal(fs.readFileSync(b, 'utf8'), 'manual\n');
});

test('space failure before recovery association cannot evict the source', t => {
  const f = fixture(t, 1);
  let checks = 0;
  const stat = fs.statfsSync;
  const fault = t.mock.method(fs, 'statfsSync', dir => ++checks === 3 ? { bavail: 0, bsize: 1 } : stat(dir));
  const result = rollbackBackup(f.base, f.cfg, f.id);
  fault.mock.restore();
  assert.match(result.error, /空间不足/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  const page = backupPage(f.base, 1, true);
  assert.deepEqual(page.backups.filter(b => b.status === 'completed').map(b => b.backupId), [f.id]);
  assert.equal(cleanupBackups(f.base, page.revision, true).removed, 1);
  assert.ok(rollbackBackup(f.base, f.cfg, f.id).ok);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'A\n');
});

test('unknown tombstone additions after final rmdir failure survive both cleanup modes', t => {
  const f = fixture(t, 3);
  const id = path.basename(f.dirs[2]);
  let target;
  const remove = fs.rmdirSync;
  const fault = t.mock.method(fs, 'rmdirSync', dir => {
    if (dir.endsWith(id)) {
      target = dir;
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return remove(dir);
  });
  assert.throws(() => cleanupBackups(f.base, backupPage(f.base).revision), { code: 'EACCES' });
  fault.mock.restore();
  const nested = path.join(target, 'mystery', 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const unknown = [path.join(target, 'unrelated-user-file.txt'), path.join(nested, 'data.bin')];
  for (const file of unknown) fs.writeFileSync(file, 'keep');
  for (const reserve of [false, true]) {
    const page = backupPage(f.base, 1, reserve);
    assert.equal(page.blocked, false);
    cleanupBackups(f.base, page.revision, reserve);
    for (const file of unknown) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  }
  assert.equal(fs.existsSync(f.dirs[1]), false);
  assert.ok(fs.existsSync(f.dirs[0]));
});

test('200 unverified tombstones with missing or damaged manifests preserve unknown files without consuming backup slots', t => {
  const f = fixture(t, 1);
  const parent = path.dirname(f.dirs[0]);
  const files = [];
  for (let i = 0; i < 200; i++) {
    const dir = path.join(parent, '.deleting-' + f.id.split('_')[0] + '_' + i.toString().padStart(12, '0'));
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    files.push(path.join(dir, 'files', 'a'));
    fs.writeFileSync(files.at(-1), 'partial');
    if (i % 2) fs.writeFileSync(f.manifest(dir), '{');
  }
  const page = backupPage(f.base);
  assert.equal(page.blocked, false);
  assert.equal(page.eligible, 0);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 0);
  assert.ok(files.every(file => fs.existsSync(file)));
  assert.doesNotThrow(() => assertBackupCapacity(f.base, 1));
  assert.ok(rollbackBackup(f.base, f.cfg, f.id).ok);
});

test('failed recovery publication after association remains protected and resumable', t => {
  const f = fixture(t, 1);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (path.basename(dest) === 'manifest.json') {
      const m = JSON.parse(fs.readFileSync(src));
      if (m.kind === 'recovery' && !m.preparing && m.status === 'completed') {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
    }
    return rename(src, dest);
  });
  const result = rollbackBackup(f.base, f.cfg, f.id);
  fault.mock.restore();
  assert.match(result.error, /ENOSPC/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  assert.equal(backupPage(f.base, 1, true).eligible, 0);
  assert.throws(() => rollbackBackup(f.base, f.cfg, result.recoveryId), /仅可还原/);
  const retry = rollbackBackup(f.base, f.cfg, f.id);
  assert.ok(retry.ok, retry.error);
  assert.equal(retry.recoveryId, result.recoveryId);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'A\n');
});

function interruptDeletion(t, f, dirs) {
  const records = f.dirs.map(dir => {
    const manifest = JSON.parse(fs.readFileSync(f.manifest(dir)));
    return { dir, manifest, view: manifest };
  });
  const plan = retentionPlan(records, () => true, true);
  assert.equal(plan.selected.length, dirs.length);
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, 'unlinkSync', name => {
    if (path.basename(name) === 'a') throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return unlink(name);
  });
  for (const record of plan.selected) {
    assert.throws(() => removeSelected({ ...plan, selected: [record] }, plan.summary.revision), { code: 'EACCES' });
  }
  fault.mock.restore();
  const parent = path.dirname(f.dirs[0]);
  return fs.readdirSync(parent).filter(name => name.startsWith('.deleting-') && !name.endsWith('.json')).map(name => path.join(parent, name));
}

test('200 confirmed tombstones resume in batches while referenced entries stay protected', t => {
  const f = fixture(t, 201);
  const dirs = interruptDeletion(t, f, f.dirs.slice(1));
  assert.equal(dirs.length, 200);
  const source = f.manifest(f.dirs[0]);
  const saved = fs.readFileSync(source);
  const id = JSON.parse(fs.readFileSync(f.manifest(dirs[0]))).backupId;
  for (const dir of dirs) fs.unlinkSync(f.manifest(dir));
  assert.throws(() => assertBackupCapacity(f.base, 1), /200/);
  const stale = backupPage(f.base);
  assert.equal(stale.eligible, 200);
  fs.writeFileSync(source, JSON.stringify({ ...JSON.parse(saved), recoveryId: id }));
  assert.throws(() => cleanupBackups(f.base, stale.revision));
  const page = backupPage(f.base);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 199);
  assert.equal(fs.readFileSync(path.join(dirs[0], 'files', 'a'), 'utf8'), 'A\n');
  assert.doesNotThrow(() => assertBackupCapacity(f.base, 1));
  fs.writeFileSync(source, saved);
  assert.equal(cleanupBackups(f.base, backupPage(f.base).revision).removed, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(f.dirs[0])), [f.id]);
});

test('deletion plan excludes later additions and replacements even with a damaged manifest', t => {
  const f = fixture(t, 3);
  const [a, b] = interruptDeletion(t, f, f.dirs.slice(1));
  const unknown = path.join(a, 'files', 'unknown');
  fs.writeFileSync(unknown, 'keep');
  fs.writeFileSync(f.manifest(a), '{');
  const replaced = path.join(b, 'files', 'a');
  fs.writeFileSync(replaced, 'replacement');
  cleanupBackups(f.base, backupPage(f.base).revision);
  assert.equal(fs.existsSync(path.join(a, 'files', 'a')), false);
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(f.manifest(a), 'utf8'), '{');
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'replacement');
  const remaining = backupPage(f.base);
  assert.equal(remaining.total, 3);
  assert.equal(remaining.eligibleBytes, 0);
  assert.equal(remaining.bytes, fs.statSync(f.manifest(f.dirs[0])).size + 2 +
    fs.statSync(unknown).size + fs.statSync(f.manifest(a)).size + fs.statSync(replaced).size);
});

test('missing, malformed or tampered deletion plans never authorize deletion', t => {
  const f = fixture(t, 4);
  const dirs = interruptDeletion(t, f, f.dirs.slice(1));
  fs.unlinkSync(dirs[0] + '.json');
  fs.writeFileSync(dirs[1] + '.json', '{');
  const receipt = JSON.parse(fs.readFileSync(dirs[2] + '.json'));
  receipt[2].push('../unrelated-user-file.txt');
  fs.writeFileSync(dirs[2] + '.json', JSON.stringify(receipt));
  const page = backupPage(f.base, 1, true);
  assert.equal(page.blocked, false);
  assert.equal(cleanupBackups(f.base, page.revision, true).removed, 0);
  for (const dir of dirs) assert.equal(fs.readFileSync(path.join(dir, 'files', 'a'), 'utf8'), 'A\n');
});

for (const receipt of ['valid', 'missing', 'damaged', 'replaced']) {
  test(`quota counts retained payloads after interrupted deletion (${receipt})`, t => {
    const f = fixture(t, 2);
    t.mock.restoreAll();
    const before = backupPage(f.base).bytes;
    const [dir] = interruptDeletion(t, f, f.dirs.slice(1));
    const known = path.join(dir, 'files', 'a');
    const knownBytes = fs.statSync(known).size + fs.statSync(f.manifest(dir)).size;
    if (receipt === 'missing') fs.unlinkSync(dir + '.json');
    if (receipt === 'damaged') fs.writeFileSync(dir + '.json', '{');
    const replaced = receipt === 'replaced';
    const extra = replaced ? known : path.join(dir, 'files', 'unknown.bin');
    const originalSize = replaced ? fs.statSync(known).size : 0;
    fs.writeFileSync(extra, 'keep');
    const stat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (name, ...args) => {
      const info = stat(name, ...args);
      if (name === extra && info && !args[0]?.bigint) info.size = 1024 ** 3;
      return info;
    });
    const page = backupPage(f.base);
    const receiptBytes = receipt === 'missing' ? 0 : fs.statSync(dir + '.json').size;
    assert.equal(page.bytes, before - originalSize + 1024 ** 3 + receiptBytes);
    assert.equal(page.total, 2);
    assert.equal(page.blocked, false);
    assert.equal(page.eligibleBytes, receipt === 'valid' || replaced ? knownBytes - originalSize + receiptBytes : 0);
    assert.throws(() => assertBackupCapacity(f.base, 1), /1 GiB/);
    assert.equal(cleanupBackups(f.base, page.revision).removed, receipt === 'valid' || replaced ? 1 : 0);
    assert.equal(fs.existsSync(known), receipt !== 'valid');
    assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
    const after = backupPage(f.base, 1, true);
    assert.equal(after.bytes, page.bytes - page.eligibleBytes);
    assert.equal(after.eligible, 0);
    assert.throws(() => assertBackupCapacity(f.base, 1), /1 GiB/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  });
}

const previewPatch = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-B\n+C\n';

for (const stage of ['copyFileSync', 'rmSync']) test(`preview crash during ${stage} leaves a reclaimable preparation`, t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { applyPatch } from './src/patch.mjs';
    const stage = '${stage}';
    const original = fs[stage];
    fs[stage] = (...args) => {
      if (stage === 'rmSync' && args[0].includes('preview-')) process.exit(77);
      const result = original(...args);
      if (stage === 'copyFileSync' && args[1].includes('preview-')) process.exit(77);
      return result;
    };
    applyPatch(process.argv[1], JSON.parse(process.argv[2]), { patch: process.argv[3] });
  `, f.base, JSON.stringify(f.cfg), previewPatch], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  // Follow the existing crash recovery procedure only after the child has exited.
  fs.rmdirSync(path.join(f.base, '.bridge-backup.lock'));
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  assert.ok(applyPatch(f.base, f.cfg, { patch: previewPatch }).ok);
});

function failPreviewRemoval(t, f) {
  const remove = fs.rmSync;
  let preview;
  const fault = t.mock.method(fs, 'rmSync', (name, ...args) => {
    if (String(name).includes('preview-')) {
      preview = String(name).split(path.sep).slice(0, String(name).split(path.sep).findIndex(part => part.startsWith('preview-')) + 1).join(path.sep);
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
    return remove(name, ...args);
  });
  try {
    const result = applyPatch(f.base, f.cfg, { patch: previewPatch });
    assert.equal(result.ok, false);
    assert.match(result.error, /EACCES/);
  } catch (error) { if (error.code !== 'EACCES') throw error; }
  finally { fault.mock.restore(); }
  assert.ok(preview);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  return preview;
}

test('preview removal EACCES is retryable with Git attributes', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  fs.writeFileSync(path.join(f.cfg.root, '.gitattributes'), 'a -text\n');
  const preview = failPreviewRemoval(t, f);
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(fs.existsSync(preview), false);
  assert.equal(backupPage(f.base).total, 1);
  assert.ok(applyPatch(f.base, f.cfg, { patch: previewPatch }).ok);
});

test('200 interrupted previews release quota and allow the next patch', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const preview = failPreviewRemoval(t, f);
  const dir = path.dirname(preview);
  const parent = path.dirname(dir);
  const m = JSON.parse(fs.readFileSync(f.manifest(dir)));
  const saved = path.join(f.base, 'original');
  fs.renameSync(f.dirs[0], saved);
  for (let i = 1; i < 200; i++) {
    m.backupId = m.createdAt.replace(/[:.]/g, '-') + '_' + i.toString(16).padStart(12, '0');
    m.entryDigest = crypto.hash('sha256', JSON.stringify([m.project, m.backupId, m.kind, m.identity, m.entries, ['preview', m.preview]]));
    const copy = path.join(parent, m.backupId);
    fs.cpSync(dir, copy, { recursive: true });
    fs.writeFileSync(f.manifest(copy), JSON.stringify(m));
  }
  const apply = () => applyPatch(f.base, f.cfg, { patch: previewPatch });
  assert.throws(apply, /200/);
  const page = backupPage(f.base);
  assert.equal(page.total, 200);
  assert.equal(page.eligible, 200);
  assert.equal(page.eligibleBytes, page.bytes);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 200);
  assert.equal(backupPage(f.base).bytes, 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  fs.renameSync(saved, f.dirs[0]);
  assert.ok(apply().ok);
});

test('preview ownership excludes added and replaced files and forged preview directories', t => {
  const f = fixture(t, 1);
  const preview = failPreviewRemoval(t, f);
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  const forged = path.join(path.dirname(preview), 'preview-' + crypto.randomUUID());
  fs.mkdirSync(forged);
  const files = [path.join(forged, 'a'), path.join(preview, 'unknown'), path.join(preview, 'a')];
  for (const file of files) fs.writeFileSync(file, 'keep');
  assert.throws(() => cleanupBackups(f.base, page.revision));
  for (const reserve of [false, true]) {
    const next = backupPage(f.base, 1, reserve);
    assert.equal(next.eligible, 0);
    assert.equal(cleanupBackups(f.base, next.revision, reserve).removed, 0);
    for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  }
});

test('preview snapshot ENOSPC after the initial manifest still permits cleanup', t => {
  const f = fixture(t, 1);
  const rename = fs.renameSync;
  let writes = 0;
  const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (path.basename(dest) === 'manifest.json' && ++writes > 1) {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return rename(src, dest);
  });
  const result = applyPatch(f.base, f.cfg, { patch: previewPatch });
  fault.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(writes, 3);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  assert.equal(cleanupBackups(f.base, backupPage(f.base).revision).removed, 1);
  assert.ok(applyPatch(f.base, f.cfg, { patch: previewPatch }).ok);
});

function interruptedPreview(t, patch = previewPatch, setup = () => {}) {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  patch = setup(f) ?? patch;
  const originalBytes = backupPage(f.base).bytes;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import fs from 'node:fs';
    import path from 'node:path';
    const run = cp.spawnSync;
    cp.spawnSync = (cmd, args, opts) => {
      const result = run(cmd, args, opts);
      if (cmd === 'git' && args.includes('apply') && opts.cwd.includes('preview-') && result.status === 0) {
        if (fs.readFileSync(path.join(opts.cwd, 'a'), 'utf8') !== 'C\\n') process.exit(78);
        process.exit(77);
      }
      return result;
    };
    syncBuiltinESMExports();
    const { applyPatch } = await import('./src/patch.mjs');
    console.error(applyPatch(process.argv[1], JSON.parse(process.argv[2]), { patch: process.argv[3] }).error);
  `, f.base, JSON.stringify(f.cfg), patch], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  fs.rmdirSync(path.join(f.base, '.bridge-backup.lock'));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  const roots = fs.readdirSync(f.base);
  const low = t.mock.method(fs, 'statfsSync', () => ({ bsize: 1, bavail: 4096 }));
  const copy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('no replay space'); });
  return { f, roots, low, copy, originalBytes };
}

for (const modified of [false, true]) test(`Git preview exits before output hashes are saved (modified=${modified})`, t => {
  const { f, roots, low, copy, originalBytes } = interruptedPreview(t);
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  const parent = path.dirname(f.dirs[0]);
  const dir = path.join(parent, fs.readdirSync(parent).find(id => id !== f.id));
  const m = JSON.parse(fs.readFileSync(f.manifest(dir)));
  assert.equal(m.entries[0].after, undefined);
  assert.equal(m.ready, undefined);
  const preview = path.join(dir, m.preview.name);
  const output = path.join(preview, 'a');
  assert.equal(fs.readFileSync(output, 'utf8'), 'C\n');
  if (modified) {
    fs.writeFileSync(output, 'X\n');
    assert.throws(() => cleanupBackups(f.base, page.revision));
    assert.equal(backupPage(f.base, 1, true).eligible, 0);
    assert.equal(fs.readFileSync(output, 'utf8'), 'X\n');
    fs.writeFileSync(output, 'C\n');
    const unknown = path.join(preview, 'unknown');
    fs.writeFileSync(unknown, 'keep');
    const blocked = backupPage(f.base);
    assert.equal(cleanupBackups(f.base, blocked.revision).removed, 0);
    assert.equal(fs.readFileSync(unknown, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
    return;
  }
  assert.equal(page.eligibleBytes, page.bytes - originalBytes);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(backupPage(f.base).bytes, originalBytes);
  assert.deepEqual(fs.readdirSync(f.base), roots);
  assert.equal(copy.mock.callCount(), 0);
  low.mock.restore();
  copy.mock.restore();
  assert.ok(applyPatch(f.base, f.cfg, { patch: previewPatch }).ok);
});

test('low-space cleanup resumes after receipt publication without creating replay scratch', t => {
  const { f, roots, copy, originalBytes } = interruptedPreview(t);
  const page = backupPage(f.base);
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, 'unlinkSync', name => {
    if (name.includes('.deleting-') && name.includes('preview-')) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return unlink(name);
  });
  assert.throws(() => cleanupBackups(f.base, page.revision), { code: 'EACCES' });
  fault.mock.restore();
  assert.deepEqual(fs.readdirSync(f.base), roots);
  const retry = backupPage(f.base);
  assert.equal(retry.eligible, 1);
  assert.equal(cleanupBackups(f.base, retry.revision).removed, 1);
  assert.equal(backupPage(f.base).bytes, originalBytes);
  assert.deepEqual(fs.readdirSync(f.base), roots);
  assert.equal(copy.mock.callCount(), 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
});

test('low-space verification covers multiple targets and an added file without a final newline', t => {
  const patch = previewPatch + '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+new\n\\ No newline at end of file\n';
  const { f, roots, copy, originalBytes } = interruptedPreview(t, patch);
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(backupPage(f.base).bytes, originalBytes);
  assert.deepEqual(fs.readdirSync(f.base), roots);
  assert.equal(copy.mock.callCount(), 0);
  assert.equal(fs.existsSync(path.join(f.cfg.root, 'new.txt')), false);
});

test('low-space verification hashes unchanged ranges between multiple hunks', t => {
  const patch = previewPatch + '--- a/multi\n+++ b/multi\n@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n@@ -5,2 +5,2 @@\n five\n-six\n+SIX\n';
  const source = 'one\ntwo\nthree\nfour\nfive\nsix\n';
  const { f, copy } = interruptedPreview(t, patch, f => fs.writeFileSync(path.join(f.cfg.root, 'multi'), source));
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  const parent = path.dirname(f.dirs[0]);
  const dir = path.join(parent, fs.readdirSync(parent).find(id => id !== f.id));
  const output = path.join(dir, JSON.parse(fs.readFileSync(f.manifest(dir))).preview.name, 'multi');
  fs.writeFileSync(output, 'ONE\ntwo\nTHREE\nfour\nfive\nSIX\n');
  assert.throws(() => cleanupBackups(f.base, page.revision));
  assert.equal(backupPage(f.base).eligible, 0);
  assert.equal(fs.readFileSync(path.join(f.cfg.root, 'multi'), 'utf8'), source);
  assert.equal(copy.mock.callCount(), 0);
});

for (const kind of ['offset', 'binary', 'quoted']) {
  test(`real git diff ${kind} output is reclaimable after interruption`, t => {
    const rel = kind === 'quoted' ? '中文.txt' : 'extra';
    const binary = kind === 'binary';
    const before = binary ? Buffer.from([0, 1, 2, 3]) : Buffer.from('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n');
    const after = binary ? Buffer.from([0, 9, 8, 7]) : Buffer.from(before.toString().replace('five', 'FIVE'));
    const prefix = kind === 'offset' ? Buffer.from('prefix\n') : Buffer.alloc(0);
    const { f, copy, originalBytes } = interruptedPreview(t, null, f => {
      const git = (...args) => {
        const run = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.quotePath=true', ...args], { cwd: f.cfg.root, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        return run.stdout;
      };
      const file = path.join(f.cfg.root, rel);
      fs.writeFileSync(file, before);
      git('add', '--', rel);
      fs.writeFileSync(file, after);
      const diff = git('diff', '--binary', '--', rel);
      if (binary) assert.match(diff, /GIT binary patch/);
      if (kind === 'quoted') assert.match(diff, /\+\+\+ "b\//);
      fs.writeFileSync(file, Buffer.concat([prefix, before]));
      return previewPatch + diff;
    });
    const parent = path.dirname(f.dirs[0]);
    const dir = path.join(parent, fs.readdirSync(parent).find(id => id !== f.id));
    const output = path.join(dir, JSON.parse(fs.readFileSync(f.manifest(dir))).preview.name, rel);
    const expected = Buffer.concat([prefix, after]);
    assert.deepEqual(fs.readFileSync(output), expected);
    const page = backupPage(f.base);
    assert.equal(page.eligible, 1);
    fs.writeFileSync(output, Buffer.alloc(expected.length, 88));
    assert.throws(() => cleanupBackups(f.base, page.revision));
    assert.equal(backupPage(f.base, 1, true).eligible, 0);
    fs.writeFileSync(output, expected);
    assert.equal(cleanupBackups(f.base, backupPage(f.base).revision).removed, 1);
    assert.equal(backupPage(f.base).bytes, originalBytes);
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.root, rel)), Buffer.concat([prefix, before]));
    assert.equal(copy.mock.callCount(), 0);
  });
}

test('orphan receipt after exit before rename is accounted and reclaimed', t => {
  const f = fixture(t, 2);
  t.mock.restoreAll();
  const initial = backupPage(f.base, 1, true);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { cleanupBackups } from './src/patch.mjs';
    fs.renameSync = () => process.exit(77);
    cleanupBackups(process.argv[1], process.argv[2], true);
  `, f.base, initial.revision], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  fs.rmdirSync(path.join(f.base, '.bridge-backup.lock'));
  const parent = path.dirname(f.dirs[0]);
  const receipt = path.join(parent, fs.readdirSync(parent).find(n => n.endsWith('.json')));
  const page = backupPage(f.base);
  assert.equal(page.bytes, initial.bytes + fs.statSync(receipt).size);
  const saved = fs.readFileSync(receipt);
  fs.writeFileSync(receipt, 'keep');
  assert.throws(() => cleanupBackups(f.base, page.revision));
  const invalid = backupPage(f.base);
  assert.equal(invalid.bytes, initial.bytes + 4);
  assert.equal(invalid.eligible, 0);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'keep');
  fs.writeFileSync(receipt, saved);
  const retry = backupPage(f.base);
  assert.equal(retry.eligible, 1);
  assert.equal(cleanupBackups(f.base, retry.revision).removed, 1);
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(backupPage(f.base).bytes, initial.bytes);
  assert.ok(fs.existsSync(f.dirs[0]));
});

for (const size of [8, 70]) test(`compressed Git binary ${size} MiB is rejected before preview`, t => {
  const f = fixture(t, 1);
  const file = path.join(f.cfg.root, 'binary');
  const before = Buffer.from([0, 1, 2, 3]);
  fs.writeFileSync(file, before);
  assert.equal(spawnSync('git', ['add', 'binary'], { cwd: f.cfg.root }).status, 0);
  fs.truncateSync(file, size * 1024 ** 2);
  const diff = spawnSync('git', ['diff', '--binary', '--', 'binary'], { cwd: f.cfg.root, encoding: 'utf8' });
  assert.equal(diff.status, 0);
  assert.match(diff.stdout, /GIT binary patch/);
  fs.writeFileSync(file, before);
  t.mock.method(fs, 'statfsSync', () => ({ bsize: 1, bavail: (size === 8 ? 65 : 66) * 1024 ** 2 }));
  const mkdir = fs.mkdirSync;
  let preview = false;
  t.mock.method(fs, 'mkdirSync', (name, ...args) => {
    if (path.basename(name).startsWith('preview-')) preview = true;
    return mkdir(name, ...args);
  });
  assert.throws(() => applyPatch(f.base, f.cfg, { patch: diff.stdout }), size === 8 ? /空间不足/ : /64 MiB/);
  assert.equal(preview, false);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(backupPage(f.base).total, 1);
});

for (const [kind, source, delta] of [
  ['empty', null, 'new file mode 100644\nindex 0000000..e69de29\n'],
  ['insert', 'a\nb\nc\n', '@@ -2,0 +3 @@\n+added\n'],
  ['end', 'x\na\nb\na\nb\n', '@@ -2,2 +2,2 @@\n a\n-b\n+B\n'],
  ['multi', 'x\nx\nx\na\nb\nc\nd\ne\nf\nd\ne\nf\n', '@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n@@ -7,3 +7,3 @@\n d\n-e\n+E\n f\n']
]) test(`Git placement ${kind} survives interruption`, t => {
  const patch = previewPatch + 'diff --git a/extra b/extra\n' + (source === null ? '' : '--- a/extra\n+++ b/extra\n') + delta;
  const { f, copy, originalBytes } = interruptedPreview(t, patch, f => {
    if (source !== null) fs.writeFileSync(path.join(f.cfg.root, 'extra'), source);
  });
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  const parent = path.dirname(f.dirs[0]);
  const dir = path.join(parent, fs.readdirSync(parent).find(id => id !== f.id));
  const file = path.join(dir, JSON.parse(fs.readFileSync(f.manifest(dir))).preview.name, 'extra');
  const expected = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.alloc(expected.length || 1, 88));
  assert.equal(backupPage(f.base, 1, true).eligible, 0);
  fs.writeFileSync(file, expected);
  assert.equal(cleanupBackups(f.base, backupPage(f.base).revision).removed, 1);
  assert.equal(backupPage(f.base).bytes, originalBytes);
  assert.equal(copy.mock.callCount(), 0);
});

test('Git binary delta reserves the reconstructed size before writing', t => {
  const f = fixture(t, 1);
  const file = path.join(f.cfg.root, 'delta');
  const before = crypto.randomBytes(256 * 1024);
  before[0] = 0;
  fs.writeFileSync(file, before);
  assert.equal(spawnSync('git', ['add', 'delta'], { cwd: f.cfg.root }).status, 0);
  const after = Buffer.concat([before, before, before]);
  fs.writeFileSync(file, after);
  const diff = spawnSync('git', ['diff', '--binary', '--', 'delta'], { cwd: f.cfg.root, encoding: 'utf8' });
  assert.match(diff.stdout, /GIT binary patch\ndelta /);
  fs.writeFileSync(file, before);
  const low = t.mock.method(fs, 'statfsSync', () => ({ bsize: 1, bavail: 64 * 1024 ** 2 + 1152 * 1024 }));
  assert.throws(() => applyPatch(f.base, f.cfg, { patch: diff.stdout }), /空间不足/);
  assert.equal(backupPage(f.base).total, 1);
  low.mock.restore();
  assert.ok(applyPatch(f.base, f.cfg, { patch: diff.stdout }).ok);
  assert.deepEqual(fs.readFileSync(file), after);
});

test('loose files count toward the byte limit without becoming cleanup candidates', t => {
  const f = fixture(t, 1);
  const parent = path.dirname(f.dirs[0]);
  const before = backupPage(f.base);
  const files = [path.join(parent, 'unknown'), path.join(path.dirname(parent), 'other')];
  for (const [i, file] of files.entries()) fs.writeFileSync(file, Buffer.alloc(1048576 >> i));
  const page = backupPage(f.base, 1, true);
  assert.equal(page.bytes, before.bytes + 1572864);
  assert.equal(page.total, 1);
  assert.equal(page.eligibleBytes, 0);
  assert.throws(() => assertBackupCapacity(f.base, 1024 ** 3 - page.bytes + 1), /1 GiB/);
  assert.doesNotThrow(() => assertBackupCapacity(f.base, 1024 ** 3 - page.bytes));
  assert.equal(cleanupBackups(f.base, page.revision, true).removed, 0);
  assert.ok(files.every(file => fs.existsSync(file)));
});

test('paired receipt bytes count exactly once and are reclaimed with the tombstone', t => {
  const f = fixture(t, 2);
  const before = backupPage(f.base).bytes;
  const [dir] = interruptDeletion(t, f, f.dirs.slice(1));
  const receipt = dir + '.json';
  const bytes = before + fs.statSync(receipt).size;
  const page = backupPage(f.base);
  assert.equal(page.bytes, bytes);
  assert.throws(() => assertBackupCapacity(f.base, 1024 ** 3 - bytes + 1), /1 GiB/);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(backupPage(f.base).bytes, bytes - page.eligibleBytes);
});

for (const published of [false, true]) test(`first temporary manifest survives hard exit (published=${published})`, t => {
  const f = fixture(t, 1);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { applyPatch } from './src/patch.mjs';
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (src.includes('.preparing-') && src.endsWith('.tmp')) process.exit(77);
      return rename(src, dest);
    };
    applyPatch(process.argv[1], JSON.parse(process.argv[2]), { patch: process.argv[3] });
  `, f.base, JSON.stringify(f.cfg), previewPatch], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  fs.rmdirSync(path.join(f.base, '.bridge-backup.lock'));
  const parent = path.dirname(f.dirs[0]);
  const dir = path.join(parent, fs.readdirSync(parent).find(n => n.startsWith('.preparing-')));
  const temp = path.join(dir, fs.readdirSync(dir)[0]);
  if (published) fs.copyFileSync(temp, f.manifest(dir));
  const page = backupPage(f.base);
  assert.equal(page.blocked, false);
  assert.equal(page.eligible, 1);
  const saved = fs.readFileSync(temp);
  fs.writeFileSync(temp, 'unknown');
  assert.throws(() => cleanupBackups(f.base, page.revision));
  assert.equal(backupPage(f.base).blocked, false);
  assert.equal(fs.readFileSync(temp, 'utf8'), 'unknown');
  fs.writeFileSync(temp, saved);
  assert.equal(cleanupBackups(f.base, backupPage(f.base).revision).removed, 1);
  assert.equal(fs.existsSync(dir), false);
  assert.ok(fs.existsSync(f.manifest(f.dirs[0])));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
});

test('second manifest crash releases the slot and bytes only for the verified preview checkpoint', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const before = backupPage(f.base);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { applyPatch } from './src/patch.mjs';
    const rename = fs.renameSync;
    let writes = 0;
    fs.renameSync = (src, dest) => {
      if (dest.endsWith('manifest.json') && ++writes === 2) process.exit(77);
      return rename(src, dest);
    };
    applyPatch(process.argv[1], JSON.parse(process.argv[2]), { patch: process.argv[3] });
  `, f.base, JSON.stringify(f.cfg), previewPatch], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  fs.rmdirSync(path.join(f.base, '.bridge-backup.lock'));
  const parent = path.dirname(f.dirs[0]);
  const dir = path.join(parent, fs.readdirSync(parent).find(n => n !== f.id));
  const temp = path.join(dir, fs.readdirSync(dir).find(n => n.endsWith('.tmp')));
  const old = JSON.parse(fs.readFileSync(f.manifest(dir)));
  const saved = fs.readFileSync(temp);
  const next = JSON.parse(saved);
  assert.equal(old.entries[0].after, undefined);
  assert.equal(next.entries[0].after, crypto.hash('sha256', 'C\n'));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  const preview = backupPage(f.base);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.eligibleBytes, preview.bytes - before.bytes);
  const lock = path.join(f.base, '.bridge-backup.lock');
  fs.mkdirSync(lock);
  assert.throws(() => cleanupBackups(f.base, preview.revision), /正在进行/);
  fs.rmdirSync(lock);
  for (const invalid of ['unknown', JSON.stringify({ ...next, ready: true }), JSON.stringify({ ...next, createdAt: 'other' }),
    fs.readFileSync(f.manifest(f.dirs[0]), 'utf8'), JSON.stringify({ ...next, progress: {} })]) {
    fs.writeFileSync(temp, invalid);
    assert.throws(() => cleanupBackups(f.base, preview.revision));
    assert.equal(backupPage(f.base, 1, true).eligible, 0);
    assert.equal(fs.readFileSync(temp, 'utf8'), invalid);
  }
  fs.writeFileSync(temp, saved);
  const extra = path.join(dir, crypto.randomUUID() + '.tmp');
  fs.writeFileSync(extra, 'keep');
  assert.equal(backupPage(f.base).eligible, 0);
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
  fs.unlinkSync(extra);
  const retry = backupPage(f.base);
  assert.equal(cleanupBackups(f.base, retry.revision).removed, 1);
  assert.equal(backupPage(f.base).total, before.total);
  assert.equal(backupPage(f.base).bytes, before.bytes);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  assert.ok(applyPatch(f.base, f.cfg, { patch: previewPatch }).ok);
});

function crashSave(f, stage, rollback = false) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { applyPatch, rollbackBackup } from './src/patch.mjs';
    const rename = fs.renameSync;
    let count = 0;
    fs.renameSync = (src, dest) => {
      if (dest.endsWith('manifest.json') && ++count === Number(process.argv[4])) process.exit(77);
      return rename(src, dest);
    };
    const [base, cfg, patch, , id] = process.argv.slice(1);
    if (id) rollbackBackup(base, JSON.parse(cfg), id);
    else applyPatch(base, JSON.parse(cfg), { patch });
  `, f.base, JSON.stringify(f.cfg), previewPatch, String(stage), rollback ? f.id : ''], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  fs.rmdirSync(path.join(f.base, '.bridge-backup.lock'));
  const parent = path.dirname(f.dirs[0]);
  const tmp = fs.readdirSync(parent, { recursive: true }).find(n => n.endsWith('.tmp'));
  return path.join(parent, tmp);
}

test('ready rename crash releases 200 slots and protects unverifiable files', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const tmp = crashSave(f, 3);
  const dir = path.dirname(tmp);
  const current = JSON.parse(fs.readFileSync(f.manifest(dir)));
  const ready = JSON.parse(fs.readFileSync(tmp));
  assert.equal(current.ready, undefined);
  assert.equal(ready.ready, true);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'B\n');
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  fs.writeFileSync(tmp, JSON.stringify({ ...ready, createdAt: 'other' }, null, 2));
  assert.throws(() => cleanupBackups(f.base, page.revision));
  assert.equal(backupPage(f.base, 1, true).eligible, 0);
  fs.writeFileSync(tmp, JSON.stringify(ready, null, 2));
  const saved = path.join(f.base, 'original');
  fs.renameSync(f.dirs[0], saved);
  for (let i = 1; i < 200; i++) {
    const id = current.createdAt.replace(/[:.]/g, '-') + '_' + i.toString().padStart(12, '0');
    const copy = path.join(path.dirname(dir), id);
    fs.cpSync(dir, copy, { recursive: true });
    // Include legacy checkpoints whose temporary names were random UUIDs.
    fs.unlinkSync(path.join(copy, path.basename(tmp)));
    for (const [name, m] of [['manifest.json', current], [crypto.randomUUID() + '.tmp', ready]]) {
      m.backupId = id;
      const fields = [m.project, id, m.kind, m.identity, m.entries];
      if (m.preview) fields.push(['preview', m.preview]);
      m.entryDigest = crypto.hash('sha256', JSON.stringify(fields));
      fs.writeFileSync(path.join(copy, name), JSON.stringify(m, null, 2));
    }
  }
  const apply = () => applyPatch(f.base, f.cfg, { patch: previewPatch });
  assert.throws(apply, /200/);
  const full = backupPage(f.base);
  assert.equal(full.eligible, 200);
  assert.equal(full.eligibleBytes, full.bytes);
  assert.equal(cleanupBackups(f.base, full.revision).removed, 200);
  assert.equal(backupPage(f.base).bytes, 0);
  fs.renameSync(saved, f.dirs[0]);
  assert.ok(apply().ok);
});

test('completed rename crash allows rollback and then only the obsolete temp is removed', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const tmp = crashSave(f, 4);
  const id = path.basename(path.dirname(tmp));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'C\n');
  const blocked = rollbackBackup(f.base, f.cfg, id);
  const result = rollbackBackup(f.base, f.cfg, id, blocked.confirmation);
  assert.ok(result.ok, result.error);
  const page = backupPage(f.base);
  assert.equal(page.eligibleBytes, fs.statSync(tmp).size);
  cleanupBackups(f.base, page.revision);
  assert.equal(fs.existsSync(tmp), false);
  assert.ok(fs.existsSync(f.manifest(path.dirname(tmp))));
  assert.ok(rollbackBackup(f.base, f.cfg, result.recoveryId).ok);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'C\n');
});

test('rollback manifest rename crash keeps the published point resumable', t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const tmp = crashSave(f, 4, true);
  const page = backupPage(f.base);
  assert.equal(page.eligibleBytes, fs.statSync(tmp).size);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(fs.existsSync(tmp), false);
  assert.ok(rollbackBackup(f.base, f.cfg, f.id).ok);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'A\n');
});

for (const stage of [2, 3, 5, 6, 7, 8, 9]) test(`interrupted rollback save ${stage} rejects altered temp bytes and resumes`, t => {
  const f = fixture(t, 1);
  t.mock.restoreAll();
  const tmp = crashSave(f, stage, true);
  const original = fs.readFileSync(tmp);
  const invalid = JSON.parse(original);
  invalid.status = 'failed';
  fs.writeFileSync(tmp, JSON.stringify(invalid, null, 2));
  const blocked = backupPage(f.base);
  // Before the source publishes progress, its unlinked recovery copy is independently disposable.
  assert.equal(blocked.eligible, stage === 3 ? 1 : 0);
  cleanupBackups(f.base, blocked.revision);
  assert.equal(fs.readFileSync(tmp, 'utf8'), JSON.stringify(invalid, null, 2));
  fs.writeFileSync(tmp, original);
  const page = backupPage(f.base);
  assert.equal(page.eligible, 1);
  assert.equal(cleanupBackups(f.base, page.revision).removed, 1);
  assert.equal(fs.existsSync(tmp), false);
  assert.ok(fs.existsSync(f.manifest(f.dirs[0])));
  let result = rollbackBackup(f.base, f.cfg, f.id);
  if (result.confirmation) result = rollbackBackup(f.base, f.cfg, f.id, result.confirmation);
  assert.ok(result.ok, result.error);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'A\n');
});
