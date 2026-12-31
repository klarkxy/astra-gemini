import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { isRecord, readConfig, writeSecretFile } from "./secure-file.mjs";

function defaultNodeId() {
  const raw = (os.hostname() || "node").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (raw || "local-node").slice(0, 32);
}

export const DEFAULT_SETTINGS = {
  nodeId: defaultNodeId(),
  port: 3939,
  authMode: "bearer",
  publicUrl: "",
  mcpPathEnabled: true,
  directEnabled: true,
  advertiseLan: true,
  upstream: {
    enabled: false,
    url: "",
    token: ""
  },
  tunnel: {
    mode: "quick",
    token: "",
    publicUrl: ""
  },
  rendezvous: {
    enabled: false,
    url: "",
    token: ""
  },
  p2p: {
    enabled: true,
    port: 3940,
    upnp: true
  },
  doro: {
    binPath: "",
    timeoutMs: 120000,
    maxResultBytes: 65536,
    idleTtlMs: 1800000,
    modulesDir: ""
  },
  remotes: {},
  remoteAllowFrom: []
};

export function getSettingsPath(bridgeRoot) {
  return path.join(path.resolve(bridgeRoot), "settings.json");
}

function validateSettings(value) {
  const invalid = () => { throw new Error("settings.json 设置格式无效。"); };
  if (!isRecord(value)) invalid();
  const fields = { ...DEFAULT_SETTINGS, publicConsole: false, nodeSecret: "" };
  const knownKeys = [...Object.keys(fields), "globalSdkEnabled"];
  if (!Object.keys(value).some((key) => knownKeys.includes(key))) invalid();
  for (const [key, fallback] of Object.entries(fields)) {
    if (!Object.hasOwn(value, key)) continue;
    const item = value[key];
    if (isRecord(fallback)) {
      if (!isRecord(item)) invalid();
      for (const [field, defaultValue] of Object.entries(fallback)) {
        if (Object.hasOwn(item, field) && typeof item[field] !== typeof defaultValue) invalid();
      }
    } else if (typeof item !== typeof fallback) invalid();
  }
  // Tolerate legacy `globalSdkEnabled` from pre-doro settings.json files without crashing.
  if (Object.hasOwn(value, "globalSdkEnabled")) {
    if (!isRecord(value.globalSdkEnabled)) invalid();
    if (Object.values(value.globalSdkEnabled).some((enabled) => typeof enabled !== "boolean")) invalid();
  }
  if (value.nodeSecret !== undefined && !/^[0-9a-f]{64}$/i.test(value.nodeSecret)) invalid();
  if (value.nodeId !== undefined && !/^[a-zA-Z0-9_-]{1,48}$/.test(value.nodeId)) invalid();
  if (value.authMode !== undefined && !["none", "bearer"].includes(value.authMode)) invalid();
  if (value.tunnel && ![undefined, "quick", "named"].includes(value.tunnel.mode)) invalid();
  for (const port of [value.port, value.p2p?.port]) {
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) invalid();
  }
  if (value.doro) {
    const { binPath, modulesDir, timeoutMs, maxResultBytes, idleTtlMs } = value.doro;
    if (binPath !== undefined && binPath.includes("\0")) invalid();
    if (modulesDir !== undefined && modulesDir.includes("\0")) invalid();
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000)) invalid();
    if (maxResultBytes !== undefined && (!Number.isInteger(maxResultBytes) || maxResultBytes < 1024 || maxResultBytes > 10 * 1024 * 1024)) invalid();
    if (idleTtlMs !== undefined && (!Number.isInteger(idleTtlMs) || idleTtlMs < 0 || idleTtlMs > 24 * 3600000)) invalid();
  }
  const address = (item) => typeof item === "string" && /^ag1-[a-z2-7]{32}$/.test(item);
  if (!Object.values(value.remotes ?? {}).every(address)) invalid();
  if (value.remoteAllowFrom !== undefined && (!Array.isArray(value.remoteAllowFrom) || !value.remoteAllowFrom.every(address))) invalid();
}

function mergeSettings(current, patch) {
  const merged = { ...current, ...patch };
  delete merged.globalSdkEnabled;
  for (const key of ["upstream", "tunnel", "rendezvous", "p2p", "doro"]) {
    merged[key] = { ...current[key], ...patch[key] };
  }
  return merged;
}

export function loadSettings(bridgeRoot) {
  const filePath = getSettingsPath(bridgeRoot);
  const raw = readConfig(filePath, "settings.json", validateSettings);
  const merged = mergeSettings(structuredClone(DEFAULT_SETTINGS), raw ?? {});
  if (merged.nodeSecret === undefined) {
    merged.nodeSecret = crypto.randomBytes(32).toString("hex");
    writeSecretFile(filePath, JSON.stringify(merged, null, 2) + "\n");
  }
  return merged;
}

export function saveSettings(bridgeRoot, nextSettings) {
  validateSettings(nextSettings);
  const merged = mergeSettings(loadSettings(bridgeRoot), nextSettings);
  writeSecretFile(getSettingsPath(bridgeRoot), JSON.stringify(merged, null, 2) + "\n");
  return merged;
}
