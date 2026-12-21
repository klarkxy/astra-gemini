import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const maxBytes = 1024 ** 3;
const maxCount = 200;
const maxAge = 30 * 86400000;
const pageSize = 50;

function directory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("备份路径不是普通目录，请检查链接和目录权限");
  return !!stat;
}

export function withBackupLock(root, operation) {
  const base = path.join(root, ".bridge-backup");
  if (!directory(base)) fs.mkdirSync(base, { recursive: true });
  const lock = path.join(root, ".bridge-backup.lock");
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("备份事务正在进行，请稍后重试。异常退出后请先停止所有实例，确认无写入再移除空目录 .bridge-backup.lock");
  }
  try { return operation(); } finally { fs.rmdirSync(lock); }
}

export function* backupDirectories(root, filter) {
  const base = path.join(root, ".bridge-backup");
  if (!directory(base)) return;
  for (const project of fs.readdirSync(base)) {
    if (filter && project !== filter && project.toLowerCase() !== filter.toLowerCase()) continue;
    const parent = path.join(base, project);
    if (!fs.lstatSync(parent).isDirectory()) continue;
    for (const backupId of fs.readdirSync(parent)) {
      const dir = path.join(parent, backupId);
      if (fs.lstatSync(dir).isDirectory()) yield { project, backupId, dir };
    }
  }
}

function measure(dir, files, folders) {
  let bytes = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      folders?.add(file);
      bytes += measure(file, files, folders);
    }
    else {
      files?.add(file);
      if (stat.isFile()) bytes += stat.size;
    }
  }
  return bytes;
}

export function assertBackupCapacity(root, additionalBytes) {
  let bytes = additionalBytes;
  let count = 1;
  for (const { dir } of backupDirectories(root)) {
    bytes += measure(dir);
    count++;
  }
  if (bytes > maxBytes || count > maxCount) {
    throw new Error("备份将超过 200 份或 1 GiB，请先在备份页检查并确认清理，或离线归档旧备份");
  }
}

export function retentionPlan(records, verify) {
  const latest = new Set();
  const protectedIds = new Set();
  let blocked = false;
  let bytes = 0;
  for (const record of records) {
    const { dir, manifest: m } = record;
    const files = new Set();
    const folders = new Set();
    record.bytes = measure(dir, files, folders);
    bytes += record.bytes;
    if (!m) { blocked = true; continue; }
    if (m.progress || m.moving || m.status !== "completed") {
      for (const id of [m.progress?.recoveryId, m.moving?.recoveryId, m.recoveryId]) if (id) protectedIds.add(id);
      continue;
    }
    if (!/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_[a-f0-9]{12}$/.test(m.backupId) ||
        !m.backupId.startsWith(m.createdAt.replace(/[:.]/g, "-") + "_") || !Number.isFinite(Date.parse(m.createdAt))) {
      blocked = true;
      continue;
    }
    const key = JSON.stringify([m.project, m.identity]);
    if (!latest.has(key)) {
      if (!verify(dir, m)) { blocked = true; continue; }
      latest.add(key);
      continue;
    }
    if (m.retained?.length) continue;
    const owned = m.entries.filter(e => e.before !== null).map(e => path.join(dir, "files", e.path));
    owned.push(path.join(dir, "manifest.json"));
    if (owned.length !== files.size || !owned.every(file => files.has(file) && fs.lstatSync(file).isFile())) continue;
    const expected = new Set([path.join(dir, "retained")]);
    for (const file of owned) {
      for (let p = path.dirname(file); p !== dir; p = path.dirname(p)) expected.add(p);
    }
    if (folders.isSubsetOf(expected)) {
      record.owned = owned;
      record.folders = [...folders].sort((a, b) => b.length - a.length);
    }
  }
  const selected = [];
  let eligibleBytes = 0;
  const cutoff = Date.now() - maxAge;
  if (!blocked) for (const record of records.toReversed()) {
    const { manifest: m } = record;
    if (!record.owned || protectedIds.has(m.backupId)) continue;
    if (Date.parse(m.createdAt) >= cutoff && records.length - selected.length < maxCount && bytes - eligibleBytes <= maxBytes - 64 * 1024 ** 2) break;
    selected.push(record);
    eligibleBytes += record.bytes;
  }
  const revision = crypto.hash("sha256", JSON.stringify([records.map(r => [r.manifest, r.bytes]), selected.map(r => r.manifest.backupId)]));
  return { selected, summary: { total: records.length, bytes, eligible: selected.length, eligibleBytes, revision, blocked, pageSize } };
}

export function removeSelected({ selected, summary }, revision) {
  if (summary.blocked || summary.revision !== revision) throw new Error("备份已变化或损坏，请刷新并重新检查");
  for (const { dir, owned, folders } of selected) {
    for (const file of owned) fs.unlinkSync(file);
    for (const folder of folders) fs.rmdirSync(folder);
    fs.rmdirSync(dir);
  }
  return { removed: selected.length };
}
