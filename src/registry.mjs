import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, readConfig, writeSecretFile } from "./secure-file.mjs";

export const DEFAULT_DENY_PATTERNS = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/*secret*",
  "**/id_rsa*",
  "**/id_ed25519*",
  ".git/**",
  "node_modules/**",
  ".bridge-backup/**",
  "**/.bridge-backup/**"
];

function escapeRegex(str) {
  return str.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

export function globToRegex(pattern) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let regexStr = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else {
        regexStr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
    } else {
      regexStr += escapeRegex(ch);
      i += 1;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr, "i");
}

export function isDeniedPath(relPath, denyPatterns = []) {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const allPatterns = [...DEFAULT_DENY_PATTERNS, ...denyPatterns];
  return allPatterns.some((p) => globToRegex(p).test(norm));
}

export function resolveSafePath(rootDir, relPath) {
  const absRoot = path.resolve(rootDir);
  if (typeof relPath !== "string" || relPath.trim() === "") {
    throw new Error("Path must be a non-empty string.");
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Absolute paths are not allowed: ${relPath}`);
  }
  const normalizedRel = relPath.replace(/\\/g, "/");
  if (normalizedRel.split("/").includes("..")) {
    throw new Error(`Path traversal is not allowed: ${relPath}`);
  }
  const absTarget = path.resolve(absRoot, normalizedRel);
  const relFromRoot = path.relative(absRoot, absTarget);
  if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new Error(`Resolved path escapes project root: ${relPath}`);
  }

  const realRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;
  let probe = absTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    const relReal = path.relative(realRoot, realProbe);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error(`Symlink escapes project root: ${relPath}`);
    }
  }

  return absTarget;
}

function validateProjects(cfg) {
  const strings = list => Array.isArray(list) && list.every(item => typeof item === "string" && item.trim());
  if (!isRecord(cfg)) throw new Error("projects.json 必须是项目配置对象。");
  for (const [id, entry] of Object.entries(cfg)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !isRecord(entry) ||
        typeof entry.root !== "string" || !entry.root.trim() || entry.root.includes("\0") ||
        ![undefined, "readonly", "direct"].includes(entry.mode) ||
        (entry.description !== undefined && typeof entry.description !== "string") ||
        (entry.deny !== undefined && !strings(entry.deny)) ||
        (entry.allowedScripts !== undefined && !strings(entry.allowedScripts)) ||
        (entry.sdks !== undefined && entry.sdks !== "*" &&
          (!strings(entry.sdks) || entry.sdks.some(item => item.trim() === "*")))) {
      throw new Error("projects.json 项目配置无效。");
    }
  }
}

export function loadProjectsConfig(configPath) {
  return readConfig(path.resolve(configPath), "projects.json", validateProjects) ?? {};
}

export function saveProjectsConfig(configPath, cfg) {
  const resolved = path.resolve(configPath);
  loadProjectsConfig(resolved);
  validateProjects(cfg);
  const target = fs.lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()
    ? fs.realpathSync(resolved)
    : resolved;
  writeSecretFile(target, JSON.stringify(cfg, null, 2) + "\n");
  return cfg;
}

export function projectPermissions({ mode, sdks }) {
  const declared = sdks === "*" || Array.isArray(sdks);
  if (mode === "direct" && declared) return { mode, sdks };
  return {
    mode: "readonly",
    sdks: Array.isArray(sdks) && !sdks.includes("fs_read") ? [] : ["fs_read"],
    ...(mode !== "readonly" || !declared ? { needsPermissionReview: true } : {})
  };
}

export function upsertProject(configPath, projectId, entry) {
  if (typeof projectId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(projectId)) {
    throw new Error("项目别名只能包含字母、数字、短横线或下划线（1~64 字符）。");
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("项目配置必须是对象。");
  }
  const cfg = loadProjectsConfig(configPath);
  const exists = Object.hasOwn(cfg, projectId);
  if (Object.hasOwn(entry, "intent")) {
    if (!["create", "update"].includes(entry.intent)) throw new Error("项目操作必须是 create 或 update。");
    if (exists && entry.intent === "create") throw new Error("项目别名已存在，请刷新后编辑。");
    if (!exists && entry.intent === "update") throw new Error("项目已移除，请刷新列表。");
  }
  if (Object.hasOwn(entry, "expectedPermissions")) {
    const current = exists && projectPermissions(cfg[projectId]);
    if (!current || !isDeepStrictEqual(entry.expectedPermissions, { mode: current.mode, sdks: current.sdks })) {
      throw new Error("项目权限已变更，请刷新并重新编辑。");
    }
  }
  const project = exists ? { ...cfg[projectId] } : {
    mode: "readonly",
    sdks: ["fs_read"],
    description: ""
  };
  if (Object.hasOwn(entry, "root")) {
    if (typeof entry.root !== "string") throw new Error("项目目录路径必须是字符串。");
    project.root = entry.root.trim();
  }
  if (typeof project.root !== "string" || !project.root.trim()) {
    throw new Error("请填写有效的本地项目目录路径。");
  }
  const editingPermissions =
    (Object.hasOwn(entry, "mode") && entry.mode !== project.mode) ||
    (Object.hasOwn(entry, "sdks") && !isDeepStrictEqual(entry.sdks, project.sdks));
  if (editingPermissions) {
    const current = projectPermissions(project);
    project.mode = current.mode;
    project.sdks = current.sdks;
  }
  if (Object.hasOwn(entry, "mode")) {
    if (!["readonly", "direct"].includes(entry.mode)) {
      throw new Error('权限模式只能是 "readonly" 或 "direct"。');
    }
    project.mode = entry.mode;
  }
  if (Object.hasOwn(entry, "description")) {
    if (typeof entry.description !== "string") throw new Error("项目描述必须是字符串。");
    project.description = entry.description.trim();
  }
  for (const key of ["sdks", "deny", "allowedScripts"]) {
    if (!Object.hasOwn(entry, key)) continue;
    const value = entry[key];
    if (key === "allowedScripts" && value === null) {
      delete project.allowedScripts;
    } else if (key === "sdks" && value === "*") {
      project.sdks = "*";
    } else {
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
        throw new Error(key + " 必须是非空白字符串组成的数组。");
      }
      if (key === "sdks" && value.some((item) => item.trim() === "*")) {
        throw new Error('SDK 通配符 "*" 必须单独使用。');
      }
      project[key] = value;
    }
  }
  if (editingPermissions) project.sdks = projectPermissions(project).sdks;
  saveProjectsConfig(configPath, { ...cfg, [projectId]: project });
  return { ...project, ...projectPermissions(project) };
}

export function deleteProject(configPath, projectId) {
  const cfg = loadProjectsConfig(configPath);
  if (!Object.prototype.hasOwnProperty.call(cfg, projectId)) {
    return false;
  }
  delete cfg[projectId];
  saveProjectsConfig(configPath, cfg);
  return true;
}

export function listProjects(configPath, { includeRoot = false } = {}) {
  const cfg = loadProjectsConfig(configPath);
  return Object.entries(cfg).map(([id, entry]) => ({
    project: id,
    ...(includeRoot ? { root: entry.root || "" } : {}),
    ...projectPermissions(entry),
    allowedScripts: Array.isArray(entry.allowedScripts) ? entry.allowedScripts : null,
    exists: Boolean(entry.root && fs.existsSync(entry.root)),
    description: entry.description || ""
  }));
}

export function getProject(configPath, projectId) {
  if (!projectId || typeof projectId !== "string") {
    throw new Error("Missing required parameter: project");
  }
  const cfg = loadProjectsConfig(configPath);
  const entry = Object.hasOwn(cfg, projectId) ? cfg[projectId] : undefined;
  if (!entry) {
    const available = Object.keys(cfg).join(", ") || "(none)";
    throw new Error(`Unknown project "${projectId}". Registered projects: ${available}`);
  }
  if (!entry.root || !fs.existsSync(entry.root)) {
    throw new Error(`Project root does not exist for "${projectId}".`);
  }
  const mode = entry.mode || "readonly";
  if (!["readonly", "direct"].includes(mode)) {
    throw new Error(`Invalid mode "${mode}" for project "${projectId}". Use "readonly" or "direct".`);
  }
  return {
    id: projectId,
    root: path.resolve(entry.root),
    ...projectPermissions(entry),
    deny: Array.isArray(entry.deny) ? entry.deny : [],
    allowedScripts: Array.isArray(entry.allowedScripts) ? entry.allowedScripts : null,
    description: entry.description || ""
  };
}
