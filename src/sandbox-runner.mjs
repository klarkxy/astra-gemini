import vm from "node:vm";
import { jsonBytes, preview } from "./verify-preview.mjs";

function structuredPreview(value, limit) {
  // At three bytes even the quoted empty container exceeds the wire budget.
  if (limit < 4) return "0";
  const container = item => Array.isArray(item) ? [] : Object.create(null);
  const root = container(value);
  const diagnostics = ["id", "path", "url", "file"];
  // Keep endpoint indices stable between passes, but never encode an omitted slot as null.
  const encode = () => JSON.stringify(root, (_, item) =>
    Array.isArray(item) && !(0 in item) ? item.slice(1) : item);
  const fits = () => jsonBytes(encode()) <= limit;

  function visit(source, target, phase, depth, inRows = false) {
    const priority = phase !== "sample";
    const array = Array.isArray(source);
    const keys = array ? [] : Object.keys(source);
    const edges = keys.length <= 4 ? keys : [keys[0], keys.at(-1), keys[1], keys.at(-2)];
    if (!array && priority) {
      const fields = phase === "fields" ? diagnostics : inRows ? [phase] : [];
      for (const key of fields) {
        if (Object.hasOwn(target, key)) continue;
        const item = source[key];
        if (typeof item !== "string" && typeof item !== "number") continue;
        target[key] = item;
        if (!fits()) delete target[key];
      }
    }
    const selected = array ? (source.length > 1 ? [0, source.length - 1] : [...source.keys()]) : edges;
    if (priority && !array && keys.length > 4) {
      for (const key of keys.slice(2, -2)) {
        if (source[key] && typeof source[key] === "object") selected.push(key);
      }
    }
    for (const [index, key] of selected.entries()) {
      const slot = array ? index : key;
      const previousLength = target.length;
      const item = source[key];
      const nested = item && typeof item === "object";
      if (nested && depth < 4) {
        const child = target[slot] ?? container(item);
        target[slot] = child;
        visit(item, child, phase, depth + 1, inRows || array);
        if (Object.keys(child).length) continue;
      } else if (!priority && !Object.hasOwn(target, slot)) {
        if (array && typeof item === "string") {
          target[slot] = "";
          let available = limit - jsonBytes(encode());
          if (index === 0 && selected.length === 2 && typeof source.at(-1) === "string") {
            // Reserve the comma, escaped quotes and a fair share for the other endpoint.
            const shared = available - 5;
            available = shared - Math.min(Math.floor(shared / 2), jsonBytes(JSON.stringify(source.at(-1))) - 6);
          }
          let size = 0;
          for (const char of item) {
            available -= jsonBytes(JSON.stringify(char)) - 6;
            if (available < 0) break;
            size += char.length;
          }
          target[slot] = item.slice(0, size);
        } else {
          target[slot] = nested ? "…" : typeof item === "string" ? preview(item, Math.max(16, Math.floor(limit / 8))) : item;
        }
        if (fits()) continue;
      } else {
        continue;
      }
      delete target[slot];
      if (array) target.length = previousLength;
    }
    if (array && !priority && source.length > 2 && target.length === 2 && 0 in target) {
      target.splice(1, 0, "…");
      if (!fits()) target.splice(1, 1);
    }
  }

  // Charge every candidate against the full wrapper, including JSON string escaping.
  for (const phase of ["id", "path", "fields", "sample"]) visit(value, root, phase, 0);
  return encode();
}

function formatLogArg(arg) {
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

process.on("disconnect", () => process.exit(1));

const pending = new Map();
let callSeq = 0;
let runStarted = false;

function send(msg) {
  try {
    process.send(msg);
    return true;
  } catch {
    return false;
  }
}

function sendDoneAndExit(msg) {
  try {
    process.send(msg, () => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  } catch {
    process.exit(0);
  }
}

async function run({ script, maxOutputBytes = 8192, sdkShape = {} }) {
  const logs = [];
  const limit = Number.isFinite(maxOutputBytes) ? Math.max(3, Math.floor(maxOutputBytes)) : 8192;
  let logBytes = 2; // JSON array brackets
  let truncated = false;

  const pushLog = (level, args) => {
    const line = `[${level}] ${args.map(formatLogArg).join(" ")}`;
    const bytes = jsonBytes(line) + (logs.length ? 1 : 0);
    if (logBytes + bytes <= limit) {
      logs.push(line);
      logBytes += bytes;
      return;
    }
    truncated = true;
    if (limit < 5) return;
    // Keep the earliest context and make room for the most recent diagnostic.
    const last = preview(line, logs.length && limit >= 33 ? Math.floor((limit - 3) / 2) : limit - 2);
    const lastBytes = jsonBytes(last);
    while (logs.length > 1 && logBytes + 1 + lastBytes > limit) {
      const [removed] = logs.splice(Math.floor(logs.length / 2), 1);
      logBytes -= jsonBytes(removed) + 1;
    }
    if (logs.length && logBytes + 1 + lastBytes > limit) {
      if (limit >= 33) logs[0] = preview(logs[0], limit - 3 - lastBytes);
      else logs.pop();
      logBytes = jsonBytes(logs);
    }
    logBytes += lastBytes + (logs.length ? 1 : 0);
    logs.push(last);
  };

  const sdk = Object.create(null);
  for (const [sdkName, fnNames] of Object.entries(sdkShape)) {
    const ns = Object.create(null);
    for (const fnName of fnNames) {
      ns[fnName] = (...args) =>
        new Promise((resolve, reject) => {
          const id = ++callSeq;
          pending.set(id, { resolve, reject });
          if (!send({ type: "call", id, sdk: sdkName, fn: fnName, args })) {
            pending.delete(id);
            reject(new Error("SDK call arguments are not serializable."));
          }
        });
    }
    sdk[sdkName] = Object.freeze(ns);
  }
  Object.freeze(sdk);

  const sandbox = {
    sdk,
    console: Object.freeze({
      log: (...a) => pushLog("log", a),
      info: (...a) => pushLog("info", a),
      warn: (...a) => pushLog("warn", a),
      error: (...a) => pushLog("error", a)
    }),
    setTimeout,
    clearTimeout
  };

  const wrapped = `(async () => {\n${script}\n})()`;
  const started = Date.now();
  try {
    const vmContext = vm.createContext(sandbox);
    const compiled = new vm.Script(wrapped, { filename: "verify-script.mjs" });
    const result = await compiled.runInContext(vmContext);
    let json;
    try {
      json = JSON.stringify(result) ?? "null";
    } catch {
      json = JSON.stringify(String(result));
    }
    // Send the measured snapshot so getters and toJSON cannot change it during IPC.
    let serializedResult = JSON.parse(json);
    if (Buffer.byteLength(json) > limit) {
      truncated = true;
      if (serializedResult && typeof serializedResult === "object") {
        serializedResult = structuredPreview(serializedResult, limit);
      } else {
        serializedResult = preview(typeof serializedResult === "string" ? serializedResult : json, limit);
      }
    }

    sendDoneAndExit({
      type: "done",
      ok: true,
      durationMs: Date.now() - started,
      truncated,
      logs,
      result: serializedResult ?? null
    });
  } catch (err) {
    let message = "Verification script failed.";
    try {
      message = String(err?.message || err) || message;
    } catch {
      // A thrown value can itself throw when read or converted to text.
    }
    const error = preview(message, limit);
    if (error !== message) truncated = true;
    sendDoneAndExit({
      type: "done",
      ok: false,
      durationMs: Date.now() - started,
      truncated,
      logs,
      error
    });
  }
}

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "result") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.value);
    } else {
      entry.reject(new Error(msg.error || "SDK call failed."));
    }
    return;
  }
  if (msg.type === "run" && !runStarted) {
    runStarted = true;
    run(msg).catch((err) => {
      sendDoneAndExit({ type: "done", ok: false, truncated: false, logs: [], error: err?.message || String(err) });
    });
  }
});
