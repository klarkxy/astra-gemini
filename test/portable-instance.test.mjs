import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('portable CMD reports an occupied port without signalling the ordinary tray or touching its service', {
  skip: process.platform !== 'win32'
}, t => {
  const cwd = fs.mkdtempSync(path.resolve('.portable-instance-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  fs.cpSync('packaging/windows', path.join(cwd, 'packaging/windows'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'runtime'));
  fs.copyFileSync(process.execPath, path.join(cwd, 'runtime/node.exe'));
  fs.copyFileSync('Start-Portable.cmd', path.join(cwd, 'Start-Portable.cmd'));
  const event = 'Local\\AstraTest-' + path.basename(cwd);
  const tray = fs.readFileSync('tray.ps1', 'utf8')
    .replace('Local\\AstraGeminiTrayOpen', event)
    .replace('$Port = 3939', '$Port = [int]$env:TEST_PORT')
    .replace(/\[System.Windows.Forms.MessageBox\]::Show\(.+$/gm,
      '[IO.File]::WriteAllText((Join-Path $Root "result"), (Get-PSCallStack)[0].FunctionName)');
  fs.writeFileSync(path.join(cwd, 'tray.ps1'), tray);
  const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $ordinary = [Threading.EventWaitHandle]::new($false, 'AutoReset', $env:TEST_EVENT)
    $owner = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $owner.Start()
    $env:TEST_PORT = $owner.LocalEndpoint.Port
    $env:ASTRA_MODE = 'portable'
    $env:ASTRA_BRIDGE_ROOT = Join-Path $PWD 'isolated'
    $env:ASTRA_MIGRATE_FROM = $null
    $env:Path = "$env:SystemRoot\\System32"
    'x' | & .\\Start-Portable.cmd | Out-Null
    for ($i=0; $i -lt 150 -and !(Test-Path result); $i++) {
      if ($ordinary.WaitOne(100)) { throw 'unrelated tray signalled' }
    }
    if ($ordinary.WaitOne(0)) { throw 'unrelated tray signalled' }
    $client = [Net.Sockets.TcpClient]::new('127.0.0.1', [int]$env:TEST_PORT)
    $client.Dispose()
    $owner.Stop()
    $ordinary.Dispose()
    [IO.File]::ReadAllText((Join-Path $PWD 'result'))
  `], { cwd, timeout: 30000, encoding: 'utf8', env: { ...process.env, TEST_EVENT: event } });
  assert.equal(result.trim(), 'Show-PortableConflict');
  assert.ok(!fs.existsSync(path.join(cwd, 'isolated')));
});
