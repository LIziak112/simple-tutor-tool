import { useQuery } from "@tanstack/react-query";
import {
  BookOpenCheck,
  CheckCircle2,
  Loader2,
  PlugZap,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { CopyBlock } from "@/components/CopyBlock";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Button, buttonVariants } from "@/components/ui/button";
import { PersonalViewButton } from "@/features/auth/PersonalViewButton";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiTokenSection } from "@/features/teacher-settings/ApiTokenSection";
import { useApiToken } from "@/features/teacher-settings/api-token-queries";
import { buildMcpServersConfig } from "@/lib/mcp-config";

const TOKEN_PLACEHOLDER = "<你的API_TOKEN>";

export function ConnectPage() {
  const me = useTeacherMe();
  if (me.data?.accountKind === "personal") {
    return <PersonalConnectNotice />;
  }
  return <ClassConnectPage />;
}

function PersonalConnectNotice() {
  const routes = usePortalRoutes();

  return (
    <PageShellContainer as="section" width="reading" className="gap-5">
      <PageHeader
        icon={PlugZap}
        title="连接 AI"
        description="个人账号只有一枚 AI 连接 Token，在学习视角的「AI 伴学」里生成与管理；同一枚 Token 既能让 AI 帮你导入整理资料、查看自己的学情，也能做 AI 伴学任务。"
      />
      <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
        <PersonalViewButton
          from="teacher"
          to={routes.learning("settings/ai")}
          className={buttonVariants({
            className: "h-9 max-md:min-h-11 pointer-coarse:min-h-11",
          })}
        >
          <BookOpenCheck aria-hidden />
          去学习视角管理 AI 连接
        </PersonalViewButton>
      </div>
    </PageShellContainer>
  );
}

function ClassConnectPage() {
  const { fetchPublicConfig } = usePortalClients();

  const configQuery = useQuery({
    queryKey: ["public-config"],
    queryFn: fetchPublicConfig,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const tokenQuery = useApiToken();
  const [client, setClient] = useState("generic");
  const serverUrl = configQuery.data
    ? `${configQuery.data.publicUrl}/mcp`
    : null;
  const token = tokenQuery.data?.token ?? null;

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={PlugZap}
        title="连接 AI"
        description="让你熟悉的 AI 客户端参与备课与学情分析，访问范围仅限你的数据。"
        actions={
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-card px-3 py-1 text-xs font-medium text-foreground shadow-2xs">
            <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-primary" />
            <span>
              {tokenQuery.isPending
                ? "正在加载凭据…"
                : tokenQuery.isError
                  ? "凭据暂不可用"
                  : token === null
                    ? "尚未生成凭据"
                    : "已生成凭据 · 请在客户端确认连接"}
            </span>
          </span>
        }
      />

      <SplitWorkbench
        asideAriaLabel="MCP 接入说明与安全边界"
        aside={
          <div className="space-y-3">
            <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs leading-relaxed shadow-[var(--card-shadow)]">
              <p className="flex items-center gap-1.5 font-semibold text-foreground">
                <Terminal aria-hidden className="size-4 shrink-0 text-primary" />
                <span>支持的能力清单</span>
              </p>
              <ul className="mt-2.5 space-y-1.5 text-muted-foreground">
                <li>· 读取班级学情汇总与薄弱点分布</li>
                <li>· 按 Markdown DSL 规范直接导入讲义与练习</li>
                <li>· 生成并回存学生阶段性 AI 学习报告</li>
              </ul>
            </div>
            <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs leading-relaxed shadow-[var(--card-shadow)]">
              <p className="flex items-center gap-1.5 font-semibold text-foreground">
                <ShieldCheck
                  aria-hidden
                  className="size-4 shrink-0 text-primary"
                />
                <span>数据隔离与安全</span>
              </p>
              <p className="mt-2 text-muted-foreground">
                凭据仅拥有当前教师名下课程与学情作用域；随时重置旧凭据即可立即吊销客户端访问权。
              </p>
            </div>
            <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs leading-relaxed shadow-[var(--card-shadow)]">
              <p className="flex items-center gap-1.5 font-semibold text-foreground">
                <Sparkles aria-hidden className="size-4 shrink-0 text-primary" />
                <span>推荐提问示例</span>
              </p>
              <p className="mt-2 text-muted-foreground">
                “总结这位学生近两周错题薄弱点，出 8 道针对性变式练习并直接导入资源库。”
              </p>
            </div>
          </div>
        }
      >
        <div className="min-w-0 space-y-5">
          <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
            <ApiTokenSection
              title="第一步：生成连接凭据"
              showConnectionLink={false}
            />
          </div>

          <div className="teacher-config-section rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
            <div>
              <h2 className="text-base font-semibold">
                第二步：选择客户端并复制配置
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                在客户端中填写下方地址。地址由服务器部署配置生成。
              </p>
            </div>
            {configQuery.isError ? (
              <div className="space-y-3">
                <p role="alert" className="text-sm text-destructive">
                  获取地址失败，请重试；仍无法获取时检查服务器部署配置。
                </p>
                <Button
                  variant="outline"
                  className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
                  onClick={() => void configQuery.refetch()}
                >
                  重新获取地址
                </Button>
              </div>
            ) : serverUrl === null ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2
                  aria-hidden
                  className="size-4 motion-safe:animate-spin"
                />
                正在获取部署地址…
              </p>
            ) : (
              <CopyBlock
                label="服务器地址（Streamable HTTP）"
                text={serverUrl}
                ariaLabel="复制 MCP 服务器地址"
              />
            )}

            <fieldset className="flex flex-wrap gap-2">
              <legend className="mb-1.5 text-xs font-medium text-muted-foreground">
                选择客户端
              </legend>
              {[
                ["generic", "通用客户端"],
                ["claude", "Claude Desktop"],
              ].map(([value, label]) => (
                <label
                  key={value}
                  className={`flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors ${
                    client === value
                      ? "border-primary bg-accent text-accent-foreground"
                      : "border-[var(--border-control)] bg-background hover:bg-muted/50"
                  }`}
                >
                  <input
                    type="radio"
                    name="mcp-client"
                    value={value}
                    checked={client === value}
                    onChange={() => setClient(value ?? "generic")}
                    className="size-3.5 accent-primary"
                  />
                  {label}
                </label>
              ))}
            </fieldset>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {tokenQuery.isError
                ? "凭据无法加载，配置暂用占位符。请重新加载凭据后再配置客户端。"
                : tokenQuery.isPending
                  ? "正在加载凭据，配置暂用占位符。"
                  : token === null
                    ? "尚未生成 Token，片段中为占位符，复制的是示例，请先在第一步生成真实凭据。"
                    : "配置已代入服务器地址与 Token，复制后粘贴到客户端。"}
            </p>
            {client === "claude" && (
              <p className="text-xs leading-relaxed break-words text-muted-foreground">
                打开客户端支持的 MCP 配置入口并合并配置。使用本地配置文件时，Windows
                路径为{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] break-all">
                  %APPDATA%\Claude\claude_desktop_config.json
                </code>
                ；macOS 路径为{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] break-all">
                  ~/Library/Application Support/Claude/claude_desktop_config.json
                </code>
                。不同版本的接入能力可能不同，以客户端支持的连接方式为准。
              </p>
            )}
            {serverUrl !== null && !configQuery.isError && (
              <CopyBlock
                label={
                  client === "claude"
                    ? "Claude Desktop 配置（claude_desktop_config.json）"
                    : "通用 MCP 配置"
                }
                text={buildMcpServersConfig({
                  serverKey: "tutor",
                  serverUrl,
                  token: token ?? TOKEN_PLACEHOLDER,
                })}
                example={token === null}
                ariaLabel={
                  client === "claude"
                    ? "复制 Claude Desktop 配置 JSON"
                    : "复制通用 MCP 配置 JSON"
                }
              />
            )}
          </div>

          <section className="teacher-config-section rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
            <h2 className="text-base font-semibold">第三步：在客户端确认连接</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              配置完成后，在客户端查看可用工具。生成凭据不代表已连接成功。
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              可以尝试：“总结这位学生两周的薄弱点，出 8 道针对性练习并导入。”AI
              报告保存在学生画像页。
            </p>
          </section>

          <details className="rounded-xl border border-[var(--border-hairline)] bg-card px-5 py-3.5 shadow-[var(--card-shadow)]">
            <summary className="min-h-10 cursor-pointer content-center text-xs font-semibold text-foreground">
              连接排查与凭据保管
            </summary>
            <div className="space-y-2 pb-2 pt-2 text-xs leading-relaxed text-muted-foreground">
              <p>
                地址无法访问？检查服务器 PUBLIC_URL
                是否与实际访问地址一致，并确认客户端支持 Streamable HTTP。
              </p>
              <p>
                配置中包含
                Token，请保存在自己的客户端。重置后需同步更新客户端配置。
              </p>
            </div>
          </details>
        </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}

export default ConnectPage;
