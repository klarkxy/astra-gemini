import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { api, type ProjectUpdate } from "@/lib/api";
import { useStatus } from "@/lib/status";
import type { ProjectInfo } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel, FieldSet, FieldLegend } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Block, ConfirmDialog, PageHead, SkeletonRows, StatusTag } from "@/components/bits";

function readonlySdks(grants: string[] | string = ["fs_read"]) {
  return grants === "*" || (Array.isArray(grants) && grants.includes("fs_read")) ? ["fs_read"] : [];
}

function projectSdks(p: ProjectInfo) {
  return p.mode === "direct" ? p.sdks : readonlySdks(p.sdks);
}

function formatSdks(grants: ProjectInfo["sdks"]) {
  return Array.isArray(grants) ? grants.join(", ") || "无授权" : grants;
}

export function ProjectsPage() {
  const { status, refresh } = useStatus();
  const [alias, setAlias] = useState("");
  const [root, setRoot] = useState("");
  const [mode, setMode] = useState("readonly");
  const [desc, setDesc] = useState("");
  const [editing, setEditing] = useState<ProjectInfo | null>(null);
  const [checked, setChecked] = useState(() => new Set(readonlySdks()));
  const [wildcard, setWildcard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);

  function selectMode(next: string) {
    if (next === "readonly") {
      setChecked(new Set(readonlySdks(wildcard ? "*" : [...checked])));
      setWildcard(false);
    }
    setMode(next);
  }

  if (!status) {
    return (
      <>
        <PageHead title="本地项目" sub="登记本机代码文件夹。AI 只能访问这里列出的项目，权限与可用 SDK 逐项控制。" />
        <SkeletonRows />
      </>
    );
  }

  const sdks = status.sdks || [];
  const projects = status.projects || [];

  function resetForm() {
    setEditing(null);
    setWildcard(false);
    setAlias("");
    setRoot("");
    setMode("readonly");
    setDesc("");
    setChecked(new Set(readonlySdks()));
  }

  function fillProject(p: ProjectInfo) {
    setEditing(p);
    setAlias(p.project);
    setRoot(p.root || "");
    setMode(p.mode || "readonly");
    setDesc(p.description || "");
    const grants = projectSdks(p);
    setWildcard(grants === "*");
    setChecked(new Set(grants === "*" ? sdks.map((s) => s.name) : grants));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const project = editing?.project ?? alias.trim();
  const update: ProjectUpdate = { project, intent: editing ? "update" : "create" };
  const warnings: string[] = [];
  if (!editing || root.trim() !== (editing.root ?? "").trim()) {
    update.root = root.trim();
    if (editing) warnings.push(`将允许访问新目录 ${update.root}`);
  }
  const reviewing = editing?.needsPermissionReview;
  if (!editing || reviewing || mode !== (editing.mode ?? "readonly")) {
    update.mode = mode;
    if (editing && editing.mode !== "direct" && mode === "direct") warnings.push("将允许写入文件和执行脚本");
  }
  if (!editing || desc.trim() !== (editing.description ?? "").trim()) update.description = desc.trim();
  const previous = editing && projectSdks(editing);
  const original = new Set(Array.isArray(previous) ? previous : []);
  if (wildcard) {
    if (reviewing || previous !== "*") {
      update.sdks = "*";
      if (previous !== "*") warnings.push("将授权所有当前和未来的 SDK");
    }
  } else {
    const added = [...checked].filter((name) => !original.has(name));
    if (!editing || reviewing || mode !== editing.mode || previous === "*" || added.length || checked.size !== original.size) {
      update.sdks = [...checked];
      if (editing && previous !== "*" && added.length) warnings.push(`将新增授权 ${added.join(", ")}`);
    }
  }

  if (editing && (update.mode !== undefined || update.sdks !== undefined)) {
    update.expectedPermissions = { mode: editing.mode ?? "readonly", sdks: editing.sdks };
  }
  const sdkNames = new Set(sdks.map(s => s.name));
  if (Array.isArray(previous)) for (const name of previous) sdkNames.add(name);

  async function save(confirmed = false) {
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
      refresh();
    }
  }

  return (
    <>
      <PageHead title="本地项目" sub="登记本机代码文件夹。AI 只能访问这里列出的项目，权限与可用 SDK 逐项控制。" />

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
                <Input id="pRoot" value={root} onChange={(e) => setRoot(e.target.value)} placeholder="H:\Code\my-app" />
              </Field>
              <Field>
                <FieldLabel>权限模式</FieldLabel>
                <Select value={mode} onValueChange={selectMode}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="direct">可写 + 自动备份</SelectItem>
                      <SelectItem value="readonly">只读（禁止写入和执行脚本）</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="pDesc">备注（可选）</FieldLabel>
                <Input id="pDesc" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="简单记一下这是什么项目" />
              </Field>
            </div>
            <FieldSet>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLegend className="text-muted-foreground mb-0 text-xs font-normal">该项目允许调用的 SDK</FieldLegend>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => selectMode("readonly")}
                >
                  严格只读预设
                </Button>
              </div>
              <p className="text-muted-foreground text-xs">
                只读模式仅允许查看 fs_read 描述和读取文件，禁止补丁写入和所有脚本。取消全部勾选后不授权任何 SDK。
                可写模式允许修改文件和执行脚本。验证命令可能运行项目代码，授权 http 可向外部服务发送数据。
                连接上游后，上游节点也能按这些权限调用项目。
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                <label className="flex cursor-pointer items-center gap-1.5 text-[13px]">
                  <Checkbox
                    disabled={mode === "readonly"}
                    checked={wildcard}
                    onCheckedChange={(c) => setWildcard(c === true)}
                  />
                  全部 SDK（含未来新增）
                </label>
                {[...sdkNames].map((name) => (
                  <label key={name} className="flex cursor-pointer items-center gap-1.5 text-[13px]">
                    <Checkbox
                      disabled={wildcard || (mode === "readonly" && name !== "fs_read")}
                      checked={wildcard || checked.has(name)}
                      onCheckedChange={(c) => {
                        setChecked((prev) => {
                          const next = new Set(prev);
                          if (c) next.add(name);
                          else next.delete(name);
                          return next;
                        });
                      }}
                    />
                    {name}
                  </label>
                ))}
              </div>
            </FieldSet>
            {reviewing && <p role="alert" className="text-sm">历史配置缺少权限声明，请复核权限模式和 SDK 后确认保存。</p>}
            <div className="flex gap-2">
              <Button disabled={Object.keys(update).length === 2} onClick={() => void save()}>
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
                <TableHead>权限</TableHead>
                <TableHead>允许的 SDK</TableHead>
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
                      <StatusTag variant={p.mode !== "direct" ? "warn" : "ok"}>
                        {p.mode !== "direct" ? "只读" : "可写+备份"}
                      </StatusTag>
                      {p.needsPermissionReview && <StatusTag variant="warn">权限待复核</StatusTag>}
                    </TableCell>
                    <TableCell>
                      <code className="font-mono text-xs">{formatSdks(projectSdks(p))}</code>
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
        description={warnings.join("。")}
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
