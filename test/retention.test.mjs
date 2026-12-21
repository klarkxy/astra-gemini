import { assertBackupCapacity } from '../src/retention.mjs';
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
  assert.equal(cleanupBackups(base, backupPage(base).revision).removed, 1);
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
        if (writes.length > 1) throw Object.assign(new Error('disk full'), { code });
      }
      return rename(src, dest);
    });
    const result = applyPatch(base, cfg, { patch });
    fault.mock.restore();
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(code));
    assert.deepEqual(writes, [['pending', undefined], ['pending', true], ['failed', undefined]]);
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
