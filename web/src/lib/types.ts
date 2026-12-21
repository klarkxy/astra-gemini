export interface SdkFunction {
  signature?: string;
  description?: string;
}

export interface SdkInfo {
  name: string;
  scope?: string;
  enabled: boolean;
  title?: string;
  category?: string;
  description?: string;
  functions?: Record<string, SdkFunction>;
}

export interface ProjectInfo {
  project: string;
  root?: string;
  mode?: string;
  needsPermissionReview?: boolean;
  description?: string;
  sdks: string[] | "*" | string;
  exists?: boolean;
}

interface RollbackProgress {
  retained?: { path: string; location: string }[];
  processed?: string[];
  remaining?: string[];
  recoveryId?: string;
}

export interface RollbackResult extends RollbackProgress {
  ok: boolean;
  error?: string;
  confirmation?: string;
  conflicts?: {
    path: string;
    expected: string | null;
    current: string | null;
    target: string | null;
  }[];
}

export interface BackupInfo extends RollbackProgress {
  status: "pending" | "completed" | "failed" | "legacy" | "corrupt" | "payload_missing";
  kind: "patch" | "recovery";
  recoverable?: boolean;
  project: string;
  backupId: string;
  createdAt: string;
  files?: string[];
}

export interface BackupPage {
  ok: true;
  backups: BackupInfo[];
  total: number;
  page: number;
  pageSize: number;
  bytes: number;
  eligible: number;
  eligibleBytes: number;
  revision: string;
  blocked: boolean;
  blockedReason: "payload" | "manifest" | null;
}

export interface TunnelStatus {
  running?: boolean;
  mcpUrl?: string;
  publicUrl?: string;
  lastError?: string;
  hasToken?: boolean;
}

export interface UpstreamStatus {
  enabled?: boolean;
  connected?: boolean;
  url?: string;
  lastError?: string;
}

export interface ChildNode {
  nodeId: string;
  online: boolean;
  projects?: string[];
  connectedAt?: string;
}

export interface TreeStatus {
  nodeId?: string;
  upstream?: UpstreamStatus;
  children?: ChildNode[];
  directStats?: { directCalls?: number; relayCalls?: number };
  directTunnels?: unknown[];
}

export interface Settings {
  nodeId?: string;
  publicUrl?: string;
  publicConsole?: boolean;
  mcpPathEnabled?: boolean;
  directEnabled?: boolean;
  advertiseLan?: boolean;
  upstream?: { enabled?: boolean; url?: string; token?: string };
  tunnel?: { mode?: string; publicUrl?: string; hasToken?: boolean };
  [key: string]: unknown;
}

export interface LogEntry {
  time: string;
  event: string;
  detail: string;
}

export interface RemoteStatus {
  address?: string;
  rendezvous?: {
    connected?: boolean;
    configured?: boolean;
    url?: string;
    lastError?: string;
  };
  p2p?: {
    listening?: boolean;
    port?: number;
    error?: string;
    enabled?: boolean;
    upnpEnabled?: boolean;
    candidates?: string[];
    upnp?: { state?: string; externalAddr?: string };
  };
  remotes?: Record<string, string>;
  remoteAllowFrom?: string[];
  channels?: {
    peer: string;
    mode: string;
    direction: string;
    since: string;
    bytesIn: number;
    bytesOut: number;
  }[];
}

export interface EnvItem {
  available: boolean;
  version?: string;
}

export interface StatusResponse {
  ok: boolean;
  error?: string;
  server?: { name: string; version: string };
  localMcpUrl: string;
  localWsUrl: string;
  authMode: string;
  authToken: string;
  joinToken: string;
  hasJoinToken: boolean;
  publicUrl: string;
  publicMcpUrl: string | null;
  mcpPathEnabled: boolean;
  publicGeminiMcpUrl: string | null;
  geminiUnavailableReason: string | null;
  geminiStages: { reachable: boolean; initialized: boolean; discovered: boolean; called: boolean };
  publicConsole: boolean;
  rotatable?: { client?: boolean; join?: boolean; admin?: boolean; mcpPath?: boolean };
  uptimeSec: number;
  settings: Settings;
  projects: ProjectInfo[];
  sdks: SdkInfo[];
  backups: BackupInfo[];
  tunnel: TunnelStatus;
  tree: TreeStatus;
  logs: LogEntry[];
}

export type PageId = "overview" | "connect" | "sdks" | "projects" | "tree" | "backups" | "env";
