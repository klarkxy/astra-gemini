import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

function publicHttps(base) {
  if (!URL.canParse(base)) return false;
  const url = new URL(base);
  const host = url.hostname.replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return false;
  if (isIP(host) === 4) return !/^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host);
  if (host.startsWith("[")) return /^\[[23][0-9a-f]{3}:/.test(host);
  return host.includes(".") && !/\.(localhost|local)$/i.test(host);
}

// One observation window per public address and credential. A late probe or
// RPC can only update its original window, even across an A -> B -> A change.
export function createGeminiStatus(fetchFn = fetch) {
  let current;
  function reset() {
    current?.abort.abort();
    current = undefined;
  }
  function windowFor(base, token, enabled) {
    if (!current || current.base !== base || current.token !== token || current.enabled !== enabled) {
      reset();
      current = {
        base, token, enabled, abort: new AbortController(), nextCheck: 0,
        stages: { reachable: false, initialized: false, discovered: false, called: false }
      };
    }
    return current;
  }

  async function probe(state, address) {
    const signal = AbortSignal.any([state.abort.signal, AbortSignal.timeout(4000)]);
    const options = { redirect: "error", signal, cache: "no-store" };
    try {
      // Check that this instance actually saw the round trip before sending
      // the capability to a potentially stale tunnel or misconfigured host.
      state.challenge = randomUUID();
      const health = await fetchFn(state.base + "/health", {
        ...options, method: "HEAD", headers: { "X-Astra-Probe": state.challenge }
      });
      if (health.status !== 200 || state.challenge || signal.aborted) return false;
      state.challenge = randomUUID();
      const reply = await fetchFn(address, { ...options, headers: { "X-Astra-Probe": state.challenge } });
      try {
        if (state.challenge || reply.status !== 200 || !/^text\/plain\b/i.test(reply.headers.get("content-type"))) return false;
        const reader = reply.body.getReader();
        let text = "";
        try {
          while (text.length <= 5) {
            const { done, value } = await reader.read();
            if (done) return text === "ready";
            text += Buffer.from(value).toString();
          }
        } finally {
          await reader.cancel();
        }
      } finally {
        if (!reply.body?.locked) await reply.body?.cancel();
      }
    } catch {
      // Fetch errors can contain the complete secret URL.
    }
    return false;
  }

  function status(state, tunnel) {
    const { base, token, enabled, stages } = state;
    const address = base + "/mcp/" + encodeURIComponent(token);
    let reason = null;
    if (!enabled) reason = "私密地址已关闭";
    else if (token.length < 32) reason = "尚未配置有效的路径密钥";
    else if (!base) reason = tunnel.lastError ? "隧道不可用" : "尚无公网地址";
    else if (!publicHttps(base)) reason = "需要公网 HTTPS 地址";
    else if (base === tunnel.publicUrl && !tunnel.verified) reason = "隧道尚未通过公网检查";
    if (reason) stages.reachable = false;
    else {
      if (!state.pending && Date.now() >= state.nextCheck) {
        if (Date.now() >= state.nextCheck + 5000) stages.reachable = false;
        state.pending = probe(state, address).then(ok => {
          stages.reachable = ok;
          state.nextCheck = Date.now() + (ok ? 15000 : 3000);
          state.pending = null;
        });
      }
      if (!stages.reachable) reason = state.pending ? "正在检查公网私密地址" : "公网私密地址探测失败";
    }
    return { publicGeminiMcpUrl: reason ? null : address, geminiStages: stages, geminiUnavailableReason: reason };
  }

  function acknowledge(value) {
    if (value && current?.challenge === value) current.challenge = null;
  }
  return { reset, windowFor, status, acknowledge };
}
