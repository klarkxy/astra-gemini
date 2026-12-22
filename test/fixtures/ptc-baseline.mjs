// Reusable PTC-01 baseline harness (#41).
//
// Builds a temporary Git project plus a temporary bridge root so any later PTC
// task (#42-#48) can measure Astra's five tools against the same input:
//   - four marked text files (README.md, docs/guide.md, src/alpha.js, src/beta.js)
//   - one file excluded by the project deny list (sample.py)
//   - a counting, controllable-failure SDK (sdks/global/ptc_fixture.mjs)
// Nothing outside the temp directory is touched, and no network tunnel or real
// Gemini account is involved.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "../../src/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../..");

export const CALL_LOG = ".ptc-fixture-calls.log";
export const MARK = "PTC-MARK";
export const MARKED_FILES = ["README.md", "docs/guide.md", "src/alpha.js", "src/beta.js"];
export const EXCLUDED_FILE = "sample.py";
export const FIXTURE_SDK_FILES = ["fs_read", "ptc_fixture"];

// The five-tool contract fixed by #7 and re-stated by #41. Names, annotations and
// parameter surface are the compatibility surface old clients depend on.
export const PTC_TOOL_CONTRACT = [
  {
    name: "list_projects",
    annotations: { title: "List Projects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    required: [],
    properties: []
  },
  {
    name: "pull_snapshot",
    annotations: { title: "Pull Code Snapshot", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    required: ["project"],
    properties: ["project", "paths", "knownHashes", "includeContent", "maxFiles", "maxTotalBytes"]
  },
  {
    name: "apply_patch",
    annotations: { title: "Apply Unified Diff Patch", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    required: ["project", "patch"],
    properties: ["project", "patch", "patchSha256", "expectedHashes", "dryRun"]
  },
  {
    name: "list_sdks",
    annotations: { title: "List Verification SDKs", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    required: ["project"],
    properties: ["project"]
  },
  {
    name: "exec_verify",
    annotations: { title: "Execute Verification Script", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    required: ["project", "script"],
    properties: ["project", "script", "timeoutMs", "maxOutputBytes"]
  }
];

export function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.status}`);
}

export function writePtcProject(root) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  git(root, ["init"]);
  git(root, ["config", "user.email", "ptc-baseline@example.com"]);
  git(root, ["config", "user.name", "PTC Baseline"]);
  const files = {
    "README.md": "# PTC baseline fixture\n\n" + MARK + "-README\n",
    "docs/guide.md": "# Guide\n\n" + MARK + "-GUIDE\n",
    "src/alpha.js": "export const marker = \"" + MARK + "-ALPHA\";\n",
    "src/beta.js": "export const marker = \"" + MARK + "-BETA\";\n",
    "src/silent.js": "export const marker = \"no-mark-here\";\n",
    "package.json": JSON.stringify({ name: "ptc-fixture", scripts: { test: "node -e \"console.log('PTC_TESTS_OK')\"" } }, null, 2) + "\n",
    ".gitignore": "ignored.log\n",
    "ignored.log": "excluded by gitignore\n",
    [EXCLUDED_FILE]: "def add(a, b):\n    return a + b\n",
    ".env": "PTC_SECRET=fixture\n"
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, rel), content, "utf8");
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "PTC-01 baseline fixture"]);
}

/**
 * Start one isolated fixture: temp Git project + temp bridge root + bridge server.
 * Pass the node:test context as `t` so cleanup runs automatically; pass null and
 * call `close()` yourself (the baseline report script does that).
 */
export async function createPtcFixture(t, { mode = "direct", sdks = FIXTURE_SDK_FILES, deny = [EXCLUDED_FILE], project = "demo" } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "astra-ptc-"));
  const root = path.join(tmp, "repo");
  writePtcProject(root);

  const bridgeRoot = path.join(tmp, "bridge");
  fs.cpSync(path.join(REPO_ROOT, "sdks"), path.join(bridgeRoot, "sdks"), { recursive: true });
  fs.copyFileSync(path.join(HERE, "ptc-fixture-sdk.mjs"), path.join(bridgeRoot, "sdks", "global", "ptc_fixture.mjs"));
  // Copying sdks/ breaks their "../../src/*.mjs" imports; the real bridge root links src/.
  fs.symlinkSync(path.join(REPO_ROOT, "src"), path.join(bridgeRoot, "src"), "junction");

  const projectsConfigPath = path.join(bridgeRoot, "projects.json");
  fs.writeFileSync(projectsConfigPath, JSON.stringify({ [project]: { root, mode, sdks, deny } }, null, 2) + "\n", "utf8");

  const server = createBridgeServer({ bridgeRoot, projectsConfigPath, authMode: "none" });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = "http://127.0.0.1:" + server.address().port;

  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  };
  if (t?.after) t.after(close);

  async function rpc(method, params = {}) {
    const res = await fetch(url + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const text = await res.text();
    return { status: res.status, text, bytes: Buffer.byteLength(text), body: JSON.parse(text) };
  }

  const fixture = {
    tmp,
    root,
    bridgeRoot,
    url,
    project,
    mode,
    sdks,
    close,
    rpc,
    tools: async () => (await rpc("tools/list")).body.result.tools,
    toolsWithBytes: async () => {
      const res = await rpc("tools/list");
      return { tools: res.body.result.tools, resultBytes: jsonBytes(res.body.result), responseBytes: res.bytes };
    },
    call: async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).body.result,
    callWithBytes: async (name, args = {}) => {
      const res = await rpc("tools/call", { name, arguments: args });
      return { result: res.body.result, resultBytes: jsonBytes(res.body.result), responseBytes: res.bytes };
    },
    verify: (script, opts = {}) => fixture.call("exec_verify", { project, script, ...opts }),
    calls: () => {
      const logPath = path.join(bridgeRoot, CALL_LOG);
      return fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [];
    },
    resetCalls: () => fs.rmSync(path.join(bridgeRoot, CALL_LOG), { force: true }),
    read: (rel) => fs.readFileSync(path.join(root, rel), "utf8")
  };
  return fixture;
}
