import { pollStatus } from "./poll";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type ApiResult } from "./api";
import type { PageId, RemoteStatus, StatusResponse } from "./types";

interface StatusCtx {
  status: StatusResponse | null;
  remote: RemoteStatus | null;
  error: string | null;
  locked: boolean;
  refresh: () => Promise<void>;
  updatingGemini: boolean;
  updateGemini: (save: () => Promise<ApiResult>) => Promise<ApiResult>;
}

const Ctx = createContext<StatusCtx | null>(null);

export function StatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);

  const [updatingGemini, setUpdatingGemini] = useState(false);
  const saves = useRef(0);
  const request = useRef(0);
  const active = useRef(false);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    active.current = true;
    const s = await pollStatus(api, r => {
      if (id === request.current && r?.address) setRemote(r);
    });
    if (id !== request.current) return;
    active.current = false;
    if (!saves.current) setUpdatingGemini(false);
    const code = (s as (StatusResponse & { code?: string }) | null)?.code;
    if (code === "admin_auth_required" || code === "admin_locked") {
      setLocked(true);
      setError(s?.error || "需要管理密钥");
    } else if (s?.ok) {
      setStatus(s);
      setError(null);
      setLocked(false);
    } else {
      setError(s?.error || "状态获取失败");
    }
  }, []);

  async function updateGemini(save: () => Promise<ApiResult>) {
    saves.current++;
    setUpdatingGemini(true);
    try {
      return await save();
    } finally {
      saves.current--;
      void refresh();
    }
  }

  useEffect(() => {
    void refresh();
    const iv = window.setInterval(() => {
      if (!document.hidden && !active.current) void refresh();
    }, 5000);
    const onVis = () => {
      if (!document.hidden) {
        setUpdatingGemini(true);
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(iv);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh]);

  return <Ctx.Provider value={{ status, remote, error, locked, refresh, updatingGemini, updateGemini }}>{children}</Ctx.Provider>;
}

export function useStatus(): StatusCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useStatus must be used inside StatusProvider");
  return c;
}

const PAGES: PageId[] = ["overview", "connect", "sdks", "projects", "tree", "backups", "env"];

export function pageFromHash(hash: string): PageId {
  const h = hash.replace(/^#/, "");
  return (PAGES as string[]).includes(h) ? (h as PageId) : "overview";
}

/** Seed a form once when source data first arrives (mirrors the old *FormInitialized flags). */
export function useSeeded(source: unknown, seed: () => void) {
  const done = useRef(false);
  useEffect(() => {
    if (!done.current && source) {
      seed();
      done.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);
}
