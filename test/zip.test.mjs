import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { writeZip } from '../scripts/zip.mjs';

test('portable ZIP is reproducible and extracts with the system archive tool', (t) => {
  const cwd = mkdtempSync(join(process.cwd(), '.zip-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = new Map([
    ['portable/说明.txt', Buffer.from('便携版')],
    ['portable/empty.txt', Buffer.alloc(0)],
    ['portable/bin/node.exe', Buffer.from([0, 255, 128, 1])],
  ]);
  const archive = join(cwd, 'portable.zip');
  writeZip(archive, files);
  const original = readFileSync(archive);
  writeZip(archive, new Map([...files].reverse()));
  assert.deepEqual(readFileSync(archive), original);

  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-xf', 'portable.zip'], { cwd });
  } else {
    execFileSync('unzip', ['-q', 'portable.zip'], { cwd });
  }
  for (const [path, data] of files) {
    assert.deepEqual(readFileSync(join(cwd, path)), data);
  }
});
