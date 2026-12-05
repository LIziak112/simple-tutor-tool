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
import { StudentPracticePreferenceSection } from "@/features/practice-prefs/StudentPracticePreferenceSection";
import { useStudentMe } from "@/features/auth/student-auth";
import { DeviceSettingsSection } from "@/features/devices/DeviceSettingsSection";
import { useInkProfileSelection } from "@/features/ink/ink-profile-store";
import { KeyboardBindingsSection } from "@/features/keyboard/KeyboardBindingsSection";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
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

export default function StudentSettingsPage() {
  const { routes, capabilities } = usePortalRuntime();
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
    <PageShellContainer width="standard" className="pb-8">
      <SplitWorkbench
        asideAriaLabel="偏好概览"
        aside={
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-4 text-xs leading-relaxed">
            <p className="flex items-center gap-1.5 font-semibold text-foreground">
              <Palette
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span>外观与书写保护</span>
            </p>
            <p className="mt-2 text-muted-foreground">
              切换至「暖纸护眼」或「深夜微光」时，手写演算纸面仍自动保持柔和浅底（#F1EFE9），确保笔迹对比清晰且批改回放一致。
            </p>
          </div>
        }
      >
        <div className="w-full min-w-0 max-w-3xl space-y-7">
          <div className="space-y-2">
            {from ? (
              <Link
                to={from}
                className="inline-flex min-h-9 items-center text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                ← 返回本题
              </Link>
            ) : null}
            <PageHeader
              icon={<SlidersHorizontal className="size-4" />}
              title="学生设置"
              description="管理个人信息、外观皮肤、书写偏好和 AI 助教。"
            />
          </div>

          <section aria-labelledby="student-account-title" className="space-y-2.5">
            <h2
              id="student-account-title"
              className="text-xs font-semibold tracking-wide text-muted-foreground"
            >
              个人信息
            </h2>
            <div className="flex items-center gap-3.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
              <span
                aria-hidden
                className="flex size-11 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-base font-semibold text-foreground"
              >
                {student?.displayName.slice(0, 1)}
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="break-words text-sm font-semibold text-foreground">
                  {student?.displayName}
                </p>
                {capabilities.showLoginName && Boolean(student?.loginName) && (
                  <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <UserRound aria-hidden className="size-3.5 shrink-0" />
                    <span className="break-all">{student?.loginName}</span>
                  </p>
                )}
              </div>
            </div>
          </section>

          <section aria-labelledby="student-theme-title" className="space-y-2.5">
            <h2
              id="student-theme-title"
              className="text-xs font-semibold tracking-wide text-muted-foreground"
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
                    className={`flex min-h-14 flex-col items-start gap-1 rounded-xl border p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? "border-[var(--border-strong)] bg-[var(--surface-selected)] text-foreground shadow-2xs"
                        : "border-[var(--border-hairline)] bg-card hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <Icon aria-hidden className="size-4 shrink-0" />
                      <span>{spec.label}</span>
                    </span>
                    <span className="text-xs leading-relaxed text-muted-foreground">
                      {spec.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <section
            aria-labelledby="student-preferences-title"
            className="space-y-2.5"
          >
            <h2
              id="student-preferences-title"
              className="text-xs font-semibold tracking-wide text-muted-foreground"
            >
              学习偏好
            </h2>
            <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
              <Link
                to={routes.learning("settings/ink-feel")}
                className="flex min-h-12 items-center gap-3.5 p-4 outline-none transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
              >
                <span
                  aria-hidden
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
                >
                  <PenLine className="size-4" />
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-sm font-semibold text-foreground">
                    手写手感
                  </p>
                  <p className="text-xs text-muted-foreground">
                    试写、调整并保存笔迹配置，草稿和答题自动沿用。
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

              <div className="p-4 sm:px-5">
                <StudentPracticePreferenceSection key={student?.id} />
              </div>

              <KeyboardBindingsSection key={student?.id} />

              <Link
                to={routes.learning("settings/ai")}
                className="flex min-h-12 items-center gap-3.5 p-4 outline-none transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
              >
                <span
                  aria-hidden
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
                >
                  <Bot className="size-4" />
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-sm font-semibold text-foreground">
                    连接 AI
                  </p>
                  <p className="text-xs text-muted-foreground">
                    管理已保存的连接、复制桌面软件配置或添加新的使用方式。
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

          <section aria-labelledby="student-ai-title" className="space-y-2.5">
            <h2
              id="student-ai-title"
              className="text-xs font-semibold tracking-wide text-muted-foreground"
            >
              AI 求助偏好
            </h2>
            <StudentAiDisplaySection key={student?.id} />

            <details className="group overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
              <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3.5 p-4 transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-ring sm:px-5 [&::-webkit-details-marker]:hidden">
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
                >
                  <SlidersHorizontal className="size-4" />
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-sm font-semibold text-foreground">
                    自定义求助快捷按钮
                  </span>
                  {quickButtonsDirty && (
                    <span className="block text-xs font-medium text-[var(--status-warning-fg)]">
                      有未保存更改
                    </span>
                  )}
                  <span className="block text-xs text-muted-foreground">
                    调整常用提问和附带材料，修改后保存生效。
                  </span>
                </span>
                <ChevronDown
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                />
              </summary>
              <div className="border-t border-[var(--border-hairline)] p-4 sm:p-5">
                <StudentQuickButtonsSection
                  onDirtyChange={setQuickButtonsDirty}
                />
              </div>
            </details>

            <details className="group overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
              <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3.5 p-4 transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-ring sm:px-5 [&::-webkit-details-marker]:hidden">
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
                >
                  <FileText className="size-4" />
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-sm font-semibold text-foreground">
                    复习包 AI 提示词
                  </span>
                  {promptsDirty && (
                    <span className="block text-xs font-medium text-[var(--status-warning-fg)]">
                      有未保存更改
                    </span>
                  )}
                  <span className="block text-xs text-muted-foreground">
                    导出「单题复习包」给 AI 自助复习时使用的指令，可自定义并随时恢复默认。
                  </span>
                </span>
                <ChevronDown
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                />
              </summary>
              <div className="border-t border-[var(--border-hairline)] p-4 sm:p-5">
                <StudentAiPromptsSection onDirtyChange={setPromptsDirty} />
              </div>
            </details>
          </section>
        </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}
