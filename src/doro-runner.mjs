import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_DENY_PATTERNS } from "./registry.mjs";
import { restrictToOwner, writeSecretFile } from "./secure-file.mjs";

export const MAX_RUN_CODE_TIMEOUT_MS = 600_000;
const MIN_RUN_CODE_TIMEOUT_MS = 1_000;
const PROBE_TTL_MS = 30_000;
const PROBE_CMD_TIMEOUT_MS = 5_000;
const probeCache = new Map();
const inFlightProbes = new Map();

const SENSITIVE_ENV_KEYS = new Set([
  "ASTRA_TOKEN",
  "KIMI_BRIDGE_TOKEN",
  "ASTRA_ADMIN_KEY",
  "ASTRA_JOIN_TOKEN",
  "ASTRA_MCP_PATH_TOKEN",
  "ASTRA_UPSTREAM_TOKEN",
  "ASTRA_RENDEZVOUS_TOKEN",
  "ASTRA_LAUNCH_ID",
  "TUNNEL_TOKEN"
]);

function expandHome(rawPath) {
  const value = String(rawPath || "").trim();
  if (!value) return "";
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(commandName) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  if (!pathEnv) return "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = process.platform === "win32"
    ? [`${commandName}.exe`, `${commandName}.cmd`, commandName]
    : [commandName];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (isExecutableFile(full)) return full;
    }
  }
  return "";
}

export function resolveDoroBinary(overrideBin = "", settingsBinPath = "") {
  const explicit = [
    overrideBin,
    process.env.ASTRA_DORO_BIN,
    settingsBinPath
  ];
  for (const candidate of explicit) {
    const expanded = expandHome(candidate);
    if (expanded) return expanded;
  }

  const fromPath = findInPath("doro");
  if (fromPath) return fromPath;

  const localBin = path.join(
    os.homedir(),
    ".local",
    "bin",
    process.platform === "win32" ? "doro.exe" : "doro"
  );
  if (isExecutableFile(localBin)) return localBin;

  return process.platform === "win32" ? "doro.exe" : "doro";
}

function detectDialect(helpText) {
  const text = String(helpText || "");
  if (/(?:^|\s)--?cap\b/.test(text)) return "cap";
  if (/(?:^|\s)--?preset\b/.test(text)) return "preset";
  return "unknown";
}

function buildProbeFailure(resolved, versionRes) {
  const errText = versionRes.error
    ? (versionRes.error.code === "ENOENT"
      ? `未找到 doro 可执行文件 (${resolved})`
      : versionRes.error.message)
    : String(versionRes.stderr || versionRes.stdout || `exit code ${versionRes.status}`).trim().slice(0, 300);
  return {
    available: false,
    bin: resolved,
    version: "",
    dialect: "unknown",
    error: errText || "doro 探测失败"
  };
}

function buildProbeSuccess(resolved, versionRes, helpRes) {
  const versionOutput = `${versionRes.stdout || ""}\n${versionRes.stderr || ""}`;
  const versionLine = versionOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || "";
  const helpOutput = `${helpRes.stdout || ""}\n${helpRes.stderr || ""}`;
  return {
    available: true,
    bin: resolved,
    version: versionLine,
    dialect: detectDialect(helpOutput)
  };
}

function buildProbeSpawnSpec(binPath, args) {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binPath)) {
    if (/[\r\n\0"&|<>^!%]/.test(binPath)) {
      return { error: new Error(`Invalid Windows script path: ${binPath}`) };
    }
    const line = `""${binPath}" ${args.join(" ")}"`;
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", line],
      extraOptions: { windowsVerbatimArguments: true }
    };
  }
  return { command: binPath, args, extraOptions: {} };
}

function runProbeCommand(binPath, args) {
  const spec = buildProbeSpawnSpec(binPath, args);
  if (spec.error) {
    return { status: null, stdout: "", stderr: "", error: spec.error };
  }
  return spawnSync(spec.command, spec.args, {
    encoding: "utf8",
    timeout: PROBE_CMD_TIMEOUT_MS,
    windowsHide: true,
    shell: false,
    ...spec.extraOptions
  });
}

function runProbeCommandAsync(binPath, args, timeoutMs = PROBE_CMD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const spec = buildProbeSpawnSpec(binPath, args);
    if (spec.error) {
      resolve({ status: null, stdout: "", stderr: "", error: spec.error });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timer = null;
    let child = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(outcome);
    };

    try {
      child = spawn(spec.command, spec.args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        ...spec.extraOptions
      });
    } catch (error) {
      finish({ status: null, stdout: "", stderr: "", error });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      const err = new Error(`probe timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      finish({ status: null, stdout, stderr, error: err });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => {
      stdout = (stdout + chunk.toString("utf8")).slice(0, 65_536);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(0, 65_536);
    });
    child.once("error", (error) => {
      finish({ status: null, stdout, stderr, error });
    });
    child.once("close", (status) => {
      finish({ status, stdout, stderr, error: null });
    });
  });
}

export function probeDoro(binPath, { force = false } = {}) {
  const resolved = resolveDoroBinary(binPath);
  const now = Date.now();
  if (!force) {
    const cached = probeCache.get(resolved);
    if (cached && cached.expiresAt > now) {
      return { ...cached.result };
    }
  }

  let versionRes = runProbeCommand(resolved, ["--version"]);
  if (versionRes.error || versionRes.status !== 0) {
    const altRes = runProbeCommand(resolved, ["version"]);
    if (!altRes.error && altRes.status === 0) {
      versionRes = altRes;
    }
  }

  if (versionRes.error || versionRes.status !== 0) {
    const result = buildProbeFailure(resolved, versionRes);
    probeCache.set(resolved, { expiresAt: now + PROBE_TTL_MS, result });
    return { ...result };
  }

  const helpRes = runProbeCommand(resolved, ["mcp", "--help"]);
  const result = buildProbeSuccess(resolved, versionRes, helpRes);
  probeCache.set(resolved, { expiresAt: now + PROBE_TTL_MS, result });
  return { ...result };
}

export async function probeDoroAsync(binPath, { force = false } = {}) {
  const resolved = resolveDoroBinary(binPath);
  const now = Date.now();
  if (!force) {
    const cached = probeCache.get(resolved);
    if (cached && cached.expiresAt > now) {
      return { ...cached.result };
    }
    const existing = inFlightProbes.get(resolved);
    if (existing) {
      return { ...(await existing) };
    }
  }

  const run = (async () => {
    let versionRes = await runProbeCommandAsync(resolved, ["--version"]);
    if (versionRes.error || versionRes.status !== 0) {
      const altRes = await runProbeCommandAsync(resolved, ["version"]);
      if (!altRes.error && altRes.status === 0) {
        versionRes = altRes;
      }
    }
    let result;
    if (versionRes.error || versionRes.status !== 0) {
      result = buildProbeFailure(resolved, versionRes);
    } else {
      const helpRes = await runProbeCommandAsync(resolved, ["mcp", "--help"]);
      result = buildProbeSuccess(resolved, versionRes, helpRes);
    }
    probeCache.set(resolved, { expiresAt: Date.now() + PROBE_TTL_MS, result });
    return result;
  })();

  inFlightProbes.set(resolved, run);
  try {
    return { ...(await run) };
  } finally {
    if (inFlightProbes.get(resolved) === run) {
      inFlightProbes.delete(resolved);
    }
  }
}

function sanitizeChildEnv() {
  const clean = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEYS.has(key.toUpperCase())) continue;
    clean[key] = value;
  }
  return clean;
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeDoroSettings(raw = {}) {
  return {
    binPath: typeof raw?.binPath === "string" ? raw.binPath.trim() : "",
    timeoutMs: clampInt(raw?.timeoutMs, 120_000, MIN_RUN_CODE_TIMEOUT_MS, MAX_RUN_CODE_TIMEOUT_MS),
    maxResultBytes: clampInt(raw?.maxResultBytes, 65_536, 1_024, 10 * 1024 * 1024),
    idleTtlMs: clampInt(raw?.idleTtlMs, 1_800_000, 0, 24 * 3_600_000),
    modulesDir: typeof raw?.modulesDir === "string" ? raw.modulesDir.trim() : ""
  };
}

function formatDurationSeconds(ms) {
  if (ms <= 0) return "0";
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup error
  }
}

function parseDoroCallResult(res, projectId) {
  const isErr = Boolean(res?.isError);
  if (res?.structuredContent !== undefined && res.structuredContent !== null && typeof res.structuredContent === "object") {
    const sc = res.structuredContent;
    const statusError = typeof sc.status === "string" && sc.status !== "ok" && sc.status !== "completed";
    const ok = typeof sc.ok === "boolean" ? sc.ok : (!isErr && !statusError && !sc.error);
    return { ok, project: projectId, ...sc };
  }

  const textBlock = Array.isArray(res?.content)
    ? res.content.find((item) => item && item.type === "text" && typeof item.text === "string")
    : null;
  if (textBlock) {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const statusError = typeof parsed.status === "string" && parsed.status !== "ok" && parsed.status !== "completed";
        const ok = typeof parsed.ok === "boolean" ? parsed.ok : (!isErr && !statusError && !parsed.error);
        return { ok, project: projectId, ...parsed };
      }
      return { ok: !isErr, project: projectId, result: parsed };
    } catch {
      return isErr
        ? { ok: false, project: projectId, error: textBlock.text }
        : { ok: true, project: projectId, text: textBlock.text };
    }
  }

  return { ok: !isErr, project: projectId, result: res ?? null };
}

export function createDoroRunner({
  bridgeRoot,
  getSettings = () => ({}),
  doroBin = "",
  onLog = () => {}
} = {}) {
  const configDir = path.join(path.resolve(bridgeRoot || process.cwd()), ".doro-configs");
  const workers = new Map();
  let shuttingDown = false;

  function currentDoroSettings() {
    const all = getSettings() || {};
    return normalizeDoroSettings(all.doro || {});
  }

  function currentBinPath() {
    const doroSettings = currentDoroSettings();
    return resolveDoroBinary(doroBin, doroSettings.binPath);
  }

  function ensureConfigDir() {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    restrictToOwner(configDir, { directory: true });
  }

  function listWorkers() {
    const out = [];
    for (const worker of workers.values()) {
      if (worker.closed) continue;
      out.push({
        project: worker.project,
        pid: worker.pid ?? null,
        dialect: worker.dialect,
        startedAt: worker.startedAt,
        lastUsedAt: worker.lastUsedAt,
        calls: worker.calls,
        ready: Boolean(worker.ready && !worker.closed)
      });
    }
    return out;
  }

  async function closeWorker(worker, { reason = "", silent = false } = {}) {
    if (!worker || worker.closingPromise) {
      return worker?.closingPromise;
    }
    const wasReady = worker.ready;
    worker.closed = true;
    worker.ready = false;
    if (workers.get(worker.project) === worker) {
      workers.delete(worker.project);
    }
    if (!silent && !shuttingDown && wasReady) {
      onLog("Doro 窗口退出", `${worker.project}${reason ? ` (${reason})` : ""}`);
    }
    worker.closingPromise = (async () => {
      try {
        await worker.client?.close?.();
      } catch {
        // ignore close error
      }
      try {
        await worker.transport?.close?.();
      } catch {
        // ignore transport close error
      }
      safeUnlink(worker.configPath);
    })();
    return worker.closingPromise;
  }

  function buildWorkerSpec(projectCfg, probeInfo, doroSettings) {
    const protectedPaths = Array.from(
      new Set([
        ...DEFAULT_DENY_PATTERNS,
        ...(Array.isArray(projectCfg.deny) ? projectCfg.deny : [])
      ])
    );
    const workdir = path.resolve(projectCfg.root);
    const configObj = {
      workdirs: [workdir],
      confine_workdir: true,
      guardrails: {
        protected_paths: protectedPaths
      },
      max_result_bytes: doroSettings.maxResultBytes,
      idle_ttl: formatDurationSeconds(doroSettings.idleTtlMs),
      archive: { disabled: true },
      ...(probeInfo.dialect === "cap"
        ? { host_caps: ["fs", "exec"] }
        : { presets: ["coding"] })
    };
    const modulesDir = doroSettings.modulesDir ? path.resolve(expandHome(doroSettings.modulesDir)) : "";
    const timeoutArg = formatDurationSeconds(doroSettings.timeoutMs);
    const hashPayload = JSON.stringify({
      bin: probeInfo.bin,
      dialect: probeInfo.dialect,
      configObj,
      timeoutArg,
      modulesDir
    });
    const configHash = crypto.createHash("sha256").update(hashPayload, "utf8").digest("hex").slice(0, 16);
    const instanceId = crypto.randomBytes(6).toString("hex");
    const safeProjectId = String(projectCfg.id || "project").replace(/[^a-zA-Z0-9_-]/g, "_");
    const configPath = path.join(configDir, `${safeProjectId}-${configHash}-${instanceId}.json`);
    const cliArgs = [
      "mcp",
      "--config",
      configPath,
      "--trust-mode",
      "--timeout",
      timeoutArg,
      ...(modulesDir ? ["--modules-dir", modulesDir] : [])
    ];
    return {
      bin: probeInfo.bin,
      dialect: probeInfo.dialect,
      configObj,
      configHash,
      configPath,
      cliArgs
    };
  }

  async function ensureWorker(projectCfg, signal) {
    if (shuttingDown) {
      throw new Error("Doro runner is shutting down.");
    }
    signal?.throwIfAborted();

    const doroSettings = currentDoroSettings();
    const probeInfo = await probeDoroAsync(resolveDoroBinary(doroBin, doroSettings.binPath));
    if (shuttingDown) {
      throw new Error("Doro runner is shutting down.");
    }
    signal?.throwIfAborted();
    if (!probeInfo.available) {
      throw new Error(`doro 不可用：${probeInfo.error || "请先安装 doro 或在设置中配置正确路径。"}`);
    }

    const spec = buildWorkerSpec(projectCfg, probeInfo, doroSettings);
    const existing = workers.get(projectCfg.id);
    if (existing && !existing.closed) {
      if (existing.configHash === spec.configHash) {
        await existing.startupPromise;
        if (shuttingDown) {
          throw new Error("Doro runner is shutting down.");
        }
        if (!existing.closed && existing.ready) {
          return existing;
        }
      } else {
        await closeWorker(existing, { silent: true });
        if (shuttingDown) {
          throw new Error("Doro runner is shutting down.");
        }
      }
    }

    ensureConfigDir();
    writeSecretFile(spec.configPath, JSON.stringify(spec.configObj, null, 2) + "\n");

    const nowIso = new Date().toISOString();
    const transport = new StdioClientTransport({
      command: spec.bin,
      args: spec.cliArgs,
      cwd: path.resolve(projectCfg.root),
      env: sanitizeChildEnv(),
      stderr: "pipe"
    });
    const client = new Client(
      { name: "astra-gemini-doro-client", version: "0.1.0" },
      { capabilities: {} }
    );

    const worker = {
      project: projectCfg.id,
      configHash: spec.configHash,
      configPath: spec.configPath,
      dialect: spec.dialect,
      client,
      transport,
      pid: null,
      startedAt: nowIso,
      lastUsedAt: nowIso,
      calls: 0,
      ready: false,
      closed: false,
      closingPromise: null,
      startupPromise: null
    };

    let stderrTail = "";
    if (transport.stderr) {
      transport.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
      });
    }

    transport.onclose = () => {
      void closeWorker(worker, { reason: "closed" });
    };
    transport.onerror = (err) => {
      void closeWorker(worker, { reason: err?.message || "transport error" });
    };

    worker.startupPromise = (async () => {
      try {
        await client.connect(transport, { signal });
        worker.pid = typeof transport.pid === "number" ? transport.pid : null;
        worker.ready = true;
        onLog("Doro 窗口就绪", `${worker.project} (pid=${worker.pid ?? "?"}, ${worker.dialect})`);
        return worker;
      } catch (err) {
        await closeWorker(worker, { silent: true });
        const detail = stderrTail.trim() ? ` | stderr: ${stderrTail.trim().slice(-300)}` : "";
        throw new Error(`启动 doro 失败 (${projectCfg.id}): ${err.message}${detail}`);
      }
    })();

    workers.set(projectCfg.id, worker);
    await worker.startupPromise;
    return worker;
  }

  async function runCode(projectCfg, args = {}, { signal } = {}) {
    if (!projectCfg || projectCfg.mode !== "direct") {
      throw new Error("run_code is blocked for readonly projects.");
    }
    if (typeof args.code !== "string" || !args.code.trim()) {
      throw new Error("Missing required parameter: code");
    }

    const toolArgs = { code: args.code };
    if (args.inputs !== undefined) {
      if (!args.inputs || typeof args.inputs !== "object" || Array.isArray(args.inputs)) {
        throw new Error("inputs must be a JSON object.");
      }
      toolArgs.inputs = args.inputs;
    }
    if (args.session !== undefined) {
      if (typeof args.session !== "string" || !args.session.trim()) {
        throw new Error("session must be a non-empty string.");
      }
      toolArgs.session = args.session.trim();
    }

    const doroSettings = currentDoroSettings();
    const defaultTimeoutMs = Math.min(doroSettings.timeoutMs, MAX_RUN_CODE_TIMEOUT_MS);
    const rawTimeout = args.timeout_ms !== undefined ? args.timeout_ms : args.timeoutMs;
    let effectiveTimeoutMs = defaultTimeoutMs;
    if (rawTimeout !== undefined) {
      const parsedTimeout = Number(rawTimeout);
      if (!Number.isFinite(parsedTimeout) || !Number.isInteger(parsedTimeout) || parsedTimeout < 0) {
        throw new Error("timeout_ms must be a non-negative integer.");
      }
      if (parsedTimeout === 0) {
        effectiveTimeoutMs = defaultTimeoutMs;
      } else {
        effectiveTimeoutMs = Math.max(MIN_RUN_CODE_TIMEOUT_MS, Math.min(parsedTimeout, MAX_RUN_CODE_TIMEOUT_MS));
      }
    }
    toolArgs.timeout_ms = effectiveTimeoutMs;

    const worker = await ensureWorker(projectCfg, signal);
    const requestTimeoutMs = Math.max(effectiveTimeoutMs + 15_000, 30_000);
    let rawResult;
    try {
      rawResult = await worker.client.callTool(
        { name: "run_code", arguments: toolArgs },
        undefined,
        { signal, timeout: requestTimeoutMs }
      );
    } catch (err) {
      if (!signal?.aborted && (worker.closed || /closed|eof|broken pipe|not connected/i.test(err?.message || ""))) {
        await closeWorker(worker, { reason: err?.message || "disconnected" });
      }
      throw err;
    }

    worker.calls += 1;
    worker.lastUsedAt = new Date().toISOString();
    return parseDoroCallResult(rawResult, projectCfg.id);
  }

  function getStatus({ forceProbe = false } = {}) {
    return {
      probe: probeDoro(currentBinPath(), { force: forceProbe }),
      workers: listWorkers()
    };
  }

  async function getStatusAsync({ forceProbe = false } = {}) {
    const probe = await probeDoroAsync(currentBinPath(), { force: forceProbe });
    return {
      probe,
      workers: listWorkers()
    };
  }

  async function reset(projectId = "") {
    const target = String(projectId || "").trim();
    if (target) {
      const worker = workers.get(target);
      if (!worker) {
        return { resetCount: 0, workers: listWorkers() };
      }
      await closeWorker(worker, { silent: true });
      onLog("Doro 窗口重置", target);
      return { resetCount: 1, workers: listWorkers() };
    }
    const all = Array.from(workers.values());
    await Promise.all(all.map((w) => closeWorker(w, { silent: true })));
    if (all.length > 0) {
      onLog("Doro 窗口重置", `已释放全部 ${all.length} 个窗口`);
    }
    return { resetCount: all.length, workers: listWorkers() };
  }

  async function shutdown() {
    shuttingDown = true;
    const all = Array.from(workers.values());
    await Promise.all(all.map((w) => closeWorker(w, { silent: true })));
    workers.clear();
    try {
      fs.rmSync(configDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  return {
    runCode,
    getStatus,
    getStatusAsync,
    reset,
    shutdown
  };
}
