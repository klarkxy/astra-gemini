import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { prepareDataRoot, resolveDataRoot } from "../src/data-root.mjs";
import { createBridgeServer } from "../src/server.mjs";
import { loadIdentity } from "../src/identity.mjs";

function fixture(t, mode = "installed") {
  const base = fs.mkdtempSync(path.resolve(".astra-data-test-"));
  const programRoot = path.join(base, "旧版 程序");
  fs.mkdirSync(programRoot);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const env = { ASTRA_MODE: mode, LOCALAPPDATA: path.join(base, "用户 数据"), PORT: "0" };
  const options = { programRoot, env };
  const target = resolveDataRoot(options);
  const boot = () => prepareDataRoot(options);
  return { programRoot, target, env, boot, base };
}

test("empty source, explicit root, Docker old volume and portable relocation", (t) => {
  const { programRoot, target, env, boot, base } = fixture(t, "portable");
  assert.equal(resolveDataRoot({ programRoot, env: {} }), programRoot);
  assert.equal(boot(), path.join(programRoot, "data"));
  const address = loadIdentity(target).address;
  const moved = path.join(base, "移动 后");
  fs.renameSync(programRoot, moved);
  assert.equal(loadIdentity(prepareDataRoot({ programRoot: moved, env })).address, address);
  assert.equal(resolveDataRoot({ env: { ASTRA_MODE: "docker" } }), "/data");
  env.ASTRA_BRIDGE_ROOT = path.join(base, "volume");
  env.KIMI_BRIDGE_ROOT = moved;
  fs.mkdirSync(env.ASTRA_BRIDGE_ROOT);
  const file = path.join(env.ASTRA_BRIDGE_ROOT, "token.txt");
  fs.writeFileSync(file, "existing");
  for (const mode of ["docker", "installed", "portable", "source"]) {
    env.ASTRA_MODE = mode;
    assert.equal(boot(), env.ASTRA_BRIDGE_ROOT);
    assert.equal(fs.readFileSync(file, "utf8"), "existing");
  }
});

test("ambiguous sources, occupied destination and future versions never merge", (t) => {
  const { programRoot, target, env, boot } = fixture(t);
  const portable = path.join(programRoot, "data");
  fs.mkdirSync(portable);
  for (const dir of [programRoot, portable]) fs.writeFileSync(path.join(dir, "projects.json"), "{}");
  assert.throws(boot, /多个来源/);
  env.ASTRA_MIGRATE_FROM = portable;
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "token.txt"), "retained");
  assert.throws(boot, /非空/);
  for (const dir of [target, portable]) fs.writeFileSync(path.join(dir, ".astra-data.json"), '{"version":99}');
  assert.throws(boot, /版本/);
  assert.equal(fs.readFileSync(path.join(target, "token.txt"), "utf8"), "retained");
  env.ASTRA_BRIDGE_ROOT = target + "-other";
  assert.throws(boot, /版本/);
  assert.ok(!fs.existsSync(env.ASTRA_BRIDGE_ROOT));
});

test("corrupt identity survives migration and direct loading", (t) => {
  const { programRoot, target, boot } = fixture(t);
  const file = path.join(programRoot, "identity.json");
  fs.writeFileSync(file, "{}");
  assert.throws(boot);
  assert.throws(() => loadIdentity(programRoot));
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
  assert.ok(!fs.existsSync(target));
});

test("active service blocks copying", async (t) => {
  const { programRoot, target, env, boot } = fixture(t);
  fs.writeFileSync(path.join(programRoot, "projects.json"), "{}");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  env.PORT = String(server.address().port);
  assert.throws(boot, /停止旧服务/);
  assert.ok(!fs.existsSync(target));
});

for (const failure of ["corrupt copy", "interrupted rename"]) {
  test(failure + ": keep original, verify backup and retry exactly once", (t) => {
    const { programRoot, target, boot } = fixture(t);
    const token = path.join(programRoot, "token.txt");
    fs.writeFileSync(token, "original");
    fs.writeFileSync(path.join(programRoot, "projects.json"), JSON.stringify({ demo: { root: programRoot, mode: "readonly" } }));
    fs.mkdirSync(target, { recursive: true });
    const { copyFileSync, renameSync } = fs;
    if (failure === "corrupt copy") {
      t.mock.method(fs, "copyFileSync", (src, dst, flags) => {
        copyFileSync(src, dst, flags);
        if (dst.startsWith(target + ".stage-") && path.basename(dst) === "token.txt") {
          fs.writeFileSync(dst, "changed");
        }
      });
    } else {
      t.mock.method(fs, "renameSync", (src, dst) => {
        if (dst === target) throw new Error("interrupted");
        renameSync(src, dst);
      });
    }
    assert.throws(boot, /校验失败|interrupted/);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(token, "utf8"), "original");
    assert.ok(!fs.existsSync(path.join(target, "token.txt")));
    const backups = () => fs.readdirSync(path.dirname(target)).filter((n) => n.includes(".backup-"));
    assert.equal(backups().length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(target), backups()[0], "token.txt"), "utf8"), "original");
    assert.equal(boot(), target);
    assert.equal(fs.readFileSync(path.join(target, "token.txt"), "utf8"), "original");
    assert.ok(fs.existsSync(path.join(target, "projects.json")));
    fs.writeFileSync(path.join(target, "token.txt"), "rotated");
    boot();
    assert.equal(fs.readFileSync(path.join(target, "token.txt"), "utf8"), "rotated");
    assert.equal(backups().length, 2);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(target).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(target, "token.txt")).mode & 0o777, 0o600);
    }
  });
}

test("a read-only legacy install stays untouched and missing migrated identity blocks restart", (t) => {
  const { programRoot, target, boot } = fixture(t);
  const address = loadIdentity(programRoot).address;
  const file = path.join(programRoot, "identity.json");
  fs.chmodSync(file, 0o400);
  fs.chmodSync(programRoot, 0o500);
  try {
    assert.equal(loadIdentity(boot()).address, address);
    assert.deepEqual(fs.readdirSync(programRoot), ["identity.json"]);
    fs.renameSync(path.join(target, "identity.json"), path.join(target, "saved.json"));
    assert.throws(boot, /身份文件缺失/);
    assert.ok(!fs.existsSync(path.join(target, "identity.json")));
  } finally {
    fs.chmodSync(programRoot, 0o700);
    fs.chmodSync(file, 0o600);
  }
});

test("explicit migration into an already migrated root refuses B and keeps A", (t) => {
  const { programRoot, base, env, boot, target } = fixture(t);
  const other = path.join(base, "B");
  const first = loadIdentity(programRoot).address;
  const second = loadIdentity(other).address;
  env.ASTRA_MIGRATE_FROM = programRoot;
  boot();
  const snapshot = () => fs.readdirSync(target).map((name) => [name, fs.readFileSync(path.join(target, name))]);
  const before = snapshot();
  env.ASTRA_MIGRATE_FROM = other;
  assert.throws(boot, /目标非空/);
  assert.deepEqual(snapshot(), before);
  assert.notEqual(first, second);
  delete env.ASTRA_MIGRATE_FROM;
  assert.equal(loadIdentity(boot()).address, first);
});

test("startup uses the external project config and leaves a broken unused default untouched", async (t) => {
  const { programRoot, base } = fixture(t);
  const unused = path.join(programRoot, "projects.json");
  const external = path.join(base, "external.json");
  const config = JSON.stringify({ selected: { root: base, mode: "readonly" } });
  fs.writeFileSync(unused, "{");
  fs.writeFileSync(external, config);
  for (const attempt of [1, 2]) {
    const server = createBridgeServer({ bridgeRoot: programRoot, projectsConfigPath: external, authMode: "none" });
    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/status`);
      assert.equal(response.status, 200);
      assert.match(JSON.stringify((await response.json()).projects), /selected/);
      assert.equal(fs.readFileSync(unused, "utf8"), "{", "unused default on boot " + attempt);
      assert.equal(fs.readFileSync(external, "utf8"), config);
    } finally {
      server.close();
    }
  }
});

test("startup rejects a broken active project config and migration still validates the source", (t) => {
  const { programRoot, base, env, boot, target } = fixture(t);
  const external = path.join(base, "external.json");
  const file = path.join(programRoot, "projects.json");
  fs.writeFileSync(file, "{}");
  fs.writeFileSync(external, "{");
  assert.throws(
    () => createBridgeServer({ bridgeRoot: programRoot, projectsConfigPath: external, authMode: "none" }).close(),
    /项目配置|external.json/
  );
  assert.equal(fs.readFileSync(external, "utf8"), "{");
  fs.writeFileSync(external, "{}");
  fs.writeFileSync(file, "{");
  env.ASTRA_PROJECTS_CONFIG = external;
  assert.throws(boot, /projects.json/);
  assert.ok(!fs.existsSync(target));
});

test("re-migration requires the recorded identity before backup and preserves it after recovery", (t) => {
  const { programRoot, base, boot } = fixture(t);
  const address = loadIdentity(programRoot).address;
  const projects = JSON.stringify({ demo: { root: base, mode: "readonly" } });
  fs.writeFileSync(path.join(programRoot, "projects.json"), projects);
  const a = boot();
  const b = path.join(base, "B");
  const migrate = () => prepareDataRoot({ env: { ASTRA_MIGRATE_FROM: a, ASTRA_BRIDGE_ROOT: b, PORT: "0" } });
  const identity = path.join(a, "identity.json");
  const saved = path.join(base, "saved.json");
  fs.renameSync(identity, saved);
  const before = fs.readdirSync(base).sort();
  assert.throws(migrate, /身份文件缺失.*identity.json/);
  assert.deepEqual(fs.readdirSync(base).sort(), before);
  assert.ok(!fs.existsSync(b));
  assert.ok(!fs.existsSync(identity));
  assert.equal(fs.readFileSync(path.join(a, "projects.json"), "utf8"), projects);
  fs.renameSync(saved, identity);
  assert.equal(migrate(), b);
  assert.equal(loadIdentity(prepareDataRoot({ root: b })).address, address);
  assert.deepEqual(fs.readFileSync(path.join(b, "identity.json")), fs.readFileSync(identity));
  assert.equal(JSON.parse(fs.readFileSync(path.join(b, ".astra-data.json"), "utf8")).migration.identity, true);
});

test("an interrupted backup is never published, retry produces a restorable backup", (t) => {
  const { programRoot, target, base, boot, env } = fixture(t);
  const address = loadIdentity(programRoot).address;
  fs.writeFileSync(path.join(programRoot, "projects.json"), "{}");
  const snapshot = (dir) => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]);
  const original = snapshot(programRoot);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import fs from "node:fs";
    import { prepareDataRoot } from "./src/data-root.mjs";
    const copy = fs.copyFileSync;
    fs.copyFileSync = (...args) => { copy(...args); process.exit(73); };
    prepareDataRoot(JSON.parse(fs.readFileSync(0, "utf8")));
  `
    ],
    { input: JSON.stringify({ programRoot, env }) }
  );
  assert.equal(child.status, 73);
  assert.deepEqual(snapshot(programRoot), original);
  assert.ok(!fs.existsSync(target));
  const parent = path.dirname(target);
  const entries = () => fs.readdirSync(parent);
  assert.ok(!entries().some((name) => name.includes(".backup-")));
  const unfinished = entries().find((name) => name.includes(".incomplete-"));
  assert.ok(unfinished);
  const restore = (source) =>
    prepareDataRoot({
      env: {
        PORT: "0",
        ASTRA_MIGRATE_FROM: source,
        ASTRA_BRIDGE_ROOT: path.join(base, "restored")
      }
    });
  assert.throws(() => restore(path.join(parent, unfinished)), /未完成/);
  assert.throws(() => prepareDataRoot({ root: path.join(parent, unfinished) }), /未完成/);
  assert.equal(boot(), target);
  const { migration } = JSON.parse(fs.readFileSync(path.join(target, ".astra-data.json"), "utf8"));
  assert.deepEqual(entries().filter((name) => name.includes(".backup-")), [migration.backup]);
  const backup = path.join(parent, migration.backup);
  assert.deepEqual(snapshot(backup), original);
  const restored = restore(backup);
  assert.equal(loadIdentity(restored).address, address);
  assert.equal(fs.readFileSync(path.join(restored, "projects.json"), "utf8"), "{}");
  assert.deepEqual(snapshot(programRoot), original);
});

test("hard interruption before target publication leaves an unusable stage and a restorable backup", (t) => {
  const { programRoot, target, env } = fixture(t);
  const address = loadIdentity(programRoot).address;
  const projects = JSON.stringify({ demo: { root: programRoot, mode: "readonly" } });
  fs.writeFileSync(path.join(programRoot, "projects.json"), projects);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import fs from "node:fs";
    import { prepareDataRoot } from "./src/data-root.mjs";
    const { programRoot, target, env } = JSON.parse(fs.readFileSync(0, "utf8"));
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === target) process.exit(74);
      rename(from, to);
    };
    prepareDataRoot({ programRoot, env });
  `
    ],
    { input: JSON.stringify({ programRoot, target, env }) }
  );
  assert.equal(child.status, 74);
  assert.ok(!fs.existsSync(target));
  const parent = path.dirname(target);
  const entries = fs.readdirSync(parent);
  const stage = path.join(parent, entries.find((name) => name.includes(".stage-")));
  const { migration } = JSON.parse(fs.readFileSync(path.join(stage, ".astra-data.json"), "utf8"));
  assert.deepEqual(entries.filter((name) => name.includes(".backup-")), [migration.backup]);
  const restore = (source) =>
    prepareDataRoot({ env: { PORT: "0", ASTRA_MIGRATE_FROM: source, ASTRA_BRIDGE_ROOT: target } });
  assert.throws(() => prepareDataRoot({ root: stage }), /未完成/);
  assert.throws(() => restore(stage), /未完成/);
  assert.deepEqual(fs.readdirSync(parent), entries);
  assert.equal(restore(path.join(parent, migration.backup)), target);
  assert.equal(loadIdentity(target).address, address);
  assert.equal(fs.readFileSync(path.join(target, "projects.json"), "utf8"), projects);
});
