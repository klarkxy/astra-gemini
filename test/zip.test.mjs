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
    ['资料 目录/指引-é.txt', Buffer.from('UTF-8')],
    ['portable/说明.txt', Buffer.from('便携版')],
    ['portable/empty.txt', Buffer.alloc(0)],
    ['portable/bin/node.exe', Buffer.from([0, 255, 128, 1])],
  ]);
  const archive = join(cwd, 'portable.zip');
  writeZip(archive, files);
  const original = readFileSync(archive);
  writeZip(archive, new Map([...files].reverse()));
  assert.deepEqual(readFileSync(archive), original);

  let central = original.readUInt32LE(original.length - 6);
  for (const path of [...files.keys()].sort()) {
    const local = original.readUInt32LE(central + 42);
    for (const [header, fixed, flags, length] of [[central, 46, 8, 28], [local, 30, 6, 26]]) {
      assert.equal(original.readUInt16LE(header + flags) & 0x800, 0x800);
      const start = header + fixed;
      assert.deepEqual(original.subarray(start, start + original.readUInt16LE(header + length)), Buffer.from(path));
    }
    central += 46 + original.readUInt16LE(central + 28) + original.readUInt16LE(central + 30);
  }
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory("portable.zip", ".")'], { cwd });
  } else {
    execFileSync('unzip', ['-q', 'portable.zip'], { cwd, env: { ...process.env, LC_ALL: 'C.UTF-8' } });
  }
  for (const [path, data] of files) {
    assert.deepEqual(readFileSync(join(cwd, path)), data);
  }
});
