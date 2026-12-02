import { CopyBlock } from "@/components/CopyBlock";
import { useStudentMe } from "@/features/auth/student-auth";
import { UI_COPY } from "@/lib/copy";
import { buildMcpServersConfig, learnerMcpEndpoint } from "@/lib/mcp-config";

/**
 * 连接卡直接给出可用配置；历史哈希没有可恢复的密钥，不伪造占位凭据。
 * 协议级技术参数统一收折在底部 `<details>` 排障详情内。
 */
export function McpConnectionDetails({ token }: { token: string | null }) {
  const accountKind = useStudentMe().data?.accountKind ?? "class";
  const personal = accountKind === "personal";
  const { url: endpoint, serverKey } = learnerMcpEndpoint(
    window.location.origin,
    accountKind,
  );
  return (
    <div className="min-w-0 space-y-3">
      {token !== null ? (
        <>
          <CopyBlock
            label="完整 MCP 配置"
            text={buildMcpServersConfig({
              serverKey,
              serverUrl: endpoint,
              token,
            })}
            ariaLabel="复制完整 MCP 配置 JSON"
          />
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            将上方完整配置直接粘贴到支持 MCP 的桌面 AI
            软件即可；若软件要求分开填写，可使用下方连接凭证与连接地址。
          </p>
        </>
      ) : (
        <p className="rounded-xl border border-[var(--border-hairline)] bg-muted/40 p-4 text-[13px] leading-relaxed text-muted-foreground">
          此连接尚无可查看的明文 Token。旧连接仍可使用；如需复制完整配置，请重新生成一次
          Token 并同步更新桌面软件配置。
        </p>
      )}
      {token !== null && (
        <CopyBlock label="连接凭证（Token）" text={token} ariaLabel="复制 Token" />
      )}
      <CopyBlock
        label={UI_COPY.aiCompanion.mcpAddressLabel}
        text={endpoint}
        ariaLabel="复制端点"
      />
      <details className="group rounded-xl border border-[var(--border-hairline)] bg-card px-4 shadow-[var(--card-shadow)]">
        <summary className="cursor-pointer py-3 text-xs font-semibold text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          {UI_COPY.aiCompanion.mcpAdvancedSummary}
        </summary>
        <div className="space-y-2.5 pb-3.5 text-xs leading-relaxed text-muted-foreground">
          <p>技术协议参数：Bearer Token 鉴权 · Streamable HTTP 传输</p>
          {personal && (
            <p>
              个人账号共用同一枚连接凭证：AI
              既能帮你导入与整理学习资料、查看自己的作答与复习记录，也能配合做伴学答疑；不包含班级管理类操作。
            </p>
          )}
        </div>
      </details>
    </div>
  );
}
