import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { api, type ProjectUpdate } from "@/lib/api";
import { formatDenyList, parseDenyList } from "@/lib/deny";
import { useStatus } from "@/lib/status";
import type { ProjectInfo } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Block, ConfirmDialog, PageHead, SkeletonRows, StatusTag } from "@/components/bits";

function sameList(a: string[] = [], b: string[] = []): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function ProjectsPage() {
  const { status, refresh } = useStatus();
  const [alias, setAlias] = useState("");
  const [root, setRoot] = useState("");
  const [mode, setMode] = useState<"readonly" | "direct">("readonly");
  const [denyInput, setDenyInput] = useState("");
  const [desc, setDesc] = useState("");
  const [editing, setEditing] = useState<ProjectInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

  if (!status) {
    return (
      <>
        <PageHead title="本地项目" sub="登记本机代码文件夹。AI 只能访问这里列出的项目，权限模式与保护路径按项目独立控制。" />
        <SkeletonRows />
      </>
    );
  }

  const projects = status.projects || [];

  function resetForm() {
    setEditing(null);
    setAlias("");
    setRoot("");
    setMode("readonly");
    setDenyInput("");
    setDesc("");
  }

  function fillProject(p: ProjectInfo) {
    setEditing(p);
    setAlias(p.project);
    setRoot(p.root || "");
    setMode(p.mode === "direct" ? "direct" : "readonly");
    setDenyInput(formatDenyList(p.deny || []));
    setDesc(p.description || "");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const project = editing?.project ?? alias.trim();
  const denyList = parseDenyList(denyInput);
  const update: ProjectUpdate = { project, intent: editing ? "update" : "create" };
  const warnings: string[] = [];

  if (!editing || root.trim() !== (editing.root ?? "").trim()) {
    update.root = root.trim();
    if (editing) warnings.push(`将允许访问新目录 ${update.root}`);
  }
  const reviewing = Boolean(editing?.needsPermissionReview);
  if (!editing || reviewing || mode !== (editing.mode ?? "readonly")) {
    update.mode = mode;
    if (editing && editing.mode !== "direct" && mode === "direct") {
      warnings.push(
        "将切换为可读写模式并允许通过 Doro run_code 读写工作区与执行命令。Doro 虽强制启用 --confine-workdir 与敏感路径保护，但 exec 子进程运行在宿主操作系统用户权限下（非 OS 沙箱）"
      );
    }
  }
  if (!editing || !sameList(denyList, editing.deny || [])) {
    update.deny = denyList;
  }
  if (!editing || desc.trim() !== (editing.description ?? "").trim()) {
    update.description = desc.trim();
  }
  if (editing && update.mode !== undefined) {
    update.expectedPermissions = { mode: editing.mode ?? "readonly" };
  }

  const canSave = editing ? Object.keys(update).length > 2 : Boolean(project && root.trim());

  async function save(confirmed = false) {
    if (!project) {
      toast("请填写项目别名");
      return;
    }
    if (!editing && !root.trim()) {
      toast("请填写本地文件夹路径");
      return;
    }
    if (projects.some((p) => p.project === project) !== Boolean(editing)) {
      toast(editing ? "项目已移除，请重新选择" : "项目别名已存在，请从列表编辑");
      return;
    }
    if (warnings.length && !confirmed) {
      setConfirming(true);
      return;
    }
    setSaving(true);
    try {
      const res = await api.saveProject(update);
      if (res.ok) {
        toast(`项目 ${project} 已保存`);
        resetForm();
        await refresh();
      } else {
        toast(res.error || "保存失败");
      }
    } finally {
      setSaving(false);
    }
  }

  async function doRemove(id: string) {
    const res = await api.removeProject(id);
    if (res.ok) {
      if (editing?.project === id) resetForm();
      toast(`已移除 ${id}`);
      void refresh();
    } else {
      toast(res.error || "移除失败");
    }
  }

  return (
    <>
      <PageHead title="本地项目" sub="登记本机代码文件夹。AI 只能访问这里列出的项目，权限模式与保护路径按项目独立控制。" />

      <Block title={editing ? `编辑项目 ${project}` : "添加本地项目"}>
        <fieldset disabled={saving}>
          <FieldGroup className="gap-3">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-3">
              <Field>
                <FieldLabel htmlFor="pAlias">项目别名</FieldLabel>
                <Input id="pAlias" readOnly={!!editing} value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="my-app（英文、数字、-、_）" />
              </Field>
              <Field>
                <FieldLabel htmlFor="pRoot">本地文件夹路径</FieldLabel>
                <Input id="pRoot" value={root} onChange={(e) => setRoot(e.target.value)} placeholder="/path/to/my-app" />
              </Field>
              <Field>
                <FieldLabel>权限模式</FieldLabel>
                <Select value={mode} onValueChange={(v) => setMode(v === "direct" ? "direct" : "readonly")}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="readonly">只读（禁止 run_code）</SelectItem>
                      <SelectItem value="direct">可读写（允许 Doro run_code）</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="pDesc">备注（可选）</FieldLabel>
                <Input id="pDesc" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="简单记一下这是什么项目" />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="pDeny">额外保护路径 deny（可选，每行一条）</FieldLabel>
              <textarea
                id="pDeny"
                rows={3}
                value={denyInput}
                onChange={(e) => setDenyInput(e.target.value)}
                placeholder={"每行一条保护路径（如 docs/{a,b}/**），支持含逗号的 glob 模式\n（.env / *.pem / *.key 等敏感凭据默认已保护）"}
                className="border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 dark:bg-input/30 flex min-h-20 w-full min-w-0 rounded-md border bg-transparent px-3 py-2 text-base shadow-xs transition-[color,box-shadow] outline-none selection:bg-primary selection:text-primary-foreground focus-visible:ring-[3px] disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
              />
            </Field>
            <p className="text-muted-foreground m-0 text-xs">
              只读（readonly）仅允许在 list_projects 中可见，拒绝 run_code 调用；可读写（direct）允许通过持久化 Doro 窗口读写工作区与执行命令。
              Doro 虽强制启用 --confine-workdir 与敏感路径保护，但 exec 子进程运行在宿主操作系统用户权限下（非 OS 沙箱）。连接上游后，上游节点也能按此权限调用项目。
            </p>
            {reviewing && <p role="alert" className="text-warn m-0 text-sm">历史配置缺少权限声明，请复核权限模式后确认保存。</p>}
            <div className="flex gap-2">
              <Button disabled={!canSave} onClick={() => void save()}>
                {reviewing ? "确认并保存权限" : "保存项目（立即生效）"}
              </Button>
              {editing && <Button variant="outline" onClick={resetForm}>取消编辑</Button>}
            </div>
          </FieldGroup>
        </fieldset>
      </Block>

      <Block title="项目列表">
        {!projects.length ? (
          <Empty className="border-border border border-dashed">
            <EmptyHeader>
              <EmptyTitle>还没有添加本地项目</EmptyTitle>
              <EmptyDescription>请在上方表单添加本地代码文件夹。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>项目别名</TableHead>
                <TableHead>本地路径</TableHead>
                <TableHead>权限模式</TableHead>
                <TableHead>额外保护路径</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <AnimatePresence initial={false}>
                {projects.map((p) => (
                  <motion.tr
                    key={p.project}
                    layout
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="border-border border-b transition-colors"
                  >
                    <TableCell>
                      <strong>{p.project}</strong>
                      {p.description && <div className="text-muted-foreground mt-0.5 text-xs">{p.description}</div>}
                    </TableCell>
                    <TableCell>
                      <code className="font-mono text-xs">{p.root || ""}</code>{" "}
                      {p.exists ? <StatusTag variant="ok">存在</StatusTag> : <StatusTag variant="err">路径不存在</StatusTag>}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusTag variant={p.mode !== "direct" ? "warn" : "ok"}>
                          {p.mode !== "direct" ? "只读" : "可读写 (Doro)"}
                        </StatusTag>
                        {p.needsPermissionReview && <StatusTag variant="warn">权限待复核</StatusTag>}
                      </div>
                    </TableCell>
                    <TableCell>
                      {p.deny && p.deny.length ? (
                        <div className="flex flex-col gap-0.5">
                          {p.deny.map((rule, idx) => (
                            <code key={`${idx}:${rule}`} className="font-mono text-xs">{rule}</code>
                          ))}
                        </div>
                      ) : (
                        <code className="font-mono text-xs">默认规则</code>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Button variant="outline" size="sm" disabled={saving} onClick={() => fillProject(p)}>编辑</Button>{" "}
                      <Button variant="outline" size="sm" className="text-destructive" disabled={saving} onClick={() => setRemoveTarget(p.project)}>移除</Button>
                    </TableCell>
                  </motion.tr>
                ))}
              </AnimatePresence>
            </TableBody>
          </Table>
        )}
      </Block>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`确认扩大项目 ${project} 的访问范围？`}
        description={`${warnings.join("。")}。`}
        confirmText="确认授权并保存"
        onConfirm={() => void save(true)}
      />
      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(o) => !o && setRemoveTarget(null)}
        title="移除项目"
        description={`确定从列表移除项目 "${removeTarget}"？（不会删除硬盘上的文件）`}
        onConfirm={() => {
          if (removeTarget) void doRemove(removeTarget);
          setRemoveTarget(null);
        }}
      />
    </>
  );
}
