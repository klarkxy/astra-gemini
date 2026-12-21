import fs from 'node:fs';
import path from 'node:path';
import { hash } from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };
import runtime from '../packaging/windows/runtime.json' with { type: 'json' };
import { writeZip } from './zip.mjs';

const root = path.resolve(import.meta.dirname, '..');
const sha = data => hash('sha256', data);
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const program = [
  'LICENSE', 'NOTICE', 'packaging/windows/console-licenses.txt', 'src/ui.html',
  'third_party/local-mcp/LICENSE', 'third_party/local-mcp/NOTICE',
  'third_party/local-mcp/docs/THIRD_PARTY_NOTICES.md', 'third_party/Gemini-Bridge/LICENSE',
  ...['bundled-sdks', 'classic-rpc', 'data-root', 'gemini-status', 'identity', 'oauth', 'patch',
    'registry', 'remote', 'rendezvous', 'sandbox-runner', 'sdk-loader', 'secure-channel',
    'secure-file', 'server', 'settings', 'snapshot', 'stock-sdk-history', 'tree', 'tunnel', 'upnp', 'worker-runner', 'ws']
    .map(name => 'src/' + name + '.mjs'),
  ...['cargo', 'fs_read', 'git', 'go', 'http', 'npm', 'pnpm', 'python', 'worktree']
    .map(name => 'sdks/global/' + name + '.mjs')
];

function checked(name, bytes, expected) {
  if (sha(bytes) !== expected) throw new Error('SHA256 mismatch: ' + name);
  return bytes;
}

export function programFiles(source = root) {
  const files = new Map();
  const read = name => {
    const file = path.join(source, name);
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== path.join(fs.realpathSync(source), name)) {
      throw new Error('Expected regular file: ' + name);
    }
    return fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  };
  for (const name of program) files.set(name, Buffer.from(read(name)));
  for (const [name, digest] of Object.entries(runtime.launcher.sha256)) {
    files.set(name, checked(name, Buffer.from(read(name).replaceAll('\n', '\r\n')), digest));
  }
  const { name, version, type, license } = pkg;
  files.set('package.json', json({ name, version, type, license }));
  files.set('runtime.json', json(runtime));
  return files;
}

async function asset(cache, name, url, expected) {
  const file = path.join(cache, name);
  if (fs.existsSync(file)) return checked(name, fs.readFileSync(file), expected);
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
  const bytes = checked(name, Buffer.from(await response.arrayBuffer()), expected);
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return bytes;
}

export async function build(output, cache) {
  const files = programFiles();
  for (const name of ['node', 'cloudflared']) {
    const dep = runtime[name];
    files.set('runtime/' + name + '.exe', await asset(cache, name + '.exe', dep.url, dep.sha256));
    files.set('runtime/' + name + '.LICENSE', await asset(cache, name + '.LICENSE', dep.license, dep.licenseSha256));
  }
  const { name, version } = pkg;
  const base = [name, version, runtime.target, 'portable'].join('-');
  const manifest = json({ name, version, target: runtime.target, files: [...files.keys()].sort().map(path => ({
    path, size: files.get(path).length, sha256: sha(files.get(path))
  })) });
  files.set('manifest.json', manifest);
  fs.mkdirSync(output, { recursive: true });
  const dir = path.join(output, base);
  const zip = dir + '.zip';
  const stage = fs.mkdtempSync(path.join(output, '.portable-'));
  const published = [];
  try {
    const stagedDir = path.join(stage, base);
    for (const [name, bytes] of files) {
      const file = path.join(stagedDir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes, { flag: 'wx' });
      if (!fs.readFileSync(file).equals(bytes)) throw new Error('Staged file mismatch: ' + name);
    }
    const stagedZip = stagedDir + '.zip';
    writeZip(stagedZip, files);
    const digest = sha(fs.readFileSync(stagedZip));
    fs.writeFileSync(stagedDir + '.manifest.json', manifest);
    fs.writeFileSync(stagedZip + '.sha256', digest + '  ' + base + '.zip\n');

    // Hard links publish complete files and fail if any destination already exists.
    for (const target of [dir + '.manifest.json', zip + '.sha256', zip]) {
      fs.linkSync(path.join(stage, path.basename(target)), target);
      published.push(target);
    }
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
      throw Object.assign(new Error('Output already exists: ' + dir), { code: 'EEXIST' });
    }
    fs.renameSync(stagedDir, dir);
    return zip;
  } catch (error) {
    for (const target of published.reverse()) fs.rmSync(target, { force: true });
    throw error;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(await build(path.resolve(process.argv[2] || 'dist'), path.join(root, '.portable-cache')));
