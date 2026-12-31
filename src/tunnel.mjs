import { execFile, spawn, spawnSync } from "node:child_process";
import { probeDoro, resolveDoroBinary } from "./doro-runner.mjs";

const CONFIG_CHANGED = "隧道配置已更新，请重试启动。";
const QUIC_FAILURE_RE = /failed to dial (?:a )?quic|quic:\s*timeout|no recent network activity|udp.*blocked/i;
const QUICK_URL_RE = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/;
const QUICK_RATE_LIMIT_RE =
  /(?:\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?:[_\s-]*code)?[=:\s"]*)429\b|Too\s+Many\s+Requests|error\s+code:\s*1015/i;

const tunnelExecutable = () => process.env.ASTRA_CLOUDFLARED || "cloudflared";

function probe(cmd, args = ["--version"]) {
  const needsShell = process.platform === "win32" && ["npm", "pnpm"].includes(cmd);
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, windowsHide: true, shell: needsShell });
  if (res.error || res.status !== 0) return { available: false, version: "" };
  const text = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
  return { available: true, version: text };
}

export function checkEnvironment({ doroBin = "" } = {}) {
  return {
    node: { available: true, version: process.version },
    doro: probeDoro(resolveDoroBinary(doroBin)),
    git: probe("git"),
    pnpm: probe("pnpm"),
    npm: probe("npm"),
    python: probe("python3").available ? probe("python3") : probe("python"),
    cloudflared: probe(tunnelExecutable())
  };
}

function formatTunnelExitError(code, tail, isNamed = false) {
  if (!isNamed && QUICK_RATE_LIMIT_RE.test(tail)) {
    return "Cloudflare 临时隧道触发限流 (429)，请稍后重试或改用命名隧道";
  }
  const lines = tail.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length > 0) {
    return lines.slice(-3).join(" | ").slice(0, 500);
  }
  return `cloudflared 异常退出 (code=${code ?? 1})`;
}

export function createTunnelManager(portOrGetter, getTunnelConfig = () => null, deps = {}) {
  const {
    spawnFn = spawn,
    execFileFn = execFile,
    fetchFn = globalThis.fetch,
    onLog = null,
    probeIntervalMs = 1500,
    probeTimeoutMs = 4000,
    maxProbeAttempts = 6
  } = deps;

  let pending = null;
  let child = null;
  let publicUrl = null;
  let lastError = null;
  let stderrTail = "";
  let intentionalStop = false;
  let verified = false;
  let verifying = false;
  let activeProtocol = "auto";
  let triedHttp2Fallback = false;
  let sawQuicFailure = false;
  let registered = false;
  let runGeneration = 0;
  let probeTimer = null;
  let probeAbort = null;

  function resolveLocalPort() {
    return typeof portOrGetter === "function" ? portOrGetter() : portOrGetter;
  }

  function cancelProbe() {
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
    if (probeAbort) {
      try {
        probeAbort.abort();
      } catch {
        // ignore
      }
      probeAbort = null;
    }
    verifying = false;
  }

  function invalidateConfig() {
    if (!pending) return;
    runGeneration += 1;
    pending.controller.abort(CONFIG_CHANGED);
    pending = null;
    activeProtocol = "auto";
  }

  function stop() {
    runGeneration += 1;
    intentionalStop = true;
    pending?.controller.abort();
    pending = null;
    cancelProbe();
    if (child) {
      const proc = child;
      child = null;
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    publicUrl = null;
    verified = false;
    activeProtocol = "auto";
    return { running: false, publicUrl: null, verified: false, verifying: false };
  }

  function schedulePublicProbe(gen, targetUrl, isNamed, attempt = 1) {
    if (gen !== runGeneration || typeof fetchFn !== "function") return;
    verifying = true;
    const ac = new AbortController();
    probeAbort = ac;
    const timeoutId = setTimeout(() => ac.abort(), probeTimeoutMs);
    timeoutId.unref?.();

    Promise.resolve()
      .then(() =>
        fetchFn(`${targetUrl}/health`, {
          method: "GET",
          headers: { Accept: "application/json", "Cache-Control": "no-cache" },
          signal: ac.signal
        })
      )
      .then(async (res) => {
        if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
        const body = await res.json().catch(() => null);
        if (!body || body.ok !== true || body.name !== "astra-gemini") {
          throw new Error("unexpected health payload");
        }
        if (gen !== runGeneration || !child) return;
        verified = true;
        verifying = false;
        lastError = null;
        onLog?.("隧道就绪", `${targetUrl} (${activeProtocol})`);
      })
      .catch(() => {
        if (gen !== runGeneration) return;
        if (!child) {
          verifying = false;
          return;
        }
        if (!isNamed && sawQuicFailure && !registered && !triedHttp2Fallback) {
          triedHttp2Fallback = true;
          onLog?.("隧道回退", "检测到 QUIC 受阻，自动切换 HTTP/2 重连");
          launchTunnel("http2");
          return;
        }
        if (attempt < maxProbeAttempts && child) {
          probeTimer = setTimeout(() => {
            probeTimer = null;
            schedulePublicProbe(gen, targetUrl, isNamed, attempt + 1);
          }, probeIntervalMs);
          probeTimer.unref?.();
          return;
        }
        verifying = false;
        const msg = "公网回连自检超时，请确认隧道域名可在公网访问";
        lastError = msg;
        onLog?.("隧道自检超时", msg);
      })
      .finally(() => {
        clearTimeout(timeoutId);
        if (probeAbort === ac) probeAbort = null;
      });
  }

  function launchTunnel(protocolOverride = "") {
    const controller = new AbortController();
    const result = startProcess(protocolOverride, controller.signal).finally(() => {
      if (pending?.controller === controller) pending = null;
    });
    pending = { controller, result };
    return result;
  }

  async function startProcess(protocolOverride, signal) {
    runGeneration += 1;
    const gen = runGeneration;
    cancelProbe();
    if (child) {
      const prev = child;
      child = null;
      try {
        prev.kill();
      } catch {
        // ignore
      }
    }
    lastError = null;
    publicUrl = null;
    stderrTail = "";
    intentionalStop = false;
    verified = false;
    sawQuicFailure = false;
    registered = false;

    const cfg = { ...getTunnelConfig() };
    const isNamed = cfg.mode === "named";
    if (isNamed && !cfg.token) {
      lastError = "命名隧道模式需要先保存 Tunnel Token";
      return { ok: false, running: false, error: lastError };
    }
    const requestedProto = protocolOverride || (typeof cfg.protocol === "string" ? cfg.protocol.trim().toLowerCase() : "");
    const protoArg = requestedProto === "http2" || requestedProto === "quic" ? requestedProto : "";
    activeProtocol = protoArg || "auto";
    const localPort = resolveLocalPort();

    const args = isNamed
      ? ["tunnel", "--no-autoupdate", ...(protoArg ? ["--protocol", protoArg] : []), "run"]
      : ["tunnel", "--no-autoupdate", ...(protoArg ? ["--protocol", protoArg] : []), "--url", `http://127.0.0.1:${localPort}`];

    const executable = tunnelExecutable();
    if (spawnFn === spawn || deps.execFileFn) {
      let probeError;
      try {
        await new Promise((resolve, reject) => {
          execFileFn(executable, ["--version"], {
            windowsHide: true, timeout: 5000, killSignal: "SIGKILL", signal
          }, error => error ? reject(error) : resolve());
        });
      } catch (error) {
        probeError = error;
      }
      if (gen !== runGeneration) {
        const error = signal.reason === CONFIG_CHANGED ? CONFIG_CHANGED : "隧道启动已取消";
        return { ok: false, running: false, error };
      }
      if (probeError) {
        lastError = probeError.killed
          ? "cloudflared 版本检查超时，请检查程序或修复安装后重试。"
          : process.env.ASTRA_CLOUDFLARED
            ? "cloudflared 不可用，请重新解压完整发行包或修复安装。"
            : "请安装 cloudflared，确认 cloudflared --version 可用后重启服务。";
        return { ok: false, running: false, error: lastError };
      }
    }
    const current = getTunnelConfig() || {};
    if (["mode", "token", "publicUrl", "protocol"].some(key => current[key] !== cfg[key])) {
      activeProtocol = "auto";
      return { ok: false, running: false, error: CONFIG_CHANGED };
    }
    let proc;
    try {
      proc = spawnFn(
        executable,
        args,
        isNamed
          ? {
              env: { ...process.env, TUNNEL_TOKEN: cfg.token },
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true
            }
          : {
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true
            }
      );
    } catch (err) {
      lastError = err.message;
      return { ok: false, running: false, error: lastError };
    }
    child = proc;

    if (isNamed && cfg.publicUrl) {
      publicUrl = cfg.publicUrl.replace(/\/+$/, "");
      schedulePublicProbe(gen, publicUrl, true, 1);
    }

    const onChunk = (chunk) => {
      if (gen !== runGeneration) return;
      const text = chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-4096);
      if (text.includes("Registered tunnel connection")) {
        registered = true;
      }
      if (QUIC_FAILURE_RE.test(text)) {
        sawQuicFailure = true;
        if (!isNamed && !registered && !triedHttp2Fallback) {
          triedHttp2Fallback = true;
          onLog?.("隧道回退", "检测到 QUIC 受阻，自动切换 HTTP/2 重连");
          launchTunnel("http2");
          return;
        }
      }
      if (!isNamed) {
        const m = text.match(QUICK_URL_RE);
        if (m && publicUrl !== m[0]) {
          publicUrl = m[0];
          schedulePublicProbe(gen, publicUrl, false, 1);
        }
      }
    };

    proc.stdout?.on("data", onChunk);
    proc.stderr?.on("data", onChunk);

    proc.on("error", (err) => {
      if (gen !== runGeneration) return;
      cancelProbe();
      runGeneration += 1;
      lastError = err.code === "ENOENT" ? "请安装或修复 cloudflared 后重启服务。" : err.message;
      child = null;
      publicUrl = null;
      verified = false;
    });

    proc.on("close", (code) => {
      if (gen !== runGeneration) return;
      cancelProbe();
      child = null;
      publicUrl = null;
      verified = false;
      if (intentionalStop) return;
      if (!isNamed && sawQuicFailure && !registered && !triedHttp2Fallback) {
        triedHttp2Fallback = true;
        onLog?.("隧道回退", "QUIC 连接失败退出，自动切换 HTTP/2 重试");
        launchTunnel("http2");
        return;
      }
      lastError = formatTunnelExitError(code, stderrTail, isNamed);
    });

    return { ok: true, running: true, publicUrl };
  }

  async function start() {
    if (pending) return pending.result;
    if (child) {
      return { ok: true, running: true, publicUrl };
    }
    triedHttp2Fallback = false;
    return launchTunnel("");
  }

  function status() {
    return {
      running: Boolean(child),
      publicUrl,
      mcpUrl: publicUrl ? `${publicUrl}/mcp` : null,
      verified,
      verifying,
      protocol: activeProtocol,
      lastError
    };
  }

  return { start, stop, status, invalidateConfig };
}
