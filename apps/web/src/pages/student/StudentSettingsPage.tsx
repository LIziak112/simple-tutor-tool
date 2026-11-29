import {
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Moon,
  Palette,
  PenLine,
  SlidersHorizontal,
  Sun,
  UserRound,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { StudentPracticePreferenceSection } from "@/features/attempt/StudentPracticePreferenceSection";
import { useStudentMe } from "@/features/auth/student-auth";
import { DeviceSettingsSection } from "@/features/devices/DeviceSettingsSection";
import { useInkProfileSelection } from "@/features/ink/ink-profile-store";
import { KeyboardBindingsSection } from "@/features/keyboard/KeyboardBindingsSection";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { aiDisplayReturnTo } from "@/features/student-ai/ai-display-return";
import { StudentAiDisplaySection } from "@/features/student-ai/StudentAiDisplaySection";
import { StudentAiPromptsSection } from "@/features/student-ai/StudentAiPromptsSection";
import { StudentQuickButtonsSection } from "@/features/student-ai/StudentQuickButtonsSection";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";

const THEME_ICON_MAP: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

/** 学生个人设置；账号守卫和配置绑定由学生布局负责。 */
export default function StudentSettingsPage() {
  const routes = usePortalRoutes();
  const { themeId, themes, setTheme } = useTheme();

  const { data: student } = useStudentMe();
  const [params] = useSearchParams();
  const from = aiDisplayReturnTo(routes, params.get("from"));
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === "#ai-display")
      document
        .getElementById("ai-display")
        ?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [hash]);
  const profile = useInkProfileSelection();
  const [quickButtonsDirty, setQuickButtonsDirty] = useState(false);
  const [promptsDirty, setPromptsDirty] = useState(false);

  return (
    <PageShellContainer width="standard">
      <SplitWorkbench
      asideAriaLabel="偏好概览"
      aside={
        <div className="rounded-xl border border-border bg-card p-4 text-xs leading-relaxed">
          <p className="flex items-center gap-1.5 font-semibold text-foreground">
            <Palette aria-hidden className="size-4 shrink-0 text-primary" />
            <span>外观与书写保护</span>
          </p>
          <p className="mt-2 text-muted-foreground">
            切换至「暖纸焙墨」或「深夜反白」时，手写演算纸面仍自动保持柔和浅底，确保笔迹清晰且导出一致。
          </p>
        </div>
      }
    >
      <div className="w-full min-w-0 max-w-3xl space-y-8 pb-8">
        <div className="space-y-2">
          {from ? (
            <Link
              to={from}
              className="inline-flex min-h-11 items-center text-sm font-medium text-primary"
            >
              返回本题
            </Link>
          ) : null}
          <PageHeader
            icon={<SlidersHorizontal className="size-5" />}
            title="学生设置"
            description="管理个人信息、外观皮肤、书写偏好和 AI 助教。"
          />
        </div>

        <section aria-labelledby="student-account-title" className="space-y-3">
          <h2
            id="student-account-title"
            className="text-sm font-medium text-muted-foreground"
          >
            个人信息
          </h2>
          <div className="flex items-center gap-4 rounded-xl border border-border bg-card p-5">
            <span
              aria-hidden
              className="flex size-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-lg font-semibold text-primary"
            >
              {student?.displayName.slice(0, 1)}
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-words font-semibold">{student?.displayName}</p>
              <p className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
                <UserRound aria-hidden className="size-3.5 shrink-0" />
                <span className="break-all">{student?.loginName}</span>
              </p>
            </div>
          </div>
        </section>

        <section aria-labelledby="student-theme-title" className="space-y-3">
          <h2
            id="student-theme-title"
            className="text-sm font-medium text-muted-foreground"
          >
            外观皮肤
          </h2>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {themes.map((spec) => {
              const Icon = THEME_ICON_MAP[spec.id];
              const active = themeId === spec.id;
              return (
                <button
                  key={spec.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTheme(spec.id)}
                  className={`flex min-h-14 flex-col items-start gap-1 rounded-xl border p-3.5 text-left transition-colors ${
                    active
                      ? "border-primary bg-accent text-accent-foreground"
                      : "border-border bg-card hover:bg-muted/50"
                  }`}
                >
                  <span className="flex items-center gap-2 text-sm font-semibold">
                    <Icon aria-hidden className="size-4 shrink-0" />
                    <span>{spec.label}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {spec.description}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section
          aria-labelledby="student-preferences-title"
          className="space-y-3"
        >
          <h2
            id="student-preferences-title"
            className="text-sm font-medium text-muted-foreground"
          >
            学习偏好
          </h2>
          <div className="divide-y divide-border rounded-xl border border-border bg-card">
            <Link
              to={routes.learning("settings/ink-feel")}
              className="flex min-h-11 items-center gap-4 rounded-xl p-5 outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 sm:p-6"
            >
              <span
                aria-hidden
                className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground"
              >
                <PenLine className="size-5" />
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium">手写手感</p>
                <p className="text-sm text-muted-foreground">
                  试写、调整并保存配置，草稿和答题自动沿用。
                </p>
                <p className="break-words text-xs text-muted-foreground">
                  本设备正在使用：{profile.name}
                </p>
              </div>
              <ChevronRight
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
            </Link>

            <div className="p-5 sm:p-6">
              <StudentPracticePreferenceSection key={student?.id} />
            </div>

            <KeyboardBindingsSection key={student?.id} />

            <Link
              to={routes.learning("settings/ai")}
              className="flex min-h-11 items-center gap-4 rounded-xl p-5 outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 sm:p-6"
            >
              <span
                aria-hidden
                className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground"
              >
                <Bot className="size-5" />
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium">连接 AI</p>
                <p className="text-sm text-muted-foreground">
                  管理已保存的连接、复制客户端配置或添加新的使用方式。
                </p>
              </div>
              <ChevronRight
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
            </Link>
          </div>
        </section>

        {student && (
          <DeviceSettingsSection
            key={`student:${student.id}`}
            owner={{ type: "student", id: student.id }}
            accountKind={student.accountKind}
            connectionSettingsHref={routes.learning("settings/ai")}
          />
        )}

        <section aria-labelledby="student-ai-title" className="space-y-3">
          <h2
            id="student-ai-title"
            className="text-sm font-medium text-muted-foreground"
          >
            AI 求助偏好
          </h2>
          <StudentAiDisplaySection key={student?.id} />
          <details className="group rounded-xl border border-border bg-card">
            <summary className="flex min-h-16 cursor-pointer list-none items-center gap-4 rounded-xl p-5 focus-visible:outline-2 focus-visible:outline-ring sm:p-6 [&::-webkit-details-marker]:hidden">
              <SlidersHorizontal
                aria-hidden
                className="size-5 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block font-medium">自定义求助快捷按钮</span>
                {quickButtonsDirty && (
                  <span className="block text-xs font-medium text-primary">
                    有未保存更改
                  </span>
                )}
                <span className="block text-sm text-muted-foreground">
                  调整常用提问和附带材料，修改后保存生效。
                </span>
              </span>
              <ChevronDown
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
              />
            </summary>
            <div className="border-t border-border p-4 sm:p-6">
              <StudentQuickButtonsSection onDirtyChange={setQuickButtonsDirty} />
            </div>
          </details>
          <details className="group rounded-xl border border-border bg-card">
            <summary className="flex min-h-16 cursor-pointer list-none items-center gap-4 rounded-xl p-5 focus-visible:outline-2 focus-visible:outline-ring sm:p-6 [&::-webkit-details-marker]:hidden">
              <FileText
                aria-hidden
                className="size-5 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block font-medium">复习包 AI 提示词</span>
                {promptsDirty && (
                  <span className="block text-xs font-medium text-primary">
                    有未保存更改
                  </span>
                )}
                <span className="block text-sm text-muted-foreground">
                  导出「单题复习包」给 AI
                  自助复习时使用的指令，可自定义并随时恢复默认。
                </span>
              </span>
              <ChevronDown
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
              />
            </summary>
            <div className="border-t border-border p-4 sm:p-6">
              <StudentAiPromptsSection onDirtyChange={setPromptsDirty} />
            </div>
          </details>
        </section>
      </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}
