import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const backupName = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_[a-f0-9]{12}$/;
const cleanupPrefix = ".deleting-";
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
      if (!fs.lstatSync(dir).isDirectory()) continue;
      const deleting = backupId.startsWith(cleanupPrefix) && backupName.test(backupId.slice(cleanupPrefix.length));
      const preparing = backupId.startsWith('.preparing-') && backupName.test(backupId.slice('.preparing-'.length));
      yield { project, backupId: deleting || preparing ? backupId.slice(backupId.indexOf('-') + 1) : backupId, dir, deleting, preparing };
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
    throw new Error("备份将超过 200 份或 1 GiB，请在备份页确认清理，必要时清理受保护记录以外的近期历史，或离线归档旧备份");
  }
}

export function retentionPlan(records, verify, reserve = false) {
  const latest = new Set();
  const protectedIds = new Set();
  const referenced = new Set(records.flatMap(({ manifest: m }) =>
    [m?.recoveryId, m?.progress?.recoveryId, m?.moving?.recoveryId]).filter(Boolean));
  let blockedReason = null;
  let bytes = 0;
  for (const record of records) {
    const { dir, manifest: m } = record;
    const files = new Set();
    const folders = new Set();
    record.bytes = measure(dir, files, folders);
    bytes += record.bytes;
    if (record.deleting && !m) {
      // Only a confirmed rename authorizes cleanup without a readable manifest.
      if (record.preparing && (files.size || folders.size)) { blockedReason = "manifest"; continue; }
      if (folders.has(path.join(dir, "retained")) || ![...files].every(file => fs.lstatSync(file).isFile())) continue;
      record.owned = [...files];
      record.folders = [...folders].sort((a, b) => b.length - a.length);
      continue;
    }
    if (!m) { blockedReason = "manifest"; continue; }
    if (record.preparing && !folders.size && files.size === 1 && files.has(path.join(dir, 'manifest.json'))) {
      record.owned = [...files];
      record.folders = [];
      continue;
    }
    // A patch cannot start until ready is durable. Recheck this initial snapshot under the writer lock.
    const initialPatch = m.kind === "patch" && m.status === "pending" && m.ready === undefined &&
      m.entries.every(entry => entry.after === undefined);
    // Resumed recovery copies can already carry after hashes from the previous point.
    const initialRecovery = m.kind === "recovery" && m.preparing === true &&
      (m.status === "pending" || m.status === "completed") && m.ready === undefined && !referenced.has(m.backupId);
    const failedPreparation = (initialPatch || initialRecovery || (m.status === "failed" && (m.ready === undefined || m.ready === false))) &&
      m.progress === undefined && m.moving === undefined && !m.recoveryId && !m.retained?.length;
    if (m.progress || m.moving || ((m.preparing || m.status !== "completed") && !failedPreparation)) {
      for (const id of [m.progress?.recoveryId, m.moving?.recoveryId, m.recoveryId]) if (id) protectedIds.add(id);
      continue;
    }
    if (!backupName.test(m.backupId) ||
        !m.backupId.startsWith(m.createdAt.replace(/[:.]/g, "-") + "_") || !Number.isFinite(Date.parse(m.createdAt))) {
      blockedReason = "manifest";
      continue;
    }
    const key = JSON.stringify([m.project, m.identity]);
    if (!record.deleting && !failedPreparation && !latest.has(key)) {
      if (!verify(dir, m)) {
        record.view.status = "payload_missing";
        blockedReason ??= "payload";
        continue;
      }
      latest.add(key);
      continue;
    }
    if (m.retained?.length) continue;
    const owned = m.entries.filter(e => e.before !== null).map(e => path.join(dir, "files", e.path));
    owned.push(path.join(dir, "manifest.json"));
    // A failed copy or interrupted deletion can leave only a subset of the declared files.
    if (!failedPreparation && !record.deleting && owned.length !== files.size) continue;
    if (!files.isSubsetOf(new Set(owned)) || ![...files].every(file => fs.lstatSync(file).isFile())) continue;
    const expected = new Set([path.join(dir, "retained")]);
    for (const file of owned) {
      for (let p = path.dirname(file); p !== dir; p = path.dirname(p)) expected.add(p);
    }
    if (folders.isSubsetOf(expected)) {
      record.owned = owned.filter(file => files.has(file));
      record.failedPreparation = failedPreparation;
      record.folders = [...folders].sort((a, b) => b.length - a.length);
    }
  }
  const blocked = blockedReason !== null;
  const selected = [];
  let eligibleBytes = 0;
  const cutoff = Date.now() - maxAge;
  // Finish confirmed deletions first, then reclaim failed preparations before usable history.
  const priority = r => r.deleting ? 0 : r.failedPreparation ? 1 : 2;
  if (!blocked) for (const record of records.toReversed().sort((a, b) => priority(a) - priority(b))) {
    const { manifest: m } = record;
    if (!record.owned || protectedIds.has(record.view.backupId) || (record.deleting && referenced.has(record.view.backupId))) continue;
    if (!reserve && !record.deleting && !record.failedPreparation && Date.parse(m.createdAt) >= cutoff && records.length - selected.length < maxCount &&
        bytes - eligibleBytes < maxBytes - 64 * 1024 ** 2) continue;
    selected.push(record);
    eligibleBytes += record.bytes;
  }
  const revision = crypto.hash("sha256", JSON.stringify([reserve,
    records.map(r => [r.view.project, r.view.backupId, r.deleting, r.preparing, r.manifest, r.bytes]),
    selected.map(r => [r.view.project, r.view.backupId, r.deleting && !r.manifest ? [...r.owned, ...r.folders].map(p => path.relative(r.dir, p)) : null])]));
  return { selected, summary: { total: records.length, bytes, eligible: selected.length, eligibleBytes, revision, blocked, blockedReason, pageSize } };
}

export function removeSelected({ selected, summary }, revision) {
  if (summary.blocked || summary.revision !== revision) throw new Error("备份已变化或损坏，请刷新并重新检查");
  for (const { dir, deleting, owned, folders } of selected) {
    const target = deleting ? dir : path.join(path.dirname(dir), cleanupPrefix + path.basename(dir));
    if (!deleting) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("清理目录已存在，请刷新重试");
      fs.renameSync(dir, target);
    }
    const moved = file => path.join(target, path.relative(dir, file));
    const manifest = path.join(dir, "manifest.json");
    for (const file of owned) if (file !== manifest) fs.unlinkSync(moved(file));
    for (const folder of folders) fs.rmdirSync(moved(folder));
    if (owned.includes(manifest)) fs.unlinkSync(moved(manifest));
    fs.rmdirSync(target);
  }
  return { removed: selected.length };
}
