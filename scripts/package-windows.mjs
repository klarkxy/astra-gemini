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
  fs.mkdirSync(dir); // Never reuse a directory that may already hold user data.
  for (const [name, bytes] of files) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx' });
  }
  const zip = dir + '.zip';
  writeZip(zip, files);
  fs.writeFileSync(dir + '.manifest.json', manifest);
  fs.writeFileSync(zip + '.sha256', sha(fs.readFileSync(zip)) + '  ' + base + '.zip\n');
  return zip;
}

if (import.meta.main) console.log(await build(path.resolve(process.argv[2] || 'dist'), path.join(root, '.portable-cache')));
