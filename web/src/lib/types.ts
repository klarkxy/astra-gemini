export interface DoroProbe {
  available: boolean;
  bin: string;
  version: string;
  dialect: "cap" | "preset" | "unknown";
  error?: string;
}

export interface DoroWorkerInfo {
  project: string;
  pid: number | null;
  dialect: string;
  startedAt: string;
  lastUsedAt: string;
  calls: number;
  ready: boolean;
}

export interface DoroStatus {
  probe: DoroProbe;
  workers: DoroWorkerInfo[];
}

export interface DoroSettings {
  binPath?: string;
  timeoutMs?: number;
  maxResultBytes?: number;
  idleTtlMs?: number;
  modulesDir?: string;
}

export interface ProjectInfo {
  project: string;
  root?: string;
  mode: "readonly" | "direct";
  needsPermissionReview?: boolean;
  deny?: string[];
  description?: string;
  exists?: boolean;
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
  doro?: DoroSettings;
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
  bin?: string;
  dialect?: string;
  error?: string;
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
  doro?: DoroStatus;
  tunnel: TunnelStatus;
  tree: TreeStatus;
  logs: LogEntry[];
}

export type PageId = "overview" | "connect" | "doro" | "projects" | "tree" | "env";
