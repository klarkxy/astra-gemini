import { httpsAddress } from "../lib/poll";
import { useState } from "react";
import { toast } from "sonner";
import { adminKeyRemembered, api, setAdminKey } from "@/lib/api";
import { useStatus } from "@/lib/status";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Block,
  ConfirmDialog,
  CopyButton,
  FieldRow,
  MaskedValue,
  MonoBox,
  PageHead,
  SkeletonRows
} from "@/components/bits";

const TOKEN_PH = "<客户端 Token>";

type SecretKind = "client" | "join" | "admin" | "mcpPath";

const SECRET_ROWS: { kind: SecretKind; label: string; impact: string }[] = [
  {
    kind: "client",
    label: "客户端 Token",
    impact: "已接入的代码工具与已签发的 OAuth 令牌都会立即失效，需要重新授权或更新 Bearer Token；免 OAuth 路径密钥不受影响。"
  },
  {
    kind: "join",
    label: "加入 Token",
    impact: "已连接的子节点保持连接，新节点入网需使用新 Token。"
  },
  {
    kind: "admin",
    label: "管理密钥",
    impact: "其他浏览器需重新输入管理密钥。"
  },
  {
    kind: "mcpPath",
    label: "免 OAuth 路径密钥",
    impact: "已保存的免 OAuth 私密 URL 会立即失效，需要在客户端中更新地址；标准 /mcp 的 OAuth 2.1 与 Bearer 直连不受影响。"
  }
];

function GeminiAddress({ url }: { url: string }) {
  const [visible, setVisible] = useState(false);
  return (
    <MaskedValue
      visible={visible}
      onToggle={() => setVisible((v) => !v)}
      value={url}
      emptyText=""
      copyMessage="已复制免 OAuth MCP 私密地址"
    />
  );
}

export function ConnectPage() {
  const { status, refresh, error, updatingGemini, updateGemini } = useStatus();
  const [showToken, setShowToken] = useState(false);
  const [rotating, setRotating] = useState<SecretKind | null>(null);

  if (!status) {
    return (
      <>
        <PageHead title="接入客户端" sub="标准 /mcp 原生支持 OAuth 2.1 与 Bearer Token 直连，同时保留免 OAuth 私密路径。" />
        <SkeletonRows />
      </>
    );
  }

  const mcpUrl = status.publicMcpUrl || status.localMcpUrl;
  const claudeCmd = `claude mcp add --transport http astra ${mcpUrl} --header "Authorization: Bearer ${TOKEN_PH}"`;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        astra: {
          url: mcpUrl,
          headers: { Authorization: `Bearer ${TOKEN_PH}` }
        }
      }
    },
    null,
    2
  );
  const { mcpPathEnabled, publicGeminiMcpUrl, geminiUnavailableReason } = status;
  const stages = updatingGemini || error ? null : status.geminiStages;
  const geminiMcpUrl = mcpPathEnabled && stages?.reachable && !geminiUnavailableReason
    ? httpsAddress(publicGeminiMcpUrl) : null;
  const rotatingRow = SECRET_ROWS.find((r) => r.kind === rotating);

  async function doRotate() {
    if (!rotating) return;
    const kind = rotating;
    setRotating(null);
    const res = kind === "mcpPath" ? await updateGemini(() => api.rotateSecret(kind)) : await api.rotateSecret(kind);
    if (!res.ok) {
      toast(res.error || "轮换失败");
      return;
    }
    if (kind === "admin" && typeof res.value === "string" && res.value) {
      setAdminKey(res.value, adminKeyRemembered());
    }
    toast("已轮换并写入密钥文件");
    if (kind !== "mcpPath") void refresh();
  }

  async function saveMcpPathEnabled(enabled: boolean) {
    const res = await updateGemini(() => api.saveSettings({ mcpPathEnabled: enabled }));
    toast(res.ok ? (enabled ? "免 OAuth 密钥路径已启用" : "免 OAuth 密钥路径已关闭") : res.error || "保存失败");
  }

  return (
    <>
      <PageHead title="接入客户端" sub="标准 /mcp 原生支持 OAuth 2.1 与 Bearer Token 直连，同时保留免 OAuth 私密路径。" />

      <Block
        title="标准 MCP 入口（OAuth 2.1 / Bearer 直连）"
        sub="标准 MCP 地址原生支持 OAuth 2.1 发现与授权（Gemini App / Claude 等客户端可直接填写并完成浏览器授权），也支持 Bearer Token 直连。"
      >
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] gap-x-7 gap-y-4">
          <FieldRow label="标准 MCP 地址（OAuth 2.1 与 Bearer 共用）">
            <MonoBox title={mcpUrl}>{mcpUrl}</MonoBox>
            <CopyButton text={mcpUrl} message="已复制标准 MCP 地址" />
          </FieldRow>
          <FieldRow label="客户端 Token（OAuth 授权与 Bearer 凭据）">
            <MaskedValue
              visible={showToken}
              onToggle={() => setShowToken((v) => !v)}
              value={status.authMode === "none" ? undefined : status.authToken}
              emptyText="未开启鉴权 (none)"
              copyMessage="已复制客户端 Token"
            />
          </FieldRow>
        </div>
        <p className="text-muted-foreground mt-4 text-[13px]">
          OAuth 2.1 客户端直接填写上方 MCP 地址，在授权页输入客户端 Token 即可完成接入；Bearer 直连使用请求头{" "}
          <code className="font-mono">Authorization: Bearer {TOKEN_PH}</code>。
        </p>
        <p className="text-muted-foreground mt-2 text-xs">
          暴露工具：<code className="font-mono">list_projects</code>（列出可用项目与权限模式）与{" "}
          <code className="font-mono">run_code</code>（在已授权的可读写项目中通过持久化 Doro 窗口执行代码）。
        </p>
        <div className="mt-4 space-y-4">
          <FieldRow label="Claude Code">
            <MonoBox title={claudeCmd}>{claudeCmd}</MonoBox>
            <CopyButton text={claudeCmd} message="已复制 Claude Code 命令" />
          </FieldRow>
          <div>
            <div className="mb-1.5 flex items-center gap-2">
              <span className="text-muted-foreground text-xs">通用 mcp.json（Cursor 等）</span>
              <CopyButton text={mcpJson} message="已复制 mcp.json" className="h-6 px-2 text-xs" />
            </div>
            <pre className="bg-card border-border m-0 overflow-x-auto rounded-md border px-2.5 py-1.5 font-mono text-xs">
              {mcpJson}
            </pre>
          </div>
        </div>
      </Block>

      <Block title="密钥管理" sub="轮换后立即写入密钥文件并生效；仅当密钥来自密钥文件（非环境变量固定）时可轮换。">
        <div className="space-y-3.5">
          {SECRET_ROWS.map((row) => {
            const rotatable = Boolean(status.rotatable?.[row.kind]);
            return (
              <div key={row.kind} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <strong className="w-28 shrink-0 text-[13px]">{row.label}</strong>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!rotatable || (row.kind === "mcpPath" && updatingGemini)}
                  title={rotatable ? undefined : "由环境变量固定"}
                  onClick={() => setRotating(row.kind)}
                >
                  轮换
                </Button>
                <span className="text-muted-foreground min-w-0 flex-1 text-xs">
                  {rotatable ? row.impact : "由环境变量固定，修改环境变量后重启。"}
                </span>
              </div>
            );
          })}
        </div>
      </Block>

      <Block
        title="免 OAuth 私密路径（兼容备选）"
        sub="推荐优先使用上方标准 /mcp 的 OAuth 2.1；若客户端不便走 OAuth 流程，也可启用高熵私密路径免鉴权接入。"
      >
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <label className="flex cursor-pointer items-center gap-2.5 text-[13px]">
            <Switch disabled={updatingGemini} checked={mcpPathEnabled} onCheckedChange={(v) => void saveMcpPathEnabled(v)} />
            启用免 OAuth 密钥路径
          </label>
          <span className={mcpPathEnabled ? "text-live text-xs" : "text-muted-foreground text-xs"}>
            {mcpPathEnabled ? "已启用" : "已关闭（请求返回 404）"}
          </span>
        </div>
        {geminiMcpUrl ? (
          <>
            <FieldRow label="免 OAuth MCP 地址（Connected Apps / 自定义 MCP 留空 Advanced）">
              <GeminiAddress key={geminiMcpUrl} url={geminiMcpUrl} />
            </FieldRow>
            <p className="text-muted-foreground mt-1.5 text-xs">
              完整 URL 本身就是凭据，不要提交到 issue、日志或公开仓库。
            </p>
          </>
        ) : (
          <p className="text-warn m-0 text-[13px]" role="status">
            {updatingGemini ? "正在更新私密地址…" : error ? "无法刷新接入状态，请检查服务连接。" :
              geminiUnavailableReason || (mcpPathEnabled ? "公网 HTTPS 私密地址尚未通过探测。" : "密钥路径已关闭。")}
          </p>
        )}
        <ul className="mt-4 grid grid-cols-2 gap-2 text-[13px] lg:grid-cols-4">
          {([ ["公网可达", stages?.reachable], ["初始化成功", stages?.initialized],
              ["工具已发现", stages?.discovered], ["工具调用成功", stages?.called] ] as const).map(([label, ok]) => (
            <li key={label} className={ok ? "text-live" : "text-muted-foreground"}>
              {label} · {ok ? "已确认" : "未确认"}
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground mt-2 text-xs">
          这些阶段只反映当前私密地址的探测和请求，无法确认客户端身份。接入后请在新对话中调用 list_projects 或 run_code 核对结果。
        </p>
        <ol className="m-0 mt-4 list-decimal space-y-2.5 pl-5 text-[13px]">
          <li>反向代理需将 /mcp、/mcp/*、/oauth/* 与 /.well-known/* 的 GET、HEAD、POST、DELETE、OPTIONS 转发给 Astra，并在访问日志中隐藏私密路径。</li>
          <li>若 Gemini 不显示 Connected Apps，请使用英文界面、美国出口，并开启 Gemini Apps Activity。</li>
        </ol>
      </Block>

      <ConfirmDialog
        open={rotating !== null}
        onOpenChange={(o) => !o && setRotating(null)}
        title={`轮换${rotatingRow?.label ?? ""}`}
        description={`确定轮换${rotatingRow?.label ?? "该密钥"}？${rotatingRow?.impact ?? ""}`}
        onConfirm={doRotate}
        confirmText="轮换"
      />
    </>
  );
}
