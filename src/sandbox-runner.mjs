import vm from "node:vm";
import { jsonBytes, preview } from "./verify-preview.mjs";

function sample(value, limit, depth = 0) {
  const width = Math.max(16, Math.floor(limit / 8));
  if (typeof value === "string") return preview(value, width);
  if (!value || typeof value !== "object") return value;
  if (depth >= 4) return "…";
  const keys = Object.keys(value);
  const edges = keys.length <= 4 ? keys : [...keys.slice(0, 2), ...keys.slice(-2)];
  if (Array.isArray(value)) {
    const items = edges.map(key => sample(value[key], limit, depth + 1));
    if (keys.length > 4) items.splice(2, 0, "…");
    if (jsonBytes(JSON.stringify(items)) <= limit) return items;

    // Reserve both endpoints before spending the shared JSON budget on other fields.
    const ends = items.length === 1 ? items : [items[0], items.at(-1)];
    const rows = ends.map(() => Object.create(null));
    const kept = [...rows];
    const fits = () => jsonBytes(JSON.stringify(kept)) <= limit;
    function addField(index, key) {
      rows[index][key] = ends[index][key];
      if (!fits()) delete rows[index][key];
    }
    for (const key of ["id", "path", "url", "file"]) {
      ends.forEach((row, index) => {
        if (row && Object.hasOwn(row, key)) addField(index, key);
      });
    }
    if (!rows.some(row => Object.keys(row).length)) return items;
    if (items.length > 2) {
      kept.splice(1, 0, "…");
      if (!fits()) kept.splice(1, 1);
    }
    ends.forEach((row, index) => {
      if (row && typeof row === "object" && !Array.isArray(row)) {
        for (const key of Object.keys(row)) {
          if (!Object.hasOwn(rows[index], key)) addField(index, key);
        }
      } else {
        const position = index ? kept.length - 1 : 0;
        kept[position] = row;
        if (!fits()) kept[position] = rows[index];
      }
    });
    return kept;
  }
  const kept = Object.create(null);
  function tryKeep(key, item) {
    kept[key] = item;
    // The structured preview itself travels as a JSON string.
    if (jsonBytes(JSON.stringify(kept)) > limit) delete kept[key];
  }
  for (const key of ["id", "path", "url", "file"]) {
    if (!Object.hasOwn(value, key)) continue;
    const item = value[key];
    if (typeof item === "string" || typeof item === "number") tryKeep(key, item);
  }
  if (!Object.keys(kept).length) {
    return Object.fromEntries(edges.map(key => [key, sample(value[key], limit, depth + 1)]));
  }
  for (const key of edges) {
    if (!Object.hasOwn(kept, key)) tryKeep(key, sample(value[key], limit, depth + 1));
  }
  return kept;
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
        const compact = JSON.stringify(sample(serializedResult, limit));
        serializedResult = preview(compact, limit);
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
