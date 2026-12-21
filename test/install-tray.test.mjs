import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { loadIdentity } from "../src/identity.mjs";

for (const mode of ["installed", "portable", "explicit", "source"]) {
  test("desktop shortcut starts outside installer environment: " + mode, {
    skip: process.platform !== "win32"
  }, async t => {
    const base = fs.mkdtempSync(path.resolve(".desktop-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
    const app = path.join(base, "程序 目录");
    const local = path.join(base, "local");
    const custom = path.join(base, "指定 数据");
    const expected = { installed: path.join(local, "AstraGemini"), portable: path.join(app, "data"),
      explicit: custom, source: app }[mode];
    fs.cpSync("src", path.join(app, "src"), { recursive: true });
    for (const name of ["package.json", "prepare-data.ps1", "projects.example.json"]) {
      fs.copyFileSync(name, path.join(app, name));
    }
    fs.cpSync("packaging/windows", path.join(app, "packaging/windows"), { recursive: true });
    if (mode !== "source") {
      fs.mkdirSync(path.join(app, "runtime"));
      fs.copyFileSync(process.execPath, path.join(app, "runtime/node.exe"));
    }
    // Redirect the shortcut to the fixture.
    const installer = fs.readFileSync("install.ps1", "utf8")
      .replace('[Environment]::GetFolderPath("Desktop")', '$env:TEST_DESKTOP');
    assert.ok(installer.includes('$desktop = $env:TEST_DESKTOP'));
    fs.writeFileSync(path.join(app, "install.ps1"), installer);
    const clean = { ...process.env, LOCALAPPDATA: local, TEST_DESKTOP: base, PORT: "0" };
    for (const key of ["ASTRA_MODE", "ASTRA_BRIDGE_ROOT", "KIMI_BRIDGE_ROOT", "ASTRA_MIGRATE_FROM"]) delete clean[key];
    const setup = { ...clean };
    if (mode !== "source") setup.ASTRA_MODE = mode === "explicit" ? "installed" : mode;
    if (mode === "explicit") {
      setup.ASTRA_BRIDGE_ROOT = custom;
      setup.ASTRA_MIGRATE_FROM = app;
    }
    const address = loadIdentity(app).address;
    const ps = (args, env) => execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args],
      { cwd: base, env, timeout: 20000 });
    ps(["-File", path.join(app, "install.ps1")], setup);
    assert.ok(fs.existsSync(path.join(expected, "identity.json")));
    assert.equal(loadIdentity(expected).address, address);
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));

    // Keep the real event and WinForms loop. Replace the browser with a fresh HTTP client.
    const tray = fs.readFileSync("tray.ps1", "utf8");
    const startup = tray
      .replace('function Start-Bridge {', `function Start-Bridge {
  if ($env:TEST_FATAL) {
    [IO.File]::AppendAllText((Join-Path $fixture 'starts'), '1')
    if (!$script:failedOnce) { $script:failedOnce = $true; throw 'fixture startup failure' }
  }`)
      .replace("AstraGeminiTrayOpen", "AstraTest" + path.basename(base))
      .replace('$DataRoot = &', '[IO.File]::AppendAllText((Join-Path $fixture "initializations"), "1"); $DataRoot = &')
      .replace('Wait-BridgeReady $script:service.Process', '$script:attempts++; Wait-BridgeReady $script:service.Process')
      .replace("$Port = 3939", "$Port = " + port)
      .replace("if ($Layout)", `
$fixture = Split-Path -Parent $PSScriptRoot
$env:LOCALAPPDATA = Join-Path $fixture 'local'
function Start-Process([string]$url) {
  if ($Layout -eq 'installed' -and !$ExplicitRoot -and !(Test-Path (Join-Path $fixture 'warning'))) { throw 'browser unavailable' }
  $uri = [Uri]$url
  if ($uri.AbsolutePath -ne '/ui' -or -not $uri.Fragment.StartsWith('#k=')) { throw 'missing login handoff' }
  $headers = @{ 'X-Astra-Admin' = $uri.Fragment.Substring(3) }
  $response = Invoke-WebRequest -UseBasicParsing -Uri ($uri.GetLeftPart('Authority') + '/api/status') -Headers $headers -TimeoutSec 10
  [IO.File]::AppendAllText((Join-Path $fixture 'opened'), "$PID $($response.StatusCode)" + [Environment]::NewLine)
}
if ($Layout)`)
      .replace('[System.Windows.Forms.MessageBox]::Show($message, "Astra Gemini") | Out-Null',
        `
        if ($env:TEST_FATAL) {
          if ($message -ne 'fixture startup failure') { throw 'wrong failure' }
          $itemToggle.PerformClick()
          $itemExit.PerformClick()
          if ($itemToggle.Enabled -or $itemOpen.Enabled -or $itemExit.Enabled -or $script:service) { throw 'fatal reentry' }
          [IO.File]::WriteAllText((Join-Path $fixture 'fatal'), 'guarded')
          return
        }
        if (Test-Path (Join-Path $fixture 'warning')) { throw ('nested warning: ' + $message) }
        [IO.File]::WriteAllText((Join-Path $fixture "warning"), $message)
        $before = $script:attempts
        $bridgePid = $script:service.Process.Id
        if ($itemOpen.Enabled -or $itemToggle.Enabled) { throw 'open action still enabled' }
        $itemToggle.PerformClick()
        $itemOpen.PerformClick()
        $notify.GetType().GetMethod("OnDoubleClick", [Reflection.BindingFlags]"Instance,NonPublic").Invoke($notify, @([EventArgs]::Empty))
        [void]$openRequest.Set()
        $openTimer.GetType().GetMethod("OnTick", [Reflection.BindingFlags]"Instance,NonPublic").Invoke($openTimer, @([EventArgs]::Empty))
        if ($script:attempts -ne $before -or $script:service.Process.Id -ne $bridgePid -or $script:service.Process.HasExited) { throw 'reentrant tray action' }
        [IO.File]::WriteAllText((Join-Path $fixture "guarded"), "yes")`)
      .replace('$notify.Visible = $true', '$notify.Visible = $false')
      .replace(/^  +\$notify.ShowBalloonTip.*$/gm, '')
      .replace('  $openTimer.Start()', `
  if ($Layout -eq 'portable') {
    $previous = $script:service
    $itemToggle.PerformClick()
    if ($script:service) { throw 'service not stopped' }
    $itemToggle.PerformClick()
    $current = $script:service
    if (!$current -or $current.LaunchId -eq $previous.LaunchId) { throw 'service not restarted' }
    Stop-Bridge $previous
    if ($current.Process.HasExited -or $script:service -ne $current) { throw 'stale cleanup stopped replacement' }
    [IO.File]::WriteAllText((Join-Path $fixture 'replacement'), [string]$current.Process.Id)
  }
  if ($ExplicitRoot) {
    $originalId = $script:service.LaunchId
    $script:service.LaunchId = 'wrong-instance'
    $itemOpen.PerformClick()
    $script:service.LaunchId = $originalId
  }
  if (!$itemOpen.Enabled -or !$itemToggle.Enabled) { throw 'open action still disabled' }
  [IO.File]::AppendAllText((Join-Path $fixture 'roots'), $DataRoot + [Environment]::NewLine)
  [IO.File]::WriteAllText((Join-Path $fixture 'owner'), [string]$PID)
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  $openTimer.Add_Tick({
    if ((Test-Path -LiteralPath (Join-Path $fixture 'stop')) -or [DateTime]::UtcNow -gt $deadline) {
      $itemExit.PerformClick()
    }
  })
  $openTimer.Start()`);
    fs.writeFileSync(path.join(app, "tray.ps1"), startup);
    const link = path.join(base, "Astra Gemini.lnk");
    assert.ok(fs.existsSync(link));
    const launch = env => promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      # Resolve the installed link without relying on an interactive Explorer shell.
      $folder = (New-Object -ComObject Shell.Application).NameSpace($env:TEST_DESKTOP)
      $link = $folder.ParseName('Astra Gemini.lnk').GetLink
      $psi = New-Object Diagnostics.ProcessStartInfo
      $psi.FileName = $link.Path
      $psi.Arguments = $link.Arguments -creplace '"source"', '"Source"'
      $psi.WorkingDirectory = $link.WorkingDirectory
      $psi.UseShellExecute = $false
      $p = [Diagnostics.Process]::Start($psi)
      $p.WaitForExit()
      exit $p.ExitCode`], { cwd: base, env, timeout: 45000 });
    const read = name => fs.readFileSync(path.join(base, name), "utf8").trim();
    const waitFor = async name => {
      for (let i = 0; i < 200; i++) {
        if (fs.existsSync(path.join(base, name)) && read(name)) return read(name);
        await delay(100);
      }
      assert.fail("tray failed to publish " + name);
    };
    const owner = launch(clean);
    try {
      const pid = await Promise.race([waitFor("owner"), owner.then(() => assert.fail("tray exited before initialization"))]);
      assert.equal(read("roots"), expected);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 401);
      assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
      if (mode === "explicit" || mode === "installed") assert.equal(read("guarded"), "yes");
      if (mode === "explicit") assert.match(read("warning"), /身份/);
      if (mode === "installed") {
        assert.match(read("warning"), /浏览器/);
        assert.ok(!fs.existsSync(path.join(base, "opened")));
      } else {
        assert.equal(read("opened"), pid + " 200");
        fs.unlinkSync(path.join(base, "opened"));
      }
      if (mode === "installed" || mode === "explicit") {
        const alternate = path.join(base, "unused");
        await launch({ ...clean, ASTRA_BRIDGE_ROOT: alternate, ASTRA_MIGRATE_FROM: alternate });
        assert.equal(await waitFor("opened"), pid + " 200");
        assert.equal(read("roots"), expected);
        assert.equal(read("initializations"), "1");
        assert.ok(!fs.existsSync(alternate));
      }
    } finally {
      fs.writeFileSync(path.join(base, "stop"), "");
      await owner;
    }
    if (mode === "portable") {
      assert.throws(() => process.kill(Number(read("replacement")), 0), { code: "ESRCH" });
    }
    if (mode === "source") {
      await assert.rejects(launch({ ...clean, TEST_FATAL: "1" }), { code: 1 });
      assert.equal(read("starts"), "1");
      assert.equal(read("fatal"), "guarded");
    }
  });
}
