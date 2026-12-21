import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const SECRET_FILES = [
  "projects.json",
  "token.txt",
  "join-token.txt",
  "admin-key.txt",
  "mcp-path.txt",
  "identity.json",
  "settings.json",
  "nodes.json",
  "oauth-state.json"
];

let cachedSid;
let warnedRestrict = false;

const SYSTEM32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const WHOAMI_EXE = path.join(SYSTEM32, "whoami.exe");
const ICACLS_EXE = path.join(SYSTEM32, "icacls.exe");

function currentUserSid() {
  if (cachedSid !== undefined) return cachedSid;
  cachedSid = null;
  try {
    const res = spawnSync(WHOAMI_EXE, ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", shell: false });
    if (!res.error && res.status === 0) {
      const line = (res.stdout || "").split(/\r?\n/).find((l) => l.trim());
      const sid = String((line || "").split(",")[1] || "").trim().replace(/^"|"$/g, "");
      if (/^S-1-[\d-]+$/.test(sid)) cachedSid = sid;
    }
  } catch {
    cachedSid = null;
  }
  return cachedSid;
}

export function restrictToOwner(filePath, { directory = false, strict = false } = {}) {
  if (process.platform === "win32") {
    try {
      const sid = currentUserSid();
      if (!sid) throw new Error("whoami /user 未返回当前用户 SID");
      const res = spawnSync(ICACLS_EXE, [filePath, "/inheritance:r", "/grant:r", `*${sid}:${directory ? "(OI)(CI)" : ""}F`], { shell: false });
      if (res.error || res.status !== 0) {
        throw new Error(String(res.stderr || res.stdout || res.error?.message || "icacls failed").trim());
      }
    } catch (err) {
      if (strict) throw err;
      if (!warnedRestrict) {
        warnedRestrict = true;
        console.warn(`[astra] 无法收紧文件权限 ${filePath}: ${err.message}`);
      }
    }
    return;
  }
  try {
    fs.chmodSync(filePath, directory ? 0o700 : 0o600);
  } catch (err) {
    if (strict) throw err;
  }
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readConfig(filePath, name, validate) {
  try {
    const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!entry) return undefined;
    if (!entry.isFile() && !(name === "projects.json" && entry.isSymbolicLink() && fs.statSync(filePath).isFile())) {
      throw new Error();
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(filePath));
    const config = JSON.parse(raw);
    validate(config);
    return config;
  } catch {
    // Parser and filesystem errors can contain credentials or private paths.
    const error = new Error(`无法读取 ${name}，已停止配置写入。请保留原件，检查读取权限，修复文件或从可信备份恢复后重启。`);
    error.code = "CONFIG_INVALID";
    throw error;
  }
}

export function writeSecretFile(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600, flush: true });
    restrictToOwner(tmpPath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function hardenSecretFiles(bridgeRoot, projectsConfigPath = path.join(bridgeRoot, "projects.json")) {
  for (const name of SECRET_FILES) {
    const p = path.join(bridgeRoot, name);
    if (name === "projects.json" && p !== projectsConfigPath) continue;
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isFile()) restrictToOwner(p);
  }
}
