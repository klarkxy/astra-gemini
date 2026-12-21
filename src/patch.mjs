import { inflateSync } from 'node:zlib';
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { isDeniedPath, resolveSafePath } from "./registry.mjs";

import { assertBackupCapacity, backupDirectories, retentionPlan, removeSelected, withBackupLock } from "./retention.mjs";

const FILE_LIMIT = 64 * 1024 * 1024;
const SPACE_RESERVE = 64 * 1024 * 1024;

function fileBytes(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

function patchBytes(file) {
  const size = fileBytes(file);
  if (size > FILE_LIMIT) throw new Error("单文件超过 64 MiB，请拆分后重试: " + path.basename(file));
  return size;
}

function checkSpace(backupDir, backupBytes, root, writes) {
  const volumes = new Map();
  function add(folder, bytes, label) {
    while (!fs.existsSync(folder)) {
      const parent = path.dirname(folder);
      if (parent === folder) throw new Error("无法确定" + label + "所在磁盘");
      folder = parent;
    }
    const dev = fs.statSync(folder).dev;
    const volume = volumes.get(dev) ?? { folder, bytes: 0, label };
    volume.bytes += bytes;
    volumes.set(dev, volume);
  }
  add(backupDir, backupBytes, "备份目录");
  for (const [rel, bytes] of writes) add(path.dirname(resolveSafePath(root, rel)), bytes, "项目目录");
  for (const { folder, bytes, label } of volumes.values()) {
    let available;
    try {
      const { bavail, bsize } = fs.statfsSync(folder);
      available = bavail * bsize;
      if (!Number.isFinite(available) || bsize <= 0) throw new Error("磁盘统计无效");
    } catch (error) {
      throw new Error("无法检查" + label + "可用空间，请检查磁盘后重试", { cause: error });
    }
    if (available < bytes + SPACE_RESERVE) {
      throw new Error(label + "磁盘空间不足，请释放空间后重试。需 " + (bytes + SPACE_RESERVE) +
        " 字节（含 64 MiB 预留），可用 " + available + " 字节");
    }
  }
}

function storageError(error) {
  if (!/ENOSPC|EDQUOT|no space left on device|disk full/i.test(error.code + " " + error.message)) return error;
  return new Error("磁盘空间或配额不足，请释放空间后重试 (" + (error.code || "ENOSPC") + ")", { cause: error });
}

function markFailed(dir, manifest, error) {
  manifest.status = "failed";
  try {
    save(dir, manifest);
  } catch (saveError) {
    // The last atomic manifest remains available when the disk is full.
    return storageError(saveError);
  }
  return storageError(error);
}

function hashBuffer(buf, algo = "sha256") {
  return crypto.createHash(algo).update(buf).digest("hex");
}

function timingSafeHexEqual(a, b) {
  const ba = Buffer.from(String(a || "").trim().toLowerCase(), "utf8");
  const bb = Buffer.from(String(b || "").trim().toLowerCase(), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isPlainObject(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function normalizeRelPath(rawPath) {
  return rawPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

export function normalizeExpectedHashes(input) {
  if (input === undefined || input === null) return null;
  let val = input;
  if (typeof val === "string") {
    if (!val.trim()) {
      throw new Error("Invalid expectedHashes: empty string.");
    }
    try {
      val = JSON.parse(val);
    } catch {
      throw new Error("Invalid expectedHashes: not valid JSON.");
    }
  }
  if (Array.isArray(val)) {
    const out = Object.create(null);
    for (const item of val) {
      if (!isPlainObject(item) || typeof item.path !== "string" || !item.path.trim()) {
        throw new Error("Invalid expectedHashes entry: missing path.");
      }
      const rel = normalizeRelPath(item.path.trim());
      if (!rel) {
        throw new Error("Invalid expectedHashes entry: missing path.");
      }
      if (item.exists === false) {
        out[rel] = null;
      } else {
        if (typeof item.hash !== "string" || !item.hash.trim()) {
          throw new Error(`Invalid expectedHashes entry for "${rel}": hash is required unless exists is false.`);
        }
        out[rel] = item.hash.trim();
      }
    }
    return out;
  }
  if (isPlainObject(val)) {
    const out = Object.create(null);
    for (const [rawKey, expHash] of Object.entries(val)) {
      const rel = normalizeRelPath(rawKey.trim());
      if (!rel) {
        throw new Error("Invalid expectedHashes entry: empty path key.");
      }
      if (expHash === null) {
        out[rel] = null;
      } else if (typeof expHash === "string" && expHash.trim()) {
        out[rel] = expHash.trim();
      } else {
        throw new Error(`Invalid expectedHashes entry for "${rel}": expected non-empty hash string or null.`);
      }
    }
    return out;
  }
  throw new Error("Invalid expectedHashes: expected an array or plain object.");
}

function getBackupRoot(bridgeRoot, projectId) {
  const base = path.join(bridgeRoot, ".bridge-backup");
  const parent = path.join(base, projectId);
  for (const folder of [base, parent]) {
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("备份路径包含链接或目录类型错误");
  }
  return parent;
}

function identity(root) {
  const real = fs.realpathSync.native(root);
  const stat = fs.statSync(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error("项目根目录无效");
  return hashBuffer(JSON.stringify([real, String(stat.dev), String(stat.ino)]));
}

function fileHash(root, rel) {
  const abs = resolveSafePath(root, rel);
  for (let p = abs; p !== path.resolve(root); p = path.dirname(p)) {
    const stat = fs.lstatSync(p, { throwIfNoEntry: false });
    if (stat && !(p === abs ? stat.isFile() : stat.isDirectory())) {
      throw new Error("路径类型已改变或包含链接: " + rel);
    }
  }
  return fs.lstatSync(abs, { throwIfNoEntry: false }) ? hashFileContents(abs) : null;
}

function hashFileContents(file) {
  const chunkSize = 256 * 1024;
  if (fileBytes(file) <= chunkSize) return hashBuffer(fs.readFileSync(file));
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(chunkSize);
  const fd = fs.openSync(file, "r");
  try {
    let count;
    while ((count = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, count));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function checkBackupPath(rel) {
  if (typeof rel !== "string" || /[\\\0]/.test(rel) || (process.platform === "win32" && rel.includes(":")) || rel.split("/").some(p => !p || p === "." || p === "..")) {
    throw new Error("备份路径无效");
  }
}

function entryDigest(m) {
  const fields = [m.project, m.backupId, m.kind, m.identity, m.entries];
  if (m.preparing === true) fields.push("preparing");
  if (m.preview !== undefined) fields.push(["preview", m.preview]);
  return hashBuffer(JSON.stringify(fields));
}

const temporaryManifest = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/;

// Bind each temporary UUID to the exact serialized save, including rollback-only
// fields outside entryDigest. The random prefix keeps retries independent.
function temporaryName(bytes, nonce = crypto.randomBytes(4).toString('hex')) {
  const hash = crypto.createHash('sha256').update(nonce).update(bytes).digest('hex');
  return `${nonce}-${hash.slice(0, 4)}-8${hash.slice(4, 7)}-a${hash.slice(7, 10)}-${hash.slice(10, 22)}.tmp`;
}

function verifiedTemps(dir, m) {
  const names = fs.readdirSync(dir).filter(name => temporaryManifest.test(name));
  if (!names.length) return [];
  const verified = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > FILE_LIMIT) return [];
      const bytes = fs.readFileSync(file);
      const next = load(dir, m.project, m.backupId, false, name);
      if (next.createdAt !== m.createdAt || next.identity !== m.identity || next.kind !== m.kind ||
          next.entries.length !== m.entries.length || next.entries.some((entry, i) =>
            entry.path !== m.entries[i].path || entry.before !== m.entries[i].before ||
            (m.entries[i].after !== undefined && entry.after !== m.entries[i].after))) return [];
      if (temporaryName(bytes, name.slice(0, 8)) === name && bytes.equals(Buffer.from(JSON.stringify(next, null, 2)))) {
        verified.push(file);
        continue;
      }
      // Older random UUIDs have no content binding. Reconstruct only deterministic transitions.
      if (name[14] !== '4' || m.kind !== 'patch' || m.status !== 'pending' || m.preview?.patch) return [];
      const expected = structuredClone(m);
      if (m.ready === true) {
        expected.status = 'completed';
        delete expected.progress;
        delete expected.moving;
        delete expected.retained;
        delete expected.recoveryId;
      } else if (m.preview && m.entries.every(e => validHash(e.after))) {
        delete expected.preview;
        expected.ready = true;
      } else return [];
      expected.entryDigest = entryDigest(expected);
      if (!bytes.equals(Buffer.from(JSON.stringify(expected, null, 2)))) return [];
      verified.push(file);
    } catch { return []; }
  }
  return verified;
}

function save(dir, manifest) {
  manifest.entryDigest = entryDigest(manifest);
  const bytes = JSON.stringify(manifest, null, 2);
  const temp = path.join(dir, temporaryName(bytes));
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temp, path.join(dir, 'manifest.json'));
  } catch (error) {
    if (error.code !== 'EEXIST') fs.rmSync(temp, { force: true });
    throw error;
  }
}

function previewInputs(root, paths) {
  const attributes = new Map();
  for (const rel of paths) {
    for (let folder = path.posix.dirname(rel); ; folder = path.posix.dirname(folder)) {
      const name = path.posix.join(folder, '.gitattributes');
      if (!paths.includes(name) && !attributes.has(name)) {
        const file = resolveSafePath(root, name);
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          patchBytes(file);
          attributes.set(name, fileHash(root, name));
        }
      }
      if (folder === '.') break;
    }
  }
  return { name: 'preview-' + crypto.randomUUID(), attributes: [...attributes] };
}

// Recovery must work with only enough free space for a deletion receipt. Parse
// unified hunks without invoking Git or materializing another working tree.
function gitTarget(raw) {
  if (raw.startsWith('"')) {
    const bytes = Buffer.from(raw.slice(1, -1)).toString('latin1').replace(/\\([0-7]{3}|.)/g, (_, code) => {
      if (code.length === 3) return String.fromCharCode(parseInt(code, 8));
      return ({ a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' })[code] ?? code;
    });
    raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(bytes, 'latin1'));
  }
  return raw.slice(raw.indexOf('/') + 1);
}

// A Git delta header describes the instruction stream, not the output. Read
// the two little-endian varints from its bounded, inflated base85 payload.
function deltaOutputSize(lines, start, length) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';
  const chunks = [];
  for (let i = start; lines[i]; i++) {
    const line = lines[i];
    const size = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'.indexOf(line[0]) + 1;
    if (!size || line.length !== 1 + 5 * Math.ceil(size / 4)) throw new Error('二进制补丁编码无效');
    const bytes = Buffer.alloc(Math.ceil(size / 4) * 4);
    for (let p = 1, offset = 0; p < line.length; p += 5, offset += 4) {
      let value = 0;
      for (const c of line.slice(p, p + 5)) {
        const digit = alphabet.indexOf(c);
        if (digit < 0) throw new Error('二进制补丁编码无效');
        value = value * 85 + digit;
      }
      bytes.writeUInt32BE(value, offset);
    }
    chunks.push(bytes.subarray(0, size));
  }
  const delta = inflateSync(Buffer.concat(chunks), { maxOutputLength: FILE_LIMIT });
  if (delta.length !== length) throw new Error('二进制补丁长度无效');
  let offset = 0;
  function readSize() {
    let n = 0;
    for (let scale = 1; offset < delta.length && scale <= Number.MAX_SAFE_INTEGER; scale *= 128) {
      const byte = delta[offset++];
      n += (byte & 127) * scale;
      if (!(byte & 128)) return n;
    }
    throw new Error('二进制补丁大小无效');
  }
  readSize();
  return readSize();
}

function binaryOutputBytes(patch, binaryCount) {
  if (!binaryCount && !patch.includes('GIT binary patch')) return 0;
  const lines = patch.split(/\r?\n/);
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== 'GIT binary patch') continue;
    const header = /^(literal|delta) (\d+)$/.exec(lines[i + 1]);
    if (!header) throw new Error('无法确认二进制补丁输出大小');
    const length = Number(header[2]);
    const size = header[1] === 'literal' ? length : deltaOutputSize(lines, i + 2, length);
    if (!Number.isSafeInteger(size) || size > FILE_LIMIT) throw new Error('单文件超过 64 MiB，请拆分后重试');
    total += size;
    binaryCount--;
  }
  if (binaryCount > 0) throw new Error('无法确认二进制补丁输出大小');
  return total;
}

function previewHunks(patch) {
  const lines = patch.split('\n');
  const changes = new Map();
  let hunks;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('diff --git ')) {
      hunks = undefined;
      let j = i + 1;
      while (/^(new file mode|deleted file mode|old mode|new mode) /.test(lines[j])) j++;
      const index = /^index [a-f0-9]+\.\.([a-f0-9]{40}|[a-f0-9]{64})(?: |$)/.exec(lines[j]);
      const empty = lines[i + 1].startsWith('new file mode ') && !lines[j + 1]?.startsWith('--- ') && lines[j + 1] !== 'GIT binary patch';
      if (empty || (index && lines[j + 1] === 'GIT binary patch')) {
        const header = lines[i].slice(11);
        const target = header.startsWith('"') ? header.match(/ ("(?:[^"\\]|\\.)*")$/)?.[1] : header.slice((header.length + 1) / 2);
        const rel = gitTarget(target);
        if (changes.has(rel)) throw new Error('预演目标重复');
        changes.set(rel, empty ? { empty: true } : { blob: index[1] });
      }
      continue;
    }
    if (lines[i].startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      const target = lines[++i].slice(4).split('\t')[0];
      const rel = gitTarget(target);
      hunks = [];
      if (target !== '/dev/null') {
        if (changes.has(rel)) throw new Error('预演目标重复');
        changes.set(rel, hunks);
      }
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!match || !hunks) continue;
    let removed = Number(match[2] ?? 1), added = Number(match[4] ?? 1);
    const hunk = { start: Math.max(0, Number(match[3]) - 1), old: [], next: [], end: true };
    while (removed || added) {
      const line = lines[++i];
      const op = line?.[0] ?? ' ';
      if (line === undefined || ![' ', '+', '-'].includes(op)) throw new Error('预演差异不完整');
      hunk.end = op !== ' ';
      const noLF = lines[i + 1]?.startsWith('\\ ');
      const text = line.slice(1) + (noLF ? '' : '\n');
      if (noLF) i++;
      if (op !== '+') { hunk.old.push(text); removed--; }
      if (op !== '-') { hunk.next.push(text); added--; }
      if (removed < 0 || added < 0) throw new Error('预演行数不符');
    }
    hunks.push(hunk);
  }
  return changes;
}

function expectedPreviewHash(dir, rel, before, hunks, output) {
  if (!hunks || fileHash(dir, 'files/' + rel) !== before) return null;
  if (hunks.empty) return before === null ? hashBuffer(Buffer.alloc(0)) : null;
  if (hunks.blob) {
    patchBytes(output);
    const data = fs.readFileSync(output);
    const algo = hunks.blob.length === 40 ? 'sha1' : 'sha256';
    const id = crypto.createHash(algo).update('blob ' + data.length + '\0').update(data).digest('hex');
    return id === hunks.blob ? hashBuffer(data) : null;
  }
  if (!hunks.length) return null;
  const source = before === null ? Buffer.alloc(0) : fs.readFileSync(path.join(dir, 'files', rel));
  if (before !== null && hashBuffer(source) !== before) return null;
  const hash = crypto.createHash('sha256');
  let offset = 0, line = 0;
  for (const hunk of hunks) {
    const original = Buffer.from(hunk.old.join(''));
    const expected = hunk.start;
    if (expected < 0 || !Number.isSafeInteger(expected)) return null;
    let pos = offset, row = line, best = -1, distance = Infinity;
    const tail = source.length - original.length;
    const atEnd = hunk.end && tail >= offset && (tail === 0 || source[tail - 1] === 10) && source.subarray(tail).equals(original);
    // Git searches outward from the proposed line, preferring the forward match on ties.
    while (pos <= source.length && (atEnd || row <= expected + distance)) {
      const delta = Math.abs(row - expected);
      if ((atEnd ? pos === tail : delta <= distance) && source.subarray(pos, pos + original.length).equals(original)) {
        best = pos;
        distance = delta;
        line = row;
        if (atEnd || !distance) break;
      }
      const lf = source.indexOf(10, pos);
      if (lf < 0) break;
      pos = lf + 1;
      row++;
    }
    if (best < 0) return null;
    hash.update(source.subarray(offset, best));
    offset = best;
    offset += original.length;
    line += hunk.next.length;
    hash.update(hunk.next.join(''));
  }
  return hash.update(source.subarray(offset)).digest('hex');
}

function previewFiles(dir, manifest, files) {
  const { name, attributes } = manifest.preview;
  if (!/^preview-[a-f0-9-]{36}$/.test(name)) throw new Error('预演目录无效');
  const inputs = [...manifest.entries, ...attributes.map(([path, before]) => ({ path, before }))];
  const hashes = new Map();
  let changes;
  const verified = inputs.map(({ path: rel, before, after }) => {
    checkBackupPath(rel);
    const current = fileHash(dir, name + '/' + rel);
    if (current !== null && current !== before && current !== after) {
      if (after !== undefined || !manifest.preview.patch || manifest.ready !== undefined) throw new Error('预演文件已变化，请保留原件');
      changes ??= previewHunks(manifest.preview.patch);
      if (current !== expectedPreviewHash(dir, rel, before, changes.get(rel), path.join(dir, name, rel))) throw new Error('预演文件已变化，请保留原件');
    }
    hashes.set(rel, current);
    return path.join(dir, name, rel);
  });
  if (files && manifest.status === 'pending' && manifest.ready === undefined && manifest.preview.patch) {
    const temps = [...files].filter(file => path.dirname(file) === dir && temporaryManifest.test(path.basename(file)));
    if (temps.length === 1 && fs.lstatSync(temps[0]).isFile()) {
      // Reconstruct exactly what save() would publish. Never trust hashes from the temporary file.
      const checkpoint = structuredClone(manifest);
      delete checkpoint.preview.patch;
      for (const entry of checkpoint.entries) entry.after = hashes.get(entry.path);
      checkpoint.entryDigest = entryDigest(checkpoint);
      const expected = Buffer.from(JSON.stringify(checkpoint, null, 2));
      if (fs.statSync(temps[0]).size === expected.length && fs.readFileSync(temps[0]).equals(expected)) verified.push(temps[0]);
    }
  }
  return verified;
}

function removePreview(dir, manifest) {
  const root = path.join(dir, manifest.preview.name);
  const folders = new Set([root]);
  for (const file of previewFiles(dir, manifest)) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.rmSync(file);
    for (let p = path.dirname(file); p !== root; p = path.dirname(p)) folders.add(p);
  }
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    if (fs.lstatSync(folder, { throwIfNoEntry: false })) fs.rmdirSync(folder);
  }
}

function createBackup(bridgeRoot, cfg, paths, writes, extraBytes, { recoveryTargets, previous, patch }) {
  const createdAt = new Date().toISOString();
  const backupId = createdAt.replace(/[:.]/g, "-") + "_" + crypto.randomBytes(6).toString("hex");
  const dir = path.join(getBackupRoot(bridgeRoot, cfg.id), backupId);
  const entries = paths.map(rel => ({ path: rel, before: fileHash(cfg.root, rel) }));
  const carried = previous?.entries.filter(e => !paths.includes(e.path)) ?? [];
  entries.push(...carried);
  const manifest = { backupId, createdAt, project: cfg.id, identity: identity(cfg.root),
    kind: recoveryTargets ? "recovery" : "patch", status: "pending", entries };
  if (!recoveryTargets) manifest.preview = { ...previewInputs(cfg.root, paths), patch };
  const sources = entries.map((entry, i) => {
    if (entry.before === null) return null;
    const root = i < paths.length ? cfg.root : path.join(getBackupRoot(bridgeRoot, cfg.id), previous.backupId, "files");
    return resolveSafePath(root, entry.path);
  });
  const measure = recoveryTargets ? fileBytes : patchBytes;
  const originals = sources.reduce((sum, file) => sum + (file ? measure(file) : 0), 0);
  // Reserve a full digest for each patch result until the preview supplies the actual hashes.
  const digest = "0".repeat(64);
  const estimate = { ...manifest, status: "completed", entryDigest: digest,
    entries: entries.map((e, i) => ({ ...e, after: !recoveryTargets ? digest : i < paths.length ? recoveryTargets[i] : e.after })) };
  if (!recoveryTargets) estimate.ready = true;
  const metadata = Buffer.byteLength(JSON.stringify(estimate, null, 2));
  // On the same volume rollback keeps the displaced inode alongside its recovery copy.
  const retainedBytes = recoveryTargets && fs.statSync(cfg.root).dev === fs.statSync(bridgeRoot).dev
    ? sources.slice(0, paths.length).reduce((sum, file) => sum + (file ? fileBytes(file) : 0), 0) : 0;
  assertBackupCapacity(bridgeRoot, originals + metadata + retainedBytes + (recoveryTargets ? extraBytes : 0));
  checkSpace(dir, originals + 2 * metadata + extraBytes, cfg.root, writes);
  // Publish the directory only once the first manifest is durable.
  const staging = path.join(path.dirname(dir), '.preparing-' + backupId);
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(staging);
    if (recoveryTargets) manifest.preparing = true;
    save(staging, manifest);
    fs.renameSync(staging, dir);
  } catch (error) {
    throw storageError(error);
  }
  try {
    for (const [i, entry] of entries.entries()) {
      if (entry.before !== null) {
        const dest = path.join(dir, "files", entry.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(sources[i], dest, fs.constants.COPYFILE_EXCL);
        const mode = fs.statSync(dest).mode & 0o777;
        const readOnly = !(mode & 0o200);
        if (readOnly) fs.chmodSync(dest, mode | 0o200);
        try {
          const fd = fs.openSync(dest, "r+");
          try {
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        } finally {
          if (readOnly) fs.chmodSync(dest, mode);
        }
        if (fileHash(dir, "files/" + entry.path) !== entry.before) throw new Error("备份期间文件已变化");
      }
      if (recoveryTargets && i < paths.length) entry.after = recoveryTargets[i];
    }
    if (recoveryTargets) {
      // The copy is complete, but stays provisional until its source records the association.
      manifest.status = "completed";
      save(dir, manifest);
    }
    return { dir, manifest };
  } catch (error) {
    throw markFailed(dir, manifest, error);
  }
}

function interruptedPatch(m) {
  return m.kind === "patch" && m.ready === true && (m.status === "failed" || m.status === "pending");
}

function validHash(value) {
  return value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}

function load(dir, project, backupId, listing = false, filename = 'manifest.json') {
  const file = path.join(dir, filename);
  if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error("备份目录或清单类型异常");
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  const sameDirectory = listing && typeof m.project === "string" && m.project !== project &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(m.project) && m.project.toLowerCase() === project.toLowerCase() &&
    identity(path.dirname(dir)) === identity(path.join(path.dirname(dir), "..", m.project));
  if ((!sameDirectory && m.project !== project) || m.backupId !== backupId || typeof m.createdAt !== "string" ||
      !Array.isArray(m.entries) || !m.entries.length) throw new Error("备份清单损坏");
  const seen = new Set();
  for (const e of m.entries) {
    const rel = e.path;
    checkBackupPath(rel);
    if (seen.has(rel)) throw new Error("备份路径重复");
    seen.add(rel);
    if (m.status !== undefined && (!validHash(e.before) || (m.status === "completed" && !validHash(e.after)))) {
      throw new Error("备份文件状态损坏");
    }
  }
  if (m.status === undefined) return { ...m, progress: undefined, status: "legacy", kind: "patch" };
  if (m.entryDigest !== entryDigest(m)) throw new Error("备份文件清单不完整");
  if (m.recoveryId !== undefined && (typeof m.recoveryId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(m.recoveryId))) {
    throw new Error("恢复点编号无效");
  }
  if (m.retained !== undefined && (!Array.isArray(m.retained) ||
      !m.retained.every(r => typeof r?.path === "string" && typeof r.location === "string"))) throw new Error("保留记录损坏");
  if (m.progress !== undefined) {
    const { processed, remaining, recoveryId } = m.progress;
    if (!Array.isArray(processed) || !Array.isArray(remaining) || typeof recoveryId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(recoveryId) ||
        ![...processed, ...remaining].every(rel => m.entries.some(e => e.path === rel))) {
      throw new Error("还原进度损坏");
    }
  }
  if (!["completed", "pending", "failed"].includes(m.status) || !["patch", "recovery"].includes(m.kind) ||
      !m.identity || !validHash(m.identity)) throw new Error("备份状态无效");
  return m;
}

function inventory(root, filter) {
  const records = [];
  let looseBytes = 0;
  for (const entry of backupDirectories(root, filter)) {
    if (entry.looseBytes !== undefined) {
      looseBytes += entry.looseBytes;
      continue;
    }
    const { dir, project, backupId } = entry;
    try {
      if (entry.deleting || entry.preparing) {
        const view = { project, backupId, createdAt: "", status: "failed", kind: "patch", files: [] };
        let manifest, staged;
        if (entry.preparing) {
          const names = fs.readdirSync(dir);
          try {
            for (const name of names) {
              if (name !== 'manifest.json' && !temporaryManifest.test(name)) throw new Error('未知暂存文件');
              const m = load(dir, project, backupId, true, name);
              if (m.status !== 'pending' || m.ready !== undefined || m.progress || m.moving || m.retained || m.recoveryId ||
                  (manifest && manifest.entryDigest !== m.entryDigest)) throw new Error('暂存清单状态异常');
              manifest = m;
            }
            staged = names.map(name => path.join(dir, name));
          } catch {
            view.status = 'corrupt';
          }
        }
        records.push({ dir, deleting: true, preparing: entry.preparing, staged, retry: entry.retry, manifest, view });
        continue;
      }
      const m = load(dir, project, backupId, true);
      if (filter && filter !== m.project) continue;
      const temps = verifiedTemps(dir, m);
      records.push({ dir, manifest: m, temps, view: { project: m.project, backupId, createdAt: m.createdAt,
        status: m.preparing && m.status === "completed" ? "pending" : m.status, kind: m.kind, recoverable: interruptedPatch(m), files: m.entries.map(e => e.path),
        retained: m.retained, processed: m.progress?.processed, remaining: m.progress?.remaining,
        recoveryId: m.progress?.recoveryId ?? m.recoveryId } });
    } catch {
      records.push({ dir, view: { project, backupId, createdAt: "", status: "corrupt", kind: "patch", files: [] } });
    }
  }
  records.sort((a, b) => Number(!!b.view.remaining) - Number(!!a.view.remaining) ||
    b.view.createdAt.localeCompare(a.view.createdAt) || b.view.backupId.localeCompare(a.view.backupId));
  return { records, looseBytes };
}

export function listBackups(root, projectId = null) {
  return inventory(root, projectId).records.slice(0, 50).map(r => r.view);
}

function intact(dir, m) {
  try { return m.entries.every(e => e.before === null || fileHash(dir, "files/" + e.path) === e.before); }
  catch { return false; }
}

export function backupPage(root, page = 1, reserve = false) {
  const { records, looseBytes } = inventory(root);
  const { summary } = retentionPlan(records, intact, reserve, previewFiles, looseBytes);
  const { pageSize } = summary;
  page = Math.max(1, Math.min(Math.trunc(Number(page)) || 1, Math.ceil(summary.total / pageSize)));
  return { ...summary, page, backups: records.slice((page - 1) * pageSize, page * pageSize).map(r => r.view) };
}

export function cleanupBackups(root, revision, reserve = false) {
  return withBackupLock(root, () => {
    const { records, looseBytes } = inventory(root);
    return removeSelected(retentionPlan(records, intact, reserve, previewFiles, looseBytes), revision);
  });
}

function requireWritable(projectCfg) {
  if (projectCfg.mode !== "direct") {
    throw new Error(`Project "${projectCfg.id}" is configured as readonly. Writes are blocked.`);
  }
}

export function getRecoveryPoint(bridgeRoot, cfg, backupId) {
  requireWritable(cfg);
  if (typeof backupId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(backupId)) {
    throw new Error("恢复点不存在或无权访问");
  }
  const m = load(path.join(getBackupRoot(bridgeRoot, cfg.id), backupId), cfg.id, backupId);
  if (m.kind !== "recovery" || m.preparing || m.status !== "completed" || m.identity !== identity(cfg.root) ||
      m.entries.some(e => isDeniedPath(e.path, cfg.deny))) throw new Error("恢复点不可用");
  return { project: cfg.id, backupId, kind: m.kind, status: m.status, createdAt: m.createdAt,
    files: m.entries.map(e => e.path), retained: m.retained };
}

export function rollbackBackup(bridgeRoot, cfg, backupId, confirmation) {
  return withBackupLock(bridgeRoot, () => rollbackBackupLocked(bridgeRoot, cfg, backupId, confirmation));
}

function rollbackBackupLocked(bridgeRoot, cfg, backupId, confirmation) {
  if (typeof backupId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(backupId)) throw new Error("Invalid backupId");
  requireWritable(cfg);
  const dir = path.join(getBackupRoot(bridgeRoot, cfg.id), backupId);
  const m = load(dir, cfg.id, backupId);
  if (m.preparing || (m.status !== "completed" && !interruptedPatch(m))) throw new Error("仅可还原已完成且归属明确的备份");
  if (identity(cfg.root) !== m.identity) throw new Error("项目目录已变更，无法还原");
  const plan = m.entries.map(({ path: rel, before, after }) => {
    if (isDeniedPath(rel, cfg.deny)) throw new Error("受保护的路径: " + rel);
    if (before !== null && fileHash(dir, "files/" + rel) !== before) throw new Error("底稿缺失或损坏: " + rel);
    return { path: rel, expected: m.progress?.processed.includes(rel) ? before : after ?? null, current: fileHash(cfg.root, rel), target: before };
  });
  const changes = plan.filter(e => e.current !== e.target);
  const conflicts = interruptedPatch(m) ? changes : plan.filter(e => e.current !== e.expected);
  const revision = hashBuffer(JSON.stringify([cfg.id, m.identity, backupId, plan]));
  if ((conflicts.length || confirmation !== undefined) && confirmation !== revision) {
    return { ok: false, conflicts, confirmation: revision, error: "文件状态已变化，请重新确认" };
  }
  const restored = [], removed = [];
  if (!changes.length && !m.progress) return { ok: true, backupId, restored, removed };
  const paths = changes.map(e => e.path);
  let previous;
  if (m.progress) {
    const id = m.progress.recoveryId;
    const priorDir = path.join(getBackupRoot(bridgeRoot, cfg.id), id);
    previous = load(priorDir, cfg.id, id);
    if (previous.kind !== "recovery" || previous.status !== "completed" || previous.identity !== m.identity ||
        [...m.progress.processed, ...m.progress.remaining].some(rel => !previous.entries.some(e => e.path === rel)) ||
        previous.entries.some(e => !plan.some(p => p.path === e.path && p.target === e.after) ||
          (e.before !== null && fileHash(priorDir, "files/" + e.path) !== e.before))) {
      throw new Error("上次恢复点不完整，已停止还原");
    }
  }
  const writes = changes.map(e => [e.path, e.target === null ? 0 : fileBytes(path.join(dir, "files", e.path))]);
  const progressBytes = 2 * Buffer.byteLength(JSON.stringify(m, null, 2));
  checkSpace(dir, progressBytes, cfg.root, writes);
  const moving = m.moving;
  let wasMoved = false;
  if (previous && moving?.recoveryId === previous.backupId && /^[a-f0-9-]{36}$/.test(moving.slot) &&
      previous.entries.some(e => e.path === moving.path)) {
    const store = moving.local ? path.join(cfg.root, ".bridge-backup", previous.backupId) :
      path.join(getBackupRoot(bridgeRoot, cfg.id), previous.backupId);
    const retained = path.join(store, "retained", moving.slot, moving.path);
    wasMoved = fs.lstatSync(retained, { throwIfNoEntry: false })?.isFile();
    if (wasMoved) {
      const location = (moving.local ? "项目目录/" : "桥接目录/") + path.relative(moving.local ? cfg.root : bridgeRoot, retained);
      for (const record of [m, previous]) {
        if (record.retained?.some(r => r.location === location)) continue;
        record.retained = [...(record.retained || []), { path: moving.path, location }];
        save(path.join(getBackupRoot(bridgeRoot, cfg.id), record.backupId), record);
      }
    }
  }
  const snapshot = changes.filter(e => !(previous && e.current === null && m.moving?.path === e.path &&
    wasMoved));
  const matches = point => snapshot.every(e => point.entries.some(p => p.path === e.path && p.before === e.current));
  const recovery = previous && matches(previous) ? previous :
    createBackup(bridgeRoot, cfg, snapshot.map(e => e.path), writes, progressBytes, { recoveryTargets: snapshot.map(e => e.target), previous }).manifest;
  const recoveryId = recovery.backupId;
  const processed = recovery.entries.filter(e => !paths.includes(e.path)).map(e => e.path);
  const progress = () => ({ processed, retained: m.retained, remaining: paths.filter(p => !processed.includes(p)), recoveryId });
  try {
    if (recovery.identity !== m.identity || !matches(recovery)) {
      throw new Error("保存恢复点期间项目已变化");
    }
    const recoveryDir = path.join(getBackupRoot(bridgeRoot, cfg.id), recoveryId);
    checkSpace(dir, progressBytes, cfg.root, writes);
    const local = fs.statSync(cfg.root).dev !== fs.statSync(recoveryDir).dev;
    const store = local ? resolveSafePath(cfg.root, ".bridge-backup/" + recoveryId) : recoveryDir;
    const retainedRoot = path.join(store, "retained");
    fs.mkdirSync(retainedRoot, { recursive: true });
    const checked = new Set();
    for (const e of changes) {
      let folder = path.dirname(resolveSafePath(cfg.root, e.path));
      while (!fs.existsSync(folder)) folder = path.dirname(folder);
      if (checked.has(folder)) continue;
      const probe = path.join(folder, ".astra-" + crypto.randomUUID());
      fs.writeFileSync(probe, "", { flag: "wx" });
      try {
        fs.linkSync(probe, probe + ".link");
        fs.unlinkSync(probe + ".link");
      } catch {
        throw new Error("无法在目标目录创建硬链接，已停止还原: " + e.path);
      } finally {
        fs.unlinkSync(probe);
      }
      const source = path.join(folder, ".astra-" + crypto.randomUUID());
      const target = path.join(retainedRoot, path.basename(source));
      fs.writeFileSync(source, "", { flag: "wx" });
      try {
        fs.renameSync(source, target);
      } catch (error) {
        fs.unlinkSync(source);
        if (error.code === "EXDEV") throw new Error("目标与保留目录跨卷，整批还原已停止: " + e.path);
        throw error;
      }
      fs.unlinkSync(target);
      checked.add(folder);
    }
    m.progress = progress();
    save(dir, m);
    if (recovery.preparing) {
      delete recovery.preparing;
      save(recoveryDir, recovery);
    }
    for (const e of changes) {
      const dest = resolveSafePath(cfg.root, e.path);
      if (identity(cfg.root) !== m.identity || fileHash(cfg.root, e.path) !== e.current) throw new Error("文件已变化: " + e.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const temp = path.join(path.dirname(dest), ".astra-" + crypto.randomUUID());
      let displaced, record;
      if (e.current !== null) {
        const slot = crypto.randomUUID();
        const retained = path.join(retainedRoot, slot, e.path);
        fs.mkdirSync(path.dirname(retained), { recursive: true });
        displaced = retained;
        const location = (local ? "项目目录/" : "桥接目录/") + path.relative(local ? cfg.root : bridgeRoot, retained);
        record = { path: e.path, location };
        m.moving = { path: e.path, slot, local, recoveryId };
        save(dir, m);
      }
      let moved = false;
      try {
        if (e.target !== null) {
          fs.copyFileSync(path.join(dir, "files", e.path), temp, fs.constants.COPYFILE_EXCL);
          if (hashFileContents(temp) !== e.target) throw new Error("底稿已变化: " + e.path);
        }
        if (e.current !== null) {
          fs.renameSync(dest, displaced);
          moved = true;
          recovery.retained = [...(recovery.retained || []), record];
          m.retained = [...(m.retained || []), record];
          save(recoveryDir, recovery);
          save(dir, m);
          if (!fs.lstatSync(displaced).isFile() || hashFileContents(displaced) !== e.current) {
            throw new Error("还原期间文件已变化: " + e.path);
          }
        }
        // Publishing via link fails if another writer has already recreated the destination.
        if (e.target !== null) fs.linkSync(temp, dest);
      } catch (error) {
        if (moved) {
          try {
            try {
              fs.linkSync(displaced, dest);
            } catch (linkError) {
              if (linkError.code === "EEXIST") throw linkError;
              fs.copyFileSync(displaced, dest, fs.constants.COPYFILE_EXCL);
            }
            // Retain the displaced inode for editors that still have it open.
          } catch {
            throw new Error("请检查并保留原文件: " + path.relative(cfg.root, displaced));
          }
        }
        throw error;
      } finally {
        fs.rmSync(temp, { force: true });
      }
      (e.target === null ? removed : restored).push(e.path);
      if (m.moving?.path === e.path) delete m.moving;
      processed.push(e.path);
      m.progress = progress();
      save(dir, m);
      if (moved && hashFileContents(displaced) !== e.current) {
        throw new Error("检测到并发保存，最新编辑保留在: " + m.retained.at(-1).location);
      }
    }
    m.recoveryId = recoveryId;
    delete m.moving;
    delete m.progress;
    save(dir, m);
    return { ok: true, backupId, restored, removed, recoveryId };
  } catch (error) {
    return { ok: false, error: storageError(error).message, ...progress() };
  }
}

export function applyPatch(bridgeRoot, projectCfg, opts = {}) {
  if (opts.dryRun) return applyPatchLocked(bridgeRoot, projectCfg, opts);
  return withBackupLock(bridgeRoot, () => applyPatchLocked(bridgeRoot, projectCfg, opts));
}

function applyPatchLocked(bridgeRoot, projectCfg, opts = {}) {
  const { patch, patchSha256 = null, expectedHashes = null, dryRun = false } = opts;
  requireWritable(projectCfg);
  if (typeof patch !== "string" || patch.trim() === "") {
    throw new Error("Missing required parameter: patch (unified diff string).");
  }

  const actualPatchSha256 = hashBuffer(Buffer.from(patch, "utf8"), "sha256");
  if (patchSha256) {
    const expected = String(patchSha256).trim().toLowerCase();
    const actual = expected.length === 32 ? hashBuffer(Buffer.from(patch, "utf8"), "md5") : actualPatchSha256;
    if (!timingSafeHexEqual(actual, expected)) {
      return {
        ok: false,
        dryRun,
        error: `Patch integrity check failed: expected ${expected}, got ${actual}.`
      };
    }
  }

  if (/^(?:new file mode|new mode) 120000\r?$/m.test(patch)) {
    throw new Error("无法为符号链接创建可还原的补丁备份");
  }
  if (/^(?:rename from|rename to|copy from|copy to|old mode) /m.test(patch)) {
    throw new Error("请将重命名、复制或权限变更拆成普通文件内容补丁");
  }
  const repo = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: projectCfg.root, encoding: "utf8" });
  const gitContext = root => repo.status === 0 ? ["--git-dir", repo.stdout.trim(), "--work-tree", root] : [];
  const touchedPaths = [];
  // Git also reports metadata-only additions and deletions with no unified headers.
  const stats = spawnSync("git", [...gitContext(projectCfg.root), "apply", "--numstat", "-z", "-"], {
    cwd: projectCfg.root, input: patch
  });
  if (stats.status !== 0) return { ok: false, dryRun, files: touchedPaths, error: stats.stderr?.toString() || "git apply --numstat failed" };
  let binaryCount = 0;
  const seen = new Set();
  for (const record of new TextDecoder("utf-8", { fatal: true }).decode(stats.stdout).split("\0")) {
    if (!record) continue;
    if (record.startsWith('-\t-\t')) binaryCount++;
    const rel = record.replace(/^[^\t]+\t[^\t]+\t/, "");
    checkBackupPath(rel);
    if (!seen.has(rel)) {
      touchedPaths.push(rel);
      seen.add(rel);
    }
  }
  if (touchedPaths.length === 0) {
    throw new Error("Could not parse any target file paths from unified diff patch.");
  }

  for (const rel of touchedPaths) {
    resolveSafePath(projectCfg.root, rel);
    if (isDeniedPath(rel, projectCfg.deny)) {
      throw new Error(`Patch targets a denied/protected path: ${rel}`);
    }
  }

  const writes = touchedPaths.map(rel => [rel, patchBytes(resolveSafePath(projectCfg.root, rel))]);
  const expectedMap = normalizeExpectedHashes(expectedHashes);
  if (expectedMap) {
    for (const [rawRel, expHash] of Object.entries(expectedMap)) {
      const rel = normalizeRelPath(rawRel);
      const abs = resolveSafePath(projectCfg.root, rel);
      const exists = fs.existsSync(abs);
      if (expHash === null) {
        if (exists) {
          return {
            ok: false,
            dryRun,
            files: touchedPaths,
            error: `Optimistic lock failed: expected "${rel}" not to exist, but it already exists on disk.`
          };
        }
        continue;
      }
      if (!exists) {
        return {
          ok: false,
          dryRun,
          files: touchedPaths,
          error: `Optimistic lock failed: "${rel}" was deleted or moved on disk.`
        };
      }
      patchBytes(abs);
      const buf = fs.readFileSync(abs);
      const expStr = String(expHash).trim().toLowerCase();
      const actual = expStr.length === 32 ? hashBuffer(buf, "md5") : hashBuffer(buf, "sha256");
      if (!timingSafeHexEqual(actual, expStr)) {
        return {
          ok: false,
          dryRun,
          files: touchedPaths,
          error: `Optimistic lock failed for "${rel}": file changed locally since last snapshot.`
        };
      }
    }
  }

  const check = spawnSync("git", [...gitContext(projectCfg.root), "-c", "core.autocrlf=false", "apply", "--check", "--whitespace=nowarn", "-"], {
    cwd: projectCfg.root,
    input: patch,
    encoding: "utf8"
  });
  if (check.status !== 0) {
    return {
      ok: false,
      dryRun,
      files: touchedPaths,
      error: (check.stderr || check.stdout || "git apply --check failed").trim()
    };
  }

  if (dryRun) {
    return { ok: true, dryRun: true, patchSha256: actualPatchSha256, files: touchedPaths };
  }

  const binaryBytes = binaryOutputBytes(patch, binaryCount);
  const previewBytes = writes.reduce((sum, [, size]) => sum + size, Buffer.byteLength(patch) + binaryBytes);
  const { dir, manifest } = createBackup(bridgeRoot, projectCfg, touchedPaths, writes, previewBytes, { patch });
  const { backupId } = manifest;

  // Derive the expected bytes from the saved originals, independent of concurrent editor writes.
  const preview = path.join(dir, manifest.preview.name);
  let outputSizes;
  try {
    fs.mkdirSync(preview);
    for (const entry of manifest.entries) {
      if (entry.before === null) continue;
      const dest = path.join(preview, entry.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(dir, 'files', entry.path), dest, fs.constants.COPYFILE_EXCL);
    }
    for (const [rel, hash] of manifest.preview.attributes) {
      const source = resolveSafePath(projectCfg.root, rel);
      const dest = path.join(preview, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      checkSpace(dir, patchBytes(source), projectCfg.root, []);
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
      if (fileHash(preview, rel) !== hash) throw new Error('预演期间 Git 属性已变化');
    }
    if (binaryBytes) checkSpace(dir, binaryBytes + Buffer.byteLength(patch), projectCfg.root, []);
    const context = gitContext(preview);
    const simulated = spawnSync("git", [...context, "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"], {
      cwd: preview, input: patch, encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dir }
    });
    if (simulated.status !== 0) throw new Error(simulated.stderr || "无法预演补丁");
    for (const entry of manifest.entries) {
      entry.after = fileHash(preview, entry.path);
      if (fileHash(projectCfg.root, entry.path) !== entry.before) throw new Error("预演期间文件已变化: " + entry.path);
    }
    outputSizes = touchedPaths.map(rel => [rel, patchBytes(path.join(preview, rel))]);
    // Once output hashes are available the patch is no longer needed for recovery.
    delete manifest.preview.patch;
    try {
      save(dir, manifest);
    } finally {
      removePreview(dir, manifest);
    }
    delete manifest.preview;
  } catch (error) {
    return { ok: false, backupId, files: touchedPaths, error: markFailed(dir, manifest, error).message };
  }
  try {
    checkSpace(dir, Buffer.byteLength(JSON.stringify(manifest, null, 2)), projectCfg.root, outputSizes);
    manifest.ready = true;
    save(dir, manifest);
  } catch (error) {
    delete manifest.ready;
    return { ok: false, backupId, files: touchedPaths, error: markFailed(dir, manifest, error).message };
  }
  const applied = spawnSync("git", [...gitContext(projectCfg.root), "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"], {
    cwd: projectCfg.root,
    input: patch,
    encoding: "utf8"
  });
  if (applied.status !== 0) {
    const error = new Error((applied.stderr || applied.stdout || "git apply failed").trim());
    return { ok: false, backupId, files: touchedPaths, error: markFailed(dir, manifest, error).message };
  }

  const postHashes = Object.create(null);
  try {
    for (const entry of manifest.entries) {
      if (fileHash(projectCfg.root, entry.path) !== entry.after) throw new Error("补丁写入后文件已变化: " + entry.path);
      postHashes[entry.path] = entry.after;
    }
    manifest.status = "completed";
    save(dir, manifest);
  } catch (error) {
    return { ok: false, backupId, files: touchedPaths, error: markFailed(dir, manifest, error).message };
  }

  return {
    ok: true,
    dryRun: false,
    project: projectCfg.id,
    backupId,
    patchSha256: actualPatchSha256,
    files: touchedPaths,
    postHashes
  };
}
