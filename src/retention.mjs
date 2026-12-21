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

// Only match paths discovered by lstat. Never resolve a path supplied by a deletion plan.
function fingerprint(dir, file) {
  const s = fs.lstatSync(file, { bigint: true });
  const rel = path.relative(dir, file).split(path.sep).join('/');
  return JSON.stringify([rel, String(s.dev), String(s.ino), String(s.birthtimeNs),
    s.isDirectory() ? 'dir' : s.isFile() ? `${s.size}:${s.mtimeNs}` : 'link']);
}

function deletionPlan(dir, project, id, files, folders) {
  return JSON.stringify([project, id, [...files, ...folders].map(file => fingerprint(dir, file)).sort()]);
}

function readDeletion(dir, project, id) {
  const sidecar = dir + '.json';
  const files = new Set(), folders = new Set();
  const receipt = fs.lstatSync(sidecar, { throwIfNoEntry: false });
  const actualBytes = measure(dir, files, folders) + (receipt?.isFile() ? receipt.size : 0);
  // Unverified residue consumes bytes, but grants no deletion rights or backup slot.
  const fallback = files.size || folders.size
    ? { actualBytes, reclaimableBytes: 0, unverified: true }
    : { actualBytes, reclaimableBytes: 0, owned: [], folders: [] };
  if (!receipt?.isFile()) return fallback;
  let plan, parsed;
  try {
    plan = fs.readFileSync(sidecar, 'utf8');
    if (path.basename(dir) !== cleanupPrefix + crypto.hash('sha256', plan) + '-' + id) return fallback;
    parsed = JSON.parse(plan);
  } catch { return fallback; }
  if (!Array.isArray(parsed)) return fallback;
  const [owner, backupId, entries] = parsed;
  if (owner !== project || backupId !== id || !Array.isArray(entries) || !entries.every(e => typeof e === 'string')) return fallback;
  const allowed = new Set(entries);
  const matches = file => allowed.has(fingerprint(dir, file));
  const owned = [...files].filter(file => matches(file) && fs.lstatSync(file).isFile());
  const parents = [...folders].filter(matches).sort((a, b) => b.length - a.length);
  const reclaimableBytes = owned.reduce((sum, file) => sum + fs.lstatSync(file).size, receipt.size);
  return { owned, folders: parents, actualBytes, reclaimableBytes, sidecar, plan };
}

function orphanReceipt(file, project, stat) {
  const target = file.slice(0, -5);
  const suffix = path.basename(target).slice(cleanupPrefix.length);
  const id = suffix.slice(65);
  if (!/^[a-f0-9]{64}-/.test(suffix) || !backupName.test(id) || fs.lstatSync(target, { throwIfNoEntry: false })) return;
  const unknown = { actualBytes: stat.size, reclaimableBytes: 0, unverified: true };
  try {
    const plan = fs.readFileSync(file, 'utf8');
    if (crypto.hash('sha256', plan) !== suffix.slice(0, 64)) return unknown;
    const [owner, backupId, entries, nonce] = JSON.parse(plan);
    if (owner !== project || backupId !== id || !Array.isArray(entries) || !/^[0-9a-f-]{36}$/.test(nonce)) return unknown;
    return { orphan: true, actualBytes: stat.size, reclaimableBytes: stat.size, owned: [file], plan };
  } catch { return unknown; }
}

export function* backupDirectories(root, filter) {
  const base = path.join(root, ".bridge-backup");
  if (!directory(base)) return;
  for (const project of fs.readdirSync(base)) {
    if (filter && project !== filter && project.toLowerCase() !== filter.toLowerCase()) continue;
    const parent = path.join(base, project);
    const parentStat = fs.lstatSync(parent);
    if (parentStat.isFile()) yield { looseBytes: parentStat.size };
    if (!parentStat.isDirectory()) continue;
    for (const backupId of fs.readdirSync(parent)) {
      const dir = path.join(parent, backupId);
      const stat = fs.lstatSync(dir);
      if (stat.isFile()) {
        if (backupId.startsWith(cleanupPrefix) && backupId.endsWith('.json')) {
          const target = dir.slice(0, -5);
          const id = path.basename(target).slice(cleanupPrefix.length).replace(/^[a-f0-9]{64}-/, '');
          if (backupName.test(id) && fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) continue;
          const retry = orphanReceipt(dir, project, stat);
          if (retry) { yield { project, backupId, dir, deleting: true, retry }; continue; }
        }
        yield { looseBytes: stat.size };
      }
      if (!stat.isDirectory()) continue;
      if (backupId.startsWith(cleanupPrefix)) {
        const suffix = backupId.slice(cleanupPrefix.length);
        const id = suffix.replace(/^[a-f0-9]{64}-/, '');
        if (backupName.test(id)) {
          const retry = readDeletion(dir, project, id);
          yield { project, backupId: id, dir, deleting: true, retry };
          continue;
        }
      }
      const preparing = backupId.startsWith('.preparing-') && backupName.test(backupId.slice('.preparing-'.length));
      yield { project, backupId: preparing ? backupId.slice(backupId.indexOf('-') + 1) : backupId, dir, preparing };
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
  for (const { dir, retry, looseBytes } of backupDirectories(root)) {
    if (looseBytes !== undefined) { bytes += looseBytes; continue; }
    bytes += retry ? retry.actualBytes : measure(dir);
    if (!retry?.unverified && !retry?.orphan) count++;
  }
  if (bytes > maxBytes || count > maxCount) {
    throw new Error("备份将超过 200 份或 1 GiB，请在备份页确认清理，必要时清理受保护记录以外的近期历史，或离线归档旧备份");
  }
}

export function retentionPlan(records, verify, reserve = false, previewFiles, looseBytes = 0) {
  const latest = new Set();
  const protectedIds = new Set();
  const referenced = new Set(records.flatMap(({ manifest: m }) =>
    [m?.recoveryId, m?.progress?.recoveryId, m?.moving?.recoveryId]).filter(Boolean));
  const slots = records.filter(r => !r.retry?.unverified && !r.retry?.orphan).length;
  let blockedReason = null;
  let bytes = looseBytes;
  for (const record of records) {
    const { dir, manifest: m } = record;
    if (record.retry) {
      Object.assign(record, record.retry);
      bytes += record.actualBytes;
      continue;
    }
    const files = new Set();
    const folders = new Set();
    record.actualBytes = measure(dir, files, folders);
    bytes += record.actualBytes;
    if (record.preparing) {
      if (record.staged && !folders.size && files.size === record.staged.length && record.staged.every(file => files.has(file))) {
        record.owned = record.staged;
        record.folders = [];
      }
      continue;
    }
    if (!m) { blockedReason = "manifest"; continue; }
    // A patch cannot start until ready is durable. Recheck this initial snapshot under the writer lock.
    const initialPatch = m.kind === "patch" && m.status === "pending" && m.ready === undefined &&
      (m.preview !== undefined || m.entries.every(entry => entry.after === undefined));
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
    const preview = failedPreparation && m.kind === "patch" && m.preview;
    if (preview) {
      try { owned.push(...previewFiles(dir, m, files)); }
      catch { continue; }
    }
    for (const tmp of record.temps ?? []) if (!owned.includes(tmp)) owned.push(tmp);
    owned.push(path.join(dir, "manifest.json"));
    // A failed copy or interrupted deletion can leave only a subset of the declared files.
    if (!failedPreparation && !record.deleting && owned.length !== files.size) continue;
    if (!files.isSubsetOf(new Set(owned)) || ![...files].every(file => fs.lstatSync(file).isFile())) continue;
    const expected = new Set([path.join(dir, "retained")]);
    if (preview) expected.add(path.join(dir, preview.name));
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
  let eligibleBytes = 0, releasedSlots = 0;
  const cutoff = Date.now() - maxAge;
  // Finish confirmed deletions first, then reclaim failed preparations before usable history.
  const priority = r => r.deleting ? 0 : r.failedPreparation ? 1 : 2;
  if (!blocked) for (const record of records.toReversed().sort((a, b) => priority(a) - priority(b))) {
    const { manifest: m } = record;
    const protectedPoint = protectedIds.has(record.view.backupId) || (record.deleting && referenced.has(record.view.backupId));
    const withinLimits = !reserve && !record.deleting && !record.failedPreparation && Date.parse(m.createdAt) >= cutoff &&
      slots - releasedSlots < maxCount && bytes - eligibleBytes < maxBytes - 64 * 1024 ** 2;
    if (!record.owned || protectedPoint || withinLimits) {
      if (!record.temps?.length || record.failedPreparation) continue;
      record.tempOnly = true;
      record.owned = record.temps;
      record.folders = [];
      record.reclaimableBytes = record.temps.reduce((sum, file) => sum + fs.lstatSync(file).size, 0);
    }
    record.plan = record.retry?.plan ?? deletionPlan(record.dir, record.view.project, record.view.backupId, record.owned, record.folders);
    selected.push(record);
    if (!record.orphan && !record.tempOnly) releasedSlots++;
    eligibleBytes += record.reclaimableBytes ?? record.actualBytes;
  }
  const revision = crypto.hash("sha256", JSON.stringify([reserve, looseBytes,
    records.map(r => [r.view.project, r.view.backupId, r.deleting, r.preparing, r.manifest, r.actualBytes, r.reclaimableBytes]),
    selected.map(r => [r.view.project, r.view.backupId, r.plan])]));
  return { selected, summary: { total: records.length, bytes, eligible: selected.length, eligibleBytes, revision, blocked, blockedReason, pageSize } };
}

export function removeSelected({ selected, summary }, revision) {
  if (summary.blocked || summary.revision !== revision) throw new Error("备份已变化或损坏，请刷新并重新检查");
  for (const { dir, deleting, preparing, owned, folders, plan, retry, tempOnly } of selected) {
    if (tempOnly) {
      const allowed = new Set(JSON.parse(plan)[2]);
      for (const file of owned) {
        if (!allowed.has(fingerprint(dir, file))) throw new Error('临时清单已变化，请刷新重试');
        fs.unlinkSync(file);
      }
      continue;
    }
    // Staged manifests are already isolated. Never derive a tombstone ID from their prefix.
    if (preparing && !deleting) throw new Error('准备目录只能原地清理');
    if (retry?.orphan) {
      if (fs.lstatSync(dir.slice(0, -5), { throwIfNoEntry: false }) || !fs.lstatSync(dir).isFile() ||
          fs.readFileSync(dir, 'utf8') !== plan) throw new Error('清理收据已变化，请刷新重试');
      fs.unlinkSync(dir);
      continue;
    }
    // A fresh nonce keeps an interrupted pre-rename write from blocking a later attempt.
    const receipt = deleting ? plan : JSON.stringify([...JSON.parse(plan), crypto.randomUUID()]);
    const target = deleting ? dir : path.join(path.dirname(dir), cleanupPrefix + crypto.hash('sha256', receipt) + '-' + path.basename(dir));
    const sidecar = deleting ? retry?.sidecar : target + '.json';
    if (!deleting) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("清理目录已存在，请刷新重试");
      const fd = fs.openSync(sidecar, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, receipt);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(dir, target);
      } catch (error) {
        fs.unlinkSync(sidecar);
        throw error;
      }
    }
    const allowed = new Set(JSON.parse(plan)[2]);
    const moved = file => {
      const dest = path.join(target, path.relative(dir, file));
      if (!allowed.has(fingerprint(target, dest))) throw new Error("清理对象已变化，请刷新重试");
      return dest;
    };
    const manifest = path.join(dir, "manifest.json");
    for (const file of owned) if (file !== manifest) fs.unlinkSync(moved(file));
    for (const folder of folders) {
      const dest = moved(folder);
      if (!fs.readdirSync(dest).length) fs.rmdirSync(dest);
    }
    if (owned.includes(manifest)) fs.unlinkSync(moved(manifest));
    if (sidecar && fs.lstatSync(sidecar).isFile() && fs.readFileSync(sidecar, 'utf8') === receipt) fs.unlinkSync(sidecar);
    if (!fs.readdirSync(target).length) fs.rmdirSync(target);
  }
  return { removed: selected.length };
}
