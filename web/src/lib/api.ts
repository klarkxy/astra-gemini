import type {
  BackupInfo,
  BackupPage,
  EnvItem,
  RemoteStatus,
  RollbackResult,
  StatusResponse
} from "./types";

export type ApiResult = { ok?: boolean; error?: string } & Record<string, unknown>;

const ADMIN_KEY_STORAGE = "astra-admin-key";

const hashKey = /^#k=([^&]+)/.exec(window.location.hash || "");
if (hashKey) {
  try {
    sessionStorage.setItem(ADMIN_KEY_STORAGE, hashKey[1]);
  } catch {
    // ignore
  }
  history.replaceState(null, "", window.location.pathname + window.location.search);
}

export function getAdminKey(): string {
  try {
    return sessionStorage.getItem(ADMIN_KEY_STORAGE) || localStorage.getItem(ADMIN_KEY_STORAGE) || "";
  } catch {
    return "";
  }
}

export function adminKeyRemembered(): boolean {
  try {
    return Boolean(localStorage.getItem(ADMIN_KEY_STORAGE));
  } catch {
    return false;
  }
}

export function setAdminKey(key: string, remember = false) {
  try {
    if (remember) {
      localStorage.setItem(ADMIN_KEY_STORAGE, key);
      sessionStorage.removeItem(ADMIN_KEY_STORAGE);
    } else {
      sessionStorage.setItem(ADMIN_KEY_STORAGE, key);
      localStorage.removeItem(ADMIN_KEY_STORAGE);
    }
  } catch {
    // ignore
  }
}

function clearAdminKey() {
  try {
    sessionStorage.removeItem(ADMIN_KEY_STORAGE);
    localStorage.removeItem(ADMIN_KEY_STORAGE);
  } catch {
    // ignore
  }
}

async function req<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const adminKey = getAdminKey();
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      signal,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(adminKey ? { "X-Astra-Admin": adminKey } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch {
    return { ok: false, error: "无法连接服务" } as T;
  }
  const data = (await res.json().catch(() => null)) as ({ ok?: boolean; error?: string } & Record<string, unknown>) | null;
  if (data == null) return { ok: false, error: `HTTP ${res.status}` } as T;
  if (data.code === "admin_auth_required") clearAdminKey();
  if (!res.ok) return { ...data, ok: false, error: data.error || `HTTP ${res.status}` } as T;
  return data as T;
}

export interface ProjectUpdate {
  intent: "create" | "update";
  expectedPermissions?: { mode: string; sdks: string[] | string };
  project: string;
  root?: string;
  mode?: string;
  description?: string;
  sdks?: "*" | string[];
  deny?: string[];
  allowedScripts?: string[] | null;
}

export const api = {
  status: () => req<StatusResponse>("GET", "/api/status", undefined, AbortSignal.timeout(10000)),
  env: () => req<{ ok: boolean; env: Record<string, EnvItem> }>("GET", "/api/env"),
  remote: () => req<RemoteStatus>("GET", "/api/remote", undefined, AbortSignal.timeout(10000)),
  toggleSdk: (name: string, enabled: boolean) =>
    req<ApiResult>("POST", "/api/sdks/toggle", { name, enabled }),
  saveProject: (body: ProjectUpdate) => req<ApiResult>("POST", "/api/projects", body),
  removeProject: (id: string) =>
    req<ApiResult>("DELETE", `/api/projects/${encodeURIComponent(id)}`),
  saveUpstream: (body: { nodeId: string; enabled: boolean; url: string; token: string }) =>
    req<ApiResult>("POST", "/api/tree/upstream", body),
  removeChild: (nodeId: string) =>
    req<ApiResult>("DELETE", `/api/tree/children/${encodeURIComponent(nodeId)}`),
  backups: (page: number, signal: AbortSignal, reserve = false) =>
    req<BackupPage | { ok: false; error: string }>("GET", `/api/backups?page=${page}${reserve ? "&reserve=1" : ""}`, undefined, signal),
  cleanupBackups: (revision: string, reserve?: boolean) =>
    req<{ ok: true; removed: number } | { ok: false; error: string }>("POST", "/api/backups/cleanup", { revision, reserve }),
  recovery: (project: string, backupId: string) =>
    req<{ ok: boolean; point?: BackupInfo; error?: string }>("POST", "/api/backups/recovery", { project, backupId }),
  rollback: (project: string, backupId: string, confirmation?: string) =>
    req<RollbackResult>("POST", "/api/backups/rollback", { project, backupId, confirmation }),
  tunnelStart: () => req<ApiResult>("POST", "/api/tunnel/start"),
  tunnelStop: () => req<ApiResult>("POST", "/api/tunnel/stop"),
  saveTunnelConfig: (body: { mode: string; publicUrl: string; token?: string }) =>
    req<ApiResult>("POST", "/api/tunnel/config", body),
  saveSettings: (body: Record<string, unknown>) =>
    req<ApiResult>("POST", "/api/settings", body),
  rotateSecret: (kind: "client" | "join" | "admin" | "mcpPath") =>
    req<ApiResult & { kind?: string; value?: string }>("POST", "/api/secrets/rotate", { kind }),
  saveRendezvous: (body: { enabled: boolean; url: string; token?: string }) =>
    req<ApiResult>("POST", "/api/rendezvous", body),
  saveRemoteAlias: (alias: string, address: string | null) =>
    req<ApiResult>("POST", "/api/remote/aliases", { alias, address }),
  saveAllow: (addresses: string[]) =>
    req<ApiResult>("POST", "/api/remote/allow", { addresses })
};
