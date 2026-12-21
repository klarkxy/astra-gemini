import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build, programFiles } from '../scripts/package-windows.mjs';
import pkg from '../package.json' with { type: 'json' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.resolve('.package-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('portable program excludes local state, example projects and extra SDKs', t => {
  const root = fixture(t);
  const files = programFiles();
  for (const name of [...files.keys(), 'projects.json', 'projects.example.json', 'admin-key.txt',
    '.env', 'data/settings.json', 'sdks/global/local.mjs', 'src/debug.mjs', 'test/sample.log',
    '.bridge-backup/file', 'node_modules/local/index.js']) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, files.get(name) ?? 'private');
  }
  assert.deepEqual(programFiles(root), files);
  assert.equal(JSON.parse(files.get('package.json')).version, pkg.version);
  for (const file of ['Start-Portable.cmd', 'src/ui.html', 'src/stock-sdk-history.mjs']) assert.ok(files.has(file));
  assert.equal([...files.keys()].filter(name => name.startsWith('sdks/global/')).length, 9);
  fs.appendFileSync(path.join(root, 'tray.ps1'), 'changed');
  assert.throws(() => programFiles(root), /SHA256 mismatch: tray.ps1/);
});

test('bad runtime checksum stops before writing a package', async t => {
  const cache = fixture(t);
  const out = path.join(cache, 'out');
  fs.writeFileSync(path.join(cache, 'node.exe'), 'corrupt');
  await assert.rejects(build(out, cache), /SHA256 mismatch: node.exe/);
  assert.equal(fs.existsSync(out), false);
});
