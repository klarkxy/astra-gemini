import { bundledSdks } from "./bundled-sdks.mjs";
import { isStockSdk } from "./stock-sdk-history.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SECRET_FILES, restrictToOwner, writeSecretFile } from "./secure-file.mjs";
import { validateIdentity } from "./identity.mjs";

const program = path.resolve(import.meta.dirname, "..");
const record = ".astra-data.json";
const version = 1;
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function resolveDataRoot({ root, env = process.env, programRoot = program } = {}) {
  const explicit = root || env.ASTRA_BRIDGE_ROOT || env.KIMI_BRIDGE_ROOT;
  if (explicit) return path.resolve(explicit);
  switch (env.ASTRA_MODE || "source") {
    case "installed":
      if (!env.LOCALAPPDATA) throw new Error("安装版需要 LOCALAPPDATA 或 ASTRA_BRIDGE_ROOT");
      return path.resolve(env.LOCALAPPDATA, "AstraGemini");
    case "portable": return path.resolve(programRoot, "data");
    case "docker": return "/data";
    case "source": return path.resolve(programRoot);
    default: throw new Error("未知 ASTRA_MODE");
  }
}

function readRecord(root) {
  if (/\.(?:incomplete|stage)-[a-z0-9]{6}$/i.test(path.basename(root))) {
    throw new Error("迁移未完成，请从原目录重试或选择已验证的正式备份");
  }
  const file = path.join(root, record);
  if (!stat(file)) return null;
  if (!stat(file).isFile()) throw new Error("数据版本记录异常，请恢复");
  let data;
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("数据版本记录损坏，请恢复"); }
  if (data?.version !== version) throw new Error("数据版本不兼容，请升级程序或恢复备份");
  if (data.migration?.identity && !stat(path.join(root, "identity.json"))) {
    throw new Error("迁移的身份文件缺失，请从备份恢复 identity.json");
  }
  return data;
}

export function resolveProjectsConfigPath(root, override, env = process.env) {
  return path.resolve(override || env.ASTRA_PROJECTS_CONFIG || env.KIMI_PROJECTS_CONFIG || path.join(root, "projects.json"));
}

function validate(root, projectsConfigPath) {
  for (const name of SECRET_FILES) {
    const project = name === "projects.json";
    const file = project && projectsConfigPath ? projectsConfigPath : path.join(root, name);
    const label = project ? "项目配置 " + path.basename(file) : name;
    const entry = stat(file);
    if (!entry) continue;
    const activeLink = project && projectsConfigPath && entry.isSymbolicLink();
    if (!(activeLink ? fs.statSync(file, { throwIfNoEntry: false }) : entry)?.isFile()) {
      throw new Error(label + " 必须为普通文件");
    }
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) throw new Error(label + " 为空，请恢复可信副本后重启，保留原件以便排查");
    if (!name.endsWith(".json")) continue;
    let value;
    try { value = JSON.parse(text); } catch { throw new Error(label + " 已损坏，请恢复可信副本后重启，保留原件以便排查"); }
    if (!value || typeof value !== "object" || (Array.isArray(value) && name !== "nodes.json")) {
      throw new Error(label + " 格式错误，请恢复可信副本后重启，保留原件以便排查");
    }
    if (name === "identity.json") validateIdentity(value);
    if (name === "settings.json" && Object.hasOwn(value, "nodeSecret") && !/^[a-f0-9]{64}$/i.test(value.nodeSecret)) {
      throw new Error("节点密钥无效，请恢复 settings.json");
    }
  }
}

// Only user state may cross the program/data boundary. Never follow links into other trees.
function inventory(root) {
  const files = [];
  function visit(rel) {
    const file = path.join(root, rel);
    const entry = stat(file);
    if (!entry) return;
    // The old Docker entrypoint linked this one directory to /app/sdks/global.
    if (entry.isSymbolicLink() && rel === path.join("sdks", "global")) {
      const link = fs.readlinkSync(file);
      const builtIn = path.join(program, rel);
      if (link === builtIn || link === path.toNamespacedPath(builtIn)) return;
    }
    if (entry.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(path.join(rel, child));
    } else if (entry.isFile()) {
      if (rel === path.join("sdks", "projects", ".gitkeep")) return;
      if (path.dirname(rel) === path.join("sdks", "global") && rel.endsWith(".mjs")) {
        const name = path.basename(rel, ".mjs");
        const current = path.join(program, rel);
        if (bundledSdks.has(name) && stat(current)?.isFile() &&
            (isStockSdk(file, name) || (file !== current && sameFile(file, current)))) return;
      }
      files.push(rel);
    } else throw new Error("迁移遇到链接或特殊文件，请选择普通文件副本");
  }
  for (const name of [...SECRET_FILES, ".bridge-backup", "sdks"]) visit(name);
  return files;
}

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  restrictToOwner(dir, { directory: true, strict: true });
}

function copyAndVerify(source, dest, files) {
  for (const rel of files) {
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(source, rel), target, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") fs.chmodSync(target, 0o600);
  }
  validate(dest);
  verify(source, dest, files);
}

function sameFile(a, b) {
  const size = fs.statSync(a).size;
  if (size !== fs.statSync(b).size) return false;
  const block = Buffer.allocUnsafe(Math.min(size, 65536));
  const other = Buffer.allocUnsafe(block.length);
  const left = fs.openSync(a, "r");
  let right;
  try {
    right = fs.openSync(b, "r");
    for (let offset = 0; offset < size; offset += block.length) {
      const n = Math.min(size - offset, block.length);
      if (fs.readSync(left, block, 0, n, offset) !== n || fs.readSync(right, other, 0, n, offset) !== n ||
          !block.subarray(0, n).equals(other.subarray(0, n))) return false;
    }
    return true;
  } finally {
    fs.closeSync(left);
    if (right !== undefined) fs.closeSync(right);
  }
}

function verify(source, dest, files) {
  if (JSON.stringify(inventory(source)) !== JSON.stringify(files) || files.some(rel =>
    !sameFile(path.join(source, rel), path.join(dest, rel)))) {
    throw new Error("迁移校验失败，请停服后从原目录重试");
  }
}

function publishDirectory(stage, target) {
  // Windows can briefly retain handles after closing files in the staged tree.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(stage, target);
      break;
    } catch (err) {
      if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(err.code) ||
          attempt >= 5 || stat(target)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

function createBackup(source, target, files) {
  const prefix = target + ".incomplete-";
  const pending = fs.mkdtempSync(prefix);
  const backup = target + ".backup-" + pending.slice(prefix.length);
  try {
    privateDirectory(pending);
    copyAndVerify(source, pending, files);
    publishDirectory(pending, backup);
  } catch (err) {
    fs.rmSync(pending, { recursive: true, force: true, maxRetries: 3 });
    throw err;
  }
  return backup;
}

function migrate(source, target, env) {
  if (!stat(source)?.isDirectory()) throw new Error("请选择有效的旧数据目录");
  const relative = path.relative(source, target);
  if (!relative || ["sdks", ".bridge-backup"].includes(relative.split(path.sep)[0])) {
    throw new Error("请将迁移目标放在旧数据文件之外");
  }
  if (stat(target) && fs.readdirSync(target).length) throw new Error("目标非空，请选择空目录或恢复备份");
  readRecord(source);
  validate(source);
  const files = inventory(source);
  if (!files.length) throw new Error("迁移来源为空，请重新选择");
  const probe = spawnSync(process.execPath, ["-e",
    'require("node:net").createServer().listen(Number(process.argv[1]), process.argv[2], function(){this.close()})',
    String(env.PORT || 3939), env.HOST || "127.0.0.1"], { timeout: 5000 });
  if (probe.status !== 0) throw new Error("请先停止旧服务并确认监听端口已释放");
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const backup = createBackup(source, target, files);
  const stage = fs.mkdtempSync(target + ".stage-");
  try {
    privateDirectory(stage);
    copyAndVerify(backup, stage, files);
    verify(source, stage, files);
    saveRecord(stage, { backup: path.basename(backup), files: files.length, identity: files.includes("identity.json") });
    if (stat(target)) fs.rmdirSync(target); // Only an empty directory can be removed.
    publishDirectory(stage, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

function saveRecord(root, migration) {
  writeSecretFile(path.join(root, record), JSON.stringify({ version, createdAt: new Date().toISOString(), migration }) + "\n");
}

export function prepareDataRoot({ root, env = process.env, programRoot = program, projectsConfigPath } = {}) {
  const target = resolveDataRoot({ root, env, programRoot });
  if (stat(target) && !stat(target).isDirectory()) throw new Error("数据目录不能是链接或文件");
  const activeProjects = resolveProjectsConfigPath(target, projectsConfigPath, env);
  const current = readRecord(target);
  const explicit = root || env.ASTRA_BRIDGE_ROOT || env.KIMI_BRIDGE_ROOT;
  if (current) {
    if (!root && env.ASTRA_MIGRATE_FROM) throw new Error("迁移目标非空，请选择空目录；普通启动请清除 ASTRA_MIGRATE_FROM");
    validate(target, activeProjects);
    return target;
  }
  let sources = [];
  if (!root && env.ASTRA_MIGRATE_FROM) sources = [path.resolve(env.ASTRA_MIGRATE_FROM)];
  else if (!explicit && ["installed", "portable"].includes(env.ASTRA_MODE)) {
    sources = [programRoot, path.join(programRoot, "data")].filter(dir =>
      path.relative(dir, target) && stat(dir) && (stat(path.join(dir, record)) || inventory(dir).length));
  }
  if (sources.length > 1) throw new Error("存在多个来源，请用 ASTRA_MIGRATE_FROM 选择一个旧目录");
  if (sources.length) {
    if (activeProjects !== path.join(target, "projects.json")) validate(target, activeProjects);
    migrate(sources[0], target, env);
  } else {
    validate(target, activeProjects);
    if (!explicit && ["installed", "portable"].includes(env.ASTRA_MODE) && stat(target) && fs.readdirSync(target).length) {
      throw new Error("目标非空且缺少版本记录，请确认后用 ASTRA_BRIDGE_ROOT 指定已有数据，或恢复备份");
    }
    if (!stat(target) || (!explicit && ["installed", "portable", "docker"].includes(env.ASTRA_MODE))) privateDirectory(target);
    saveRecord(target, null);
  }
  return target;
}

if (import.meta.main) {
  try { console.log(prepareDataRoot()); } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
