import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useSeeded, useStatus } from "@/lib/status";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Block, ConfirmDialog, MonoBox, PageHead, SkeletonRows, StatusTag } from "@/components/bits";

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_MAX_RESULT_BYTES = 65536;
const DEFAULT_IDLE_TTL_MS = 1800000;

function formatTime(iso?: string): string {
  if (!iso) return "-";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function formatDialect(dialect?: string): string {
  if (dialect === "cap") return "cap（--cap / host_caps）";
  if (dialect === "preset") return "preset（--preset / coding）";
  return dialect || "未识别";
}

function parsePositiveInt(raw: string, fallback: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

export function DoroPage() {
  const { status, refresh } = useStatus();
  const [binPath, setBinPath] = useState("");
  const [timeoutMs, setTimeoutMs] = useState(String(DEFAULT_TIMEOUT_MS));
  const [maxResultBytes, setMaxResultBytes] = useState(String(DEFAULT_MAX_RESULT_BYTES));
  const [idleTtlMs, setIdleTtlMs] = useState(String(DEFAULT_IDLE_TTL_MS));
  const [modulesDir, setModulesDir] = useState("");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resettingProject, setResettingProject] = useState<string | null>(null);
  const [confirmResetAll, setConfirmResetAll] = useState(false);

  useSeeded(status?.settings, () => {
    const cfg = status?.settings?.doro;
    setBinPath(cfg?.binPath || "");
    setTimeoutMs(String(cfg?.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    setMaxResultBytes(String(cfg?.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES));
    setIdleTtlMs(String(cfg?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
    setModulesDir(cfg?.modulesDir || "");
  });

  if (!status) {
    return (
      <>
        <PageHead title="Doro 引擎" sub="管理本机持久化 Doro 执行引擎状态、运行参数与项目执行窗口。" />
        <SkeletonRows />
      </>
    );
  }

  const probe = status.doro?.probe;
  const workers = status.doro?.workers || [];
  const available = Boolean(probe?.available);

  async function handleProbe() {
    setProbing(true);
    try {
      const res = await api.probeDoro();
      if (res.ok) {
        toast(res.probe?.available ? `已检测到 Doro ${res.probe.version || ""}`.trim() : "未检测到可用的 doro 可执行文件");
      } else {
        toast(res.error || "检测失败");
      }
      await refresh();
    } finally {
      setProbing(false);
    }
  }

  async function handleSave() {
    const parsedTimeout = parsePositiveInt(timeoutMs, DEFAULT_TIMEOUT_MS);
    const parsedMaxBytes = parsePositiveInt(maxResultBytes, DEFAULT_MAX_RESULT_BYTES);
    const parsedIdleTtl = parsePositiveInt(idleTtlMs, DEFAULT_IDLE_TTL_MS);
    if (parsedTimeout === null || parsedMaxBytes === null || parsedIdleTtl === null) {
      toast("超时时间、单次返回上限与空闲回收时长必须为正整数");
      return;
    }
    setSaving(true);
    try {
      const res = await api.saveSettings({
        doro: {
          binPath: binPath.trim(),
          timeoutMs: parsedTimeout,
          maxResultBytes: parsedMaxBytes,
          idleTtlMs: parsedIdleTtl,
          modulesDir: modulesDir.trim()
        }
      });
      if (res.ok) {
        setTimeoutMs(String(parsedTimeout));
        setMaxResultBytes(String(parsedMaxBytes));
        setIdleTtlMs(String(parsedIdleTtl));
        toast("Doro 引擎配置已保存，将在下次调用或重置窗口后生效");
        await refresh();
      } else {
        toast(res.error || "保存失败");
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleReset(project?: string) {
    setResettingProject(project ?? "*");
    try {
      const res = await api.resetDoro(project);
      if (res.ok) {
        toast(
          project
            ? `已重置项目 ${project} 的执行窗口`
            : `已释放全部执行窗口（共 ${res.resetCount ?? workers.length} 个）`
        );
        await refresh();
      } else {
        toast(res.error || "重置失败");
      }
    } finally {
      setResettingProject(null);
    }
  }

  return (
    <>
      <PageHead title="Doro 引擎" sub="管理本机持久化 Doro 执行引擎状态、运行参数与项目执行窗口。" />

      <Block
        title="运行状态"
        sub="通过官方 MCP stdio 协议复用持久化 doro mcp 窗口，为可读写项目提供 run_code 执行能力。"
        side={
          <Button variant="outline" size="sm" disabled={probing} onClick={() => void handleProbe()}>
            {probing ? "检测中…" : "重新检测"}
          </Button>
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <StatusTag variant={available ? "ok" : "err"}>
            {available ? "已就绪" : "未检测到"}
          </StatusTag>
          {probe?.version && <span className="text-muted-foreground font-mono text-xs">{probe.version}</span>}
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] gap-x-6 gap-y-3 text-[13px]">
          <div>
            <div className="text-muted-foreground mb-1 text-xs">可执行文件路径</div>
            <MonoBox title={probe?.bin || ""} className="block">{probe?.bin || "-"}</MonoBox>
          </div>
          <div>
            <div className="text-muted-foreground mb-1 text-xs">版本</div>
            <MonoBox className="block">{probe?.version || "-"}</MonoBox>
          </div>
          <div>
            <div className="text-muted-foreground mb-1 text-xs">CLI 协议</div>
            <MonoBox className="block">{formatDialect(probe?.dialect)}</MonoBox>
          </div>
        </div>
        {probe?.error && (
          <p className="text-destructive m-0 mt-3 text-xs" role="alert">
            检测异常：{probe.error}
          </p>
        )}
      </Block>

      <Block
        title="引擎配置"
        sub="配置变更将在下次调用或重置窗口后生效。"
      >
        <fieldset disabled={saving}>
          <FieldGroup className="gap-3">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-3">
              <Field>
                <FieldLabel htmlFor="doroBinPath">可执行文件路径（可选）</FieldLabel>
                <Input
                  id="doroBinPath"
                  value={binPath}
                  onChange={(e) => setBinPath(e.target.value)}
                  placeholder="留空自动探测 ASTRA_DORO_BIN / PATH / ~/.local/bin/doro"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="doroModulesDir">本地模块目录（可选）</FieldLabel>
                <Input
                  id="doroModulesDir"
                  value={modulesDir}
                  onChange={(e) => setModulesDir(e.target.value)}
                  placeholder="留空不加载额外模块目录"
                />
              </Field>
            </div>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-3">
              <Field>
                <FieldLabel htmlFor="doroTimeoutMs">单次执行超时（ms）</FieldLabel>
                <Input
                  id="doroTimeoutMs"
                  type="number"
                  min={1}
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(e.target.value)}
                  placeholder={String(DEFAULT_TIMEOUT_MS)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="doroMaxBytes">返回结果上限（字节）</FieldLabel>
                <Input
                  id="doroMaxBytes"
                  type="number"
                  min={1}
                  value={maxResultBytes}
                  onChange={(e) => setMaxResultBytes(e.target.value)}
                  placeholder={String(DEFAULT_MAX_RESULT_BYTES)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="doroIdleTtlMs">窗口空闲回收（ms）</FieldLabel>
                <Input
                  id="doroIdleTtlMs"
                  type="number"
                  min={1}
                  value={idleTtlMs}
                  onChange={(e) => setIdleTtlMs(e.target.value)}
                  placeholder={String(DEFAULT_IDLE_TTL_MS)}
                />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled={saving} onClick={() => void handleSave()}>
                {saving ? "保存中…" : "保存配置"}
              </Button>
              <span className="text-muted-foreground text-xs">
                配置变更将在下次调用或重置窗口后生效。
              </span>
            </div>
          </FieldGroup>
        </fieldset>
      </Block>

      <Block
        title="活跃执行窗口"
        sub="每个已授权项目按配置隔离复用独立持久化窗口，闲置超时后自动回收。"
        side={
          <Button
            variant="outline"
            size="sm"
            className="text-destructive"
            disabled={!workers.length || resettingProject !== null}
            onClick={() => setConfirmResetAll(true)}
          >
            全部释放
          </Button>
        }
      >
        {!workers.length ? (
          <Empty className="border-border border border-dashed">
            <EmptyHeader>
              <EmptyTitle>当前没有活跃的执行窗口</EmptyTitle>
              <EmptyDescription>
                当可读写（direct）项目首次执行 run_code 时，将自动拉起对应的持久化 Doro 窗口。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>项目别名</TableHead>
                <TableHead>PID</TableHead>
                <TableHead>协议</TableHead>
                <TableHead>启动时间</TableHead>
                <TableHead>最近活跃</TableHead>
                <TableHead>累计调用</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <AnimatePresence initial={false}>
                {workers.map((w) => (
                  <motion.tr
                    key={w.project}
                    layout
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="border-border border-b transition-colors"
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <strong>{w.project}</strong>
                        <StatusTag variant={w.ready ? "ok" : "warn"}>{w.ready ? "就绪" : "启动中"}</StatusTag>
                      </div>
                    </TableCell>
                    <TableCell><code className="font-mono text-xs">{w.pid ?? "-"}</code></TableCell>
                    <TableCell><code className="font-mono text-xs">{w.dialect || "-"}</code></TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{formatTime(w.startedAt)}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{formatTime(w.lastUsedAt)}</TableCell>
                    <TableCell className="font-display">{w.calls}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={resettingProject !== null}
                        onClick={() => void handleReset(w.project)}
                      >
                        {resettingProject === w.project ? "重置中…" : "重置窗口"}
                      </Button>
                    </TableCell>
                  </motion.tr>
                ))}
              </AnimatePresence>
            </TableBody>
          </Table>
        )}
      </Block>

      <ConfirmDialog
        open={confirmResetAll}
        onOpenChange={setConfirmResetAll}
        title="释放全部执行窗口"
        description={`确定关闭并释放当前全部 ${workers.length} 个活跃 Doro 执行窗口？窗口内的内存变量会被清空，下次调用 run_code 时会自动重建。`}
        confirmText="全部释放"
        onConfirm={() => {
          setConfirmResetAll(false);
          void handleReset();
        }}
      />
    </>
  );
}
