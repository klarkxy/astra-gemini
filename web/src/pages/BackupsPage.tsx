import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useStatus } from "@/lib/status";
import type { BackupInfo, RollbackResult } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Block, PageHead, SkeletonRows } from "@/components/bits";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle
} from "@/components/ui/alert-dialog";

const labels = { pending: "处理中", completed: "已完成", failed: "失败", legacy: "旧版", corrupt: "已损坏" };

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

export function BackupsPage() {
  const { status, refresh } = useStatus();
  const [dialog, setDialog] = useState<Restore | null>(null);
  const [saved, setSaved] = useState<{ project: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const backups = status?.backups || [];
  const result = dialog?.result;
  const conflicts = result?.conflicts;
  const confirmation = conflicts?.length ? result?.confirmation : undefined;
  const head = <PageHead title="备份回滚" sub="仅还原 apply_patch 涉及的目标文件，无法撤销脚本执行产生的副作用。" />;
  if (!status) return <>{head}<SkeletonRows /></>;

  const writable = new Set(status.projects.filter(p => p.mode === "direct").map(p => p.project));
  if (dialog && !writable.has(dialog.backup.project)) setDialog(null);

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
        {!backups.length ? (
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
                      <div>{b.kind === "recovery" ? "恢复点" : "补丁备份"} · {labels[b.status] || "未知"}{b.recoverable && " · 可确认恢复底稿"}</div>
                      <code className="text-xs">{b.backupId}</code>
                    </TableCell>
                    <TableCell className="max-w-sm whitespace-normal break-all">
                      <code className="font-mono text-xs">{b.files?.join("、")}</code>
                      <Progress {...b} />
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col items-start gap-2">
                        <Button variant="outline" size="sm" className="text-destructive"
                          disabled={busy || !writable.has(b.project) || (b.status !== "completed" && !b.recoverable)} onClick={() => setDialog({ backup: b })}>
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
      </Block>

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
              <Button variant="destructive" disabled={busy || (dialog.backup.status !== "completed" && !dialog.backup.recoverable)}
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
