import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createBridgeServer } from '../src/server.mjs';

function scratch(t) {
  const dir = mkdtempSync(path.resolve('.astra-service-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('health identifies the launched instance only on direct local readiness probes', async t => {
  const launchId = randomUUID();
  const server = createBridgeServer({ bridgeRoot: scratch(t), launchId, authMode: 'bearer', authToken: randomUUID() });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/health';
  const probe = { 'X-Astra-Ready': '1' };
  for (const [method, headers, expected] of [
    ['HEAD', probe, launchId], ['HEAD', {}, null], ['GET', probe, null],
    ['HEAD', { ...probe, 'X-Forwarded-For': '192.0.2.1' }, null]
  ]) {
    const response = await fetch(url, { method, headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-astra-instance'), expected);
    await response.text();
  }
});

test('readiness and UI reject directories and failed reads before sending success', async t => {
  const dir = scratch(t);
  const src = path.join(dir, 'src');
  fs.cpSync('src', src, { recursive: true });
  fs.copyFileSync('package.json', path.join(dir, 'package.json'));
  const ui = path.join(src, 'ui.html');
  const { createBridgeServer } = await import(pathToFileURL(path.join(src, 'server.mjs')));
  const launchId = randomUUID();
  const server = createBridgeServer({ bridgeRoot: path.join(dir, 'data'), launchId, authMode: 'none' });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function check(status) {
    const ready = await fetch(base + '/health', { method: 'HEAD', headers: { 'X-Astra-Ready': '1' } });
    assert.equal(ready.status, status);
    assert.equal(ready.headers.get('x-astra-instance'), status === 200 ? launchId : null);
    const page = await fetch(base + '/ui');
    assert.equal(page.status, status);
    assert.equal(page.headers.get('x-astra-instance'), null);
    if (status === 200) assert.equal(await page.text(), 'fixture');
    else await page.text();
  }
  fs.renameSync(ui, ui + '.original');
  fs.mkdirSync(ui);
  await check(503);
  fs.rmdirSync(ui);
  writeFileSync(ui, 'fixture');
  const read = fs.readFileSync;
  const denied = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === ui) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(file, ...args);
  });
  await check(503);
  denied.mock.restore();
  await check(200);
});

test('Windows tray waits for cold start, rejects conflicts and cleans up children on stop or failure', {
  skip: process.platform !== 'win32'
}, t => {
  const dir = scratch(t);
  writeFileSync(path.join(dir, 'delay.mjs'), `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    await new Promise(resolve => setTimeout(resolve, 850));
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { windowsHide: true });
    writeFileSync(process.env.TEST_CHILD, String(child.pid));
  `);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    . ./packaging/windows/service.ps1
    function Expect-Failure($action, $pattern) {
      try { & $action } catch {
        if ($_.Exception.Message -match $pattern) { return }
        throw
      }
      throw 'Expected failure'
    }
    $socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $socket.Start()
    $port = $socket.LocalEndpoint.Port
    try { Expect-Failure { Assert-BridgePort $port } '占用' } finally { $socket.Stop() }
    Assert-BridgePort $port
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.FileName = $env:TEST_NODE
    $psi.EnvironmentVariables['PORT'] = "$port"
    $psi.Arguments = '--import "' + $env:TEST_DELAY + '" src/server.mjs'
    $service = Start-BridgeProcess $psi $port
    try {
      $child = [Diagnostics.Process]::GetProcessById([int][IO.File]::ReadAllText($env:TEST_CHILD))
      Expect-Failure { Wait-BridgeReady $service.Process $port 'other' 2000 } '身份'
      Wait-BridgeReady $service.Process $port $service.LaunchId 2000
      # Cross the deadline only during the final process liveness check.
      $boundary = [PSCustomObject]@{ Reads = 0 }
      $boundary | Add-Member ScriptProperty HasExited {
        $this.Reads++
        if ($this.Reads -eq 2) { Start-Sleep -Milliseconds 650 }
        return $service.Process.HasExited
      }
      Wait-BridgeReady $boundary $port $service.LaunchId 600
      $exiting = [PSCustomObject]@{ Reads = 0; ExitCode = 73 }
      $exiting | Add-Member ScriptProperty HasExited {
        $this.Reads++
        if ($this.Reads -eq 1) { return $false }
        Start-Sleep -Milliseconds 650
        return $true
      }
      Expect-Failure { Wait-BridgeReady $exiting $port $service.LaunchId 600 } '提前退出.*73'
    } finally { Stop-BridgeProcess $service }
    if (!$child.WaitForExit(3000)) { throw 'Orphan child' }
    Assert-BridgePort $port
    $psi.Arguments = '-e "process.exit(42)"'
    Expect-Failure { Start-BridgeProcess $psi $port 5000 } '42'
    $psi.Arguments = '-e "require(''fs'').writeFileSync(process.env.TEST_CHILD,String(process.pid));setTimeout(()=>{},30000)"'
    Expect-Failure { Start-BridgeProcess $psi $port 1200 } '超时'
    if (Get-Process -Id ([int][IO.File]::ReadAllText($env:TEST_CHILD)) -ErrorAction SilentlyContinue) { throw 'Orphan service' }
  `], {
    encoding: 'utf8', timeout: 45000,
    env: { ...process.env, TEST_NODE: process.execPath, TEST_CHILD: path.join(dir, 'pid'),
      TEST_DELAY: pathToFileURL(path.join(dir, 'delay.mjs')).href,
      HOST: '127.0.0.1', ASTRA_BRIDGE_ROOT: path.join(dir, 'data'), AUTH_MODE: 'bearer', ASTRA_TOKEN: randomUUID() }
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
