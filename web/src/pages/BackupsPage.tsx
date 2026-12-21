import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useStatus } from "@/lib/status";
import type { BackupInfo, BackupPage, RollbackResult } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Block, PageHead, SkeletonRows } from "@/components/bits";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle
} from "@/components/ui/alert-dialog";

const labels = { pending: "处理中", completed: "已完成", failed: "失败", legacy: "旧版", corrupt: "已损坏", payload_missing: "底稿缺失" };

function canRestore(b: BackupInfo) {
  return b.status === "completed" || (b.status !== "payload_missing" && !!b.recoverable);
}

type Restore = { backup: BackupInfo; result?: RollbackResult };

function Progress({ processed, remaining, retained }: Pick<BackupInfo, "processed" | "remaining" | "retained">) {
  if (!processed && !remaining && !retained?.length) return null;
  return (
    <div className="text-xs whitespace-normal break-all">
      {processed && <p>已处理：{processed.join("、") || "无"}</p>}
      {remaining && <p>未处理：{remaining.join("、") || "无"}</p>}
      {retained?.map(r => <p key={r.location}>原文件保留位置（含后续句柄写入）：{r.path} · {r.location}</p>)}
    </div>
  );
}

function size(bytes: number) {
  return bytes < 1048576 ? bytes.toLocaleString() + " B" : (bytes / 1048576).toFixed(1) + " MiB";
}

export function BackupsPage() {
  const { status, refresh } = useStatus();
  const [dialog, setDialog] = useState<Restore | null>(null);
  const [saved, setSaved] = useState<{ project: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [listing, setListing] = useState<BackupPage | null>(null);
  const [reserve, setReserve] = useState(false);
  const [reload, setReload] = useState(0);
  const [cleanup, setCleanup] = useState<(BackupPage & { reserve: boolean }) | null>(null);
  const [error, setError] = useState("");
  const summary = status && JSON.stringify(status.backups);
  useEffect(() => {
    if (summary === null || busy) return;
    const controller = new AbortController();
    void api.backups(page, controller.signal, reserve).then(res => {
      if (controller.signal.aborted) return;
      setListing(res.ok ? res : null);
      setError(res.ok ? "" : res.error || "备份列表加载失败");
      if (res.ok && res.page !== page) setPage(res.page);
    });
    return () => controller.abort();
  }, [summary, page, busy, reserve, reload]);
  const backups = listing?.backups || [];
  const result = dialog?.result;
  const conflicts = result?.conflicts;
  const confirmation = conflicts?.length ? result?.confirmation : undefined;
  const head = <PageHead title="备份回滚" sub="仅还原 apply_patch 涉及的目标文件，无法撤销脚本执行产生的副作用。" />;
  if (!status) return <>{head}<SkeletonRows /></>;

  const writable = new Set(status.projects.filter(p => p.mode === "direct").map(p => p.project));
  if (dialog && !writable.has(dialog.backup.project)) setDialog(null);

  async function clean(snapshot: BackupPage & { reserve: boolean }) {
    setCleanup(null);
    setBusy(true);
    try {
      const res = await api.cleanupBackups(snapshot.revision, snapshot.reserve || undefined);
      if (res.ok) toast.success(`已清理 ${res.removed} 份备份`);
      else toast.error(res.error || "清理失败，请核对最新列表后重试");
      setListing(null);
      setReserve(false);
      setPage(1);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function restore(b: BackupInfo) {
    setDialog(null);
    if (!writable.has(b.project)) return;
    setSaved(null);
    setBusy(true);
    try {
      const res = await api.rollback(b.project, b.backupId, confirmation);
      if (!res.ok) setDialog({ backup: b, result: res });
      else if (res.recoveryId) setSaved({ project: b.project, id: res.recoveryId });
      else toast("文件已是目标状态");
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  function recoveryButton(project: string, id?: string) {
    if (!id || !writable.has(project)) return null;
    return (
      <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const res = await api.recovery(project, id);
          if (res.ok && res.point) setDialog({ backup: res.point });
          else toast.error(res.error || "无法打开恢复点");
        } finally {
          setBusy(false);
        }
      }}>
        还原恢复点 {id}
      </Button>
    );
  }

  return (
    <>
      {head}
      {saved && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm break-all">
          已还原 {saved.project} 的目标文件。还原前的内容已保存到本次恢复点。
          {recoveryButton(saved.project, saved.id)}
        </div>
      )}
      <Block>
        <div className="space-y-2 text-sm">
          <p>全局保留目标为 200 份、1 GiB、30 天。仅在确认后从最旧的备份开始清理。达到 200 份或 960 MiB 时，建议为下次写入预留空间。</p>
          <p className="text-muted-foreground">按备份清单所在目录内普通文件的逻辑字节数统计。普通补丁单文件上限 64 MiB，写入后需留出 64 MiB 可用空间。</p>
          <p className="text-muted-foreground">每个项目身份的最近有效恢复点、未完成事务和恢复中的记录均受保护。已终止且未开始写入项目的准备记录可清理。</p>
          <p>若常规清理后空间仍不足，可预览扩展清理。它会永久删除所有项目中未受保护的历史，包括最近的备份。</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy || !!listing?.blocked && !reserve} onClick={() => {
              setListing(null);
              setError("");
              setReserve(!reserve);
            }}>{reserve ? "返回常规清理" : "预览扩展清理"}</Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setReload(n => n + 1)}>刷新列表</Button>
          </div>
          {listing && (
            <div className="flex flex-wrap items-center gap-3">
              <strong>共 {listing.total} 份 · {size(listing.bytes)}</strong>
              {listing.blocked ? (
                <span role="alert" className="text-destructive">{listing.blockedReason === "payload" ? "底稿缺失或校验失败，已暂停清理。请从完整副本恢复 files/ 底稿后刷新。" : "清单损坏，已暂停清理。请保留原件，从完整副本恢复清单后刷新。"}</span>
              ) : (
                <span>{reserve ? "扩展清理" : "常规清理"}可清理 {listing.eligible} 份 · {size(listing.eligibleBytes)}</span>
              )}
              <Button variant="outline" size="sm" className="text-destructive"
                disabled={busy || listing.blocked || !listing.eligible} onClick={() => setCleanup({ ...listing, reserve })}>
                {reserve ? "清理全部非保护历史" : "清理超限备份"}
              </Button>
            </div>
          )}
        </div>
      </Block>
      <Block>
        {error ? (
          <div role="alert">{error}</div>
        ) : !listing ? <SkeletonRows /> : !backups.length ? (
          <Empty className="border-border border border-dashed">
            <EmptyHeader>
              <EmptyTitle>还没有自动备份记录</EmptyTitle>
              <EmptyDescription>使用 apply_patch 修改文件后，备份会显示在这里。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                <TableHead>项目</TableHead>
                <TableHead>目标文件</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <AnimatePresence initial={false}>
                {backups.map((b) => (
                  <motion.tr
                    key={JSON.stringify([b.project, b.backupId])}
                    layout
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="border-border border-b transition-colors"
                  >
                    <TableCell>{String(b.createdAt || "").replace("T", " ").slice(0, 19)}</TableCell>
                    <TableCell>
                      <strong>{b.project}</strong>
                      <div>{b.kind === "recovery" ? "恢复点" : "补丁备份"} · {labels[b.status] || "未知"}{b.recoverable && canRestore(b) && " · 可确认恢复底稿"}</div>
                      <code className="text-xs">{b.backupId}</code>
                    </TableCell>
                    <TableCell className="max-w-sm whitespace-normal break-all">
                      <code className="font-mono text-xs">{b.files?.join("、")}</code>
                      <Progress {...b} />
                      {b.status === "corrupt" && <p className="text-destructive text-xs">清单损坏，请保留原件并使用其他有效恢复点。</p>}
                      {b.status === "payload_missing" && <p className="text-destructive text-xs">请从完整副本恢复 files/ 底稿后再还原。</p>}
                      {b.recoverable && canRestore(b) && <p className="text-xs">写入中断。请核对目标文件，再选择还原以恢复修改前的内容。</p>}
                      {b.status === "failed" && !b.recoverable && <p className="text-xs">请检查磁盘空间和文件权限，再选择可用恢复点。</p>}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col items-start gap-2">
                        <Button variant="outline" size="sm" className="text-destructive"
                          disabled={busy || !writable.has(b.project) || !canRestore(b)} onClick={() => setDialog({ backup: b })}>
                          {b.remaining?.length && b.status === "completed" ? "重试还原" : "还原"}
                        </Button>
                        {!writable.has(b.project) && <p className="text-muted-foreground text-xs">仅可写项目能还原。请在本地项目中检查授权。</p>}
                        {recoveryButton(b.project, b.recoveryId)}
                      </div>
                    </TableCell>
                  </motion.tr>
                ))}
              </AnimatePresence>
            </TableBody>
          </Table>
        )}
        {listing && listing.total > listing.pageSize && (
          <div className="flex items-center justify-end gap-3 text-sm">
            <Button size="sm" variant="outline" disabled={busy || page !== listing.page || page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
            第 {listing.page} / {Math.ceil(listing.total / listing.pageSize)} 页
            <Button size="sm" variant="outline" disabled={busy || page !== listing.page || page * listing.pageSize >= listing.total} onClick={() => setPage(page + 1)}>下一页</Button>
          </div>
        )}
      </Block>

      <AlertDialog open={!!cleanup} onOpenChange={open => !open && setCleanup(null)}>
        {cleanup && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{cleanup.reserve ? "确认删除全部非保护历史？" : "确认清理超限备份？"}</AlertDialogTitle>
              <AlertDialogDescription>
                {cleanup.reserve && "扩展清理会保留受保护的恢复点，但会删除其余历史，包括最近的备份。"}
                将从所有项目的全部页面永久删除 {cleanup.eligible} 份备份（{size(cleanup.eligibleBytes)}），从最旧的开始。项目文件保持原样。此操作无法撤销。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <Button variant="destructive" disabled={busy} onClick={() => void clean(cleanup)}>确认删除</Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>

      <AlertDialog open={!!dialog} onOpenChange={open => !open && setDialog(null)}>
        {dialog && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {conflicts?.length ? "文件冲突，整批还原已中止" : result ? "还原失败" : "确认还原"}
              </AlertDialogTitle>
              <AlertDialogDescription className="break-all">
                {dialog.backup.project} · {dialog.backup.backupId}
                <br />
                {result?.error || (!result && "还原下列文件？如有冲突，整批操作会中止。")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="max-h-[45vh] space-y-3 overflow-auto text-sm break-all">
              <p>整批目标：{dialog.backup.files?.join("、")}</p>
              {conflicts?.map(c => (
                <div key={c.path} className="border-t pt-2">
                  <strong>{c.path}</strong>
                  <p>预期：<code>{c.expected ?? "不存在"}</code></p>
                  <p>当前：<code>{c.current ?? "不存在"}</code></p>
                  <p>还原后：<code>{c.target ?? "不存在"}</code></p>
                </div>
              ))}
              <Progress {...(result || dialog.backup)} />
              {recoveryButton(dialog.backup.project, result?.recoveryId)}
            </div>
            {confirmation && <p className="text-destructive text-sm">继续会先保存当前文件为恢复点，再按备份覆盖整批目标，包括删除备份中不存在的文件。</p>}
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <Button variant="destructive" disabled={busy || !canRestore(dialog.backup)}
                onClick={() => void restore(dialog.backup)}>
                {confirmation ? "保存恢复点并覆盖整批" : result ? "重新检查并重试" : "确认还原"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </>
  );
}
