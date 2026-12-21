import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
    for (const name of ["Start-AstraGemini.vbs", "prepare-data.ps1", "projects.example.json"]) {
      fs.copyFileSync(name, path.join(app, name));
    }
    // Redirect the shortcut to the fixture and omit the unrelated full bridge self-test.
    const installer = fs.readFileSync("install.ps1", "utf8")
      .replace('[Environment]::GetFolderPath("Desktop")', '$env:TEST_DESKTOP')
      .replace('node --test test/bridge.test.mjs', '');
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
    // Run the real tray startup through directory selection, with an isolated mutex and port.
    const tray = fs.readFileSync("tray.ps1", "utf8");
    const stop = tray.indexOf('} catch {', tray.indexOf('"prepare-data.ps1"'));
    assert.ok(stop > 0);
    const startup = tray.slice(0, stop)
      .replace("AstraGeminiTrayMutex", "AstraTest" + path.basename(base))
      .replace("$Port = 3939", "$Port = 0");
    fs.writeFileSync(path.join(app, "tray.ps1"), startup +
      '[IO.File]::WriteAllText((Join-Path $env:TEST_DESKTOP "result"), $DataRoot)\n} catch { exit 1 }');
    const link = path.join(base, "Astra Gemini.lnk");
    assert.ok(fs.existsSync(link));
    ps(["-Command", 'Start-Process -FilePath (Join-Path $env:TEST_DESKTOP "Astra Gemini.lnk") -Wait'], clean);
    const result = path.join(base, "result");
    for (let i = 0; i < 100 && !fs.existsSync(result); i++) await delay(100);
    const resolved = fs.readFileSync(result, "utf8");
    assert.equal(resolved, expected);
    assert.equal(loadIdentity(resolved).address, address);
  });
}
