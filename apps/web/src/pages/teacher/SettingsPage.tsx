import {
  ArrowRight,
  BookOpen,
  Loader2,
  LogOut,
  Moon,
  Palette,
  Settings,
  ShieldCheck,
  Sun,
  TriangleAlert,
} from "lucide-react";
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Button } from "@/components/ui/button";
import { AuthScreenLoading } from "@/features/auth/AuthScreen";
import {
  useAccountLoginPath,
  useLogoutPersonal,
} from "@/features/auth/personal-auth";
import { loginPathWithReturnTo } from "@/features/auth/return-navigation";
import { useLogoutTeacher, useTeacherMe } from "@/features/auth/teacher-auth";
import { DeviceSettingsSection } from "@/features/devices/DeviceSettingsSection";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { TeacherAiSettingsPanel } from "@/features/student-ai/TeacherAiSettingsPanel";
import { BackupSection } from "@/features/teacher-backup/BackupSection";
import { CapabilityProfileSection } from "@/features/teacher-settings/CapabilityProfileSection";
import { PracticeFeedbackSection } from "@/features/teacher-settings/PracticeFeedbackSection";
import { useSettingsNavigation } from "@/features/teacher-settings/settings-navigation";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { BRAND_NAME, BRAND_TAGLINE } from "@/lib/brand";
import { formatCnTime } from "@/lib/time";
import { portalCapabilitiesOf } from "@/portals/registry";

const SECTIONS = [
  { id: "teaching", label: "学生作答方式", shortLabel: "作答方式" },
  { id: "ai", label: "AI 设置", shortLabel: "AI 设置" },
  { id: "backup", label: "备份与恢复", shortLabel: "备份恢复" },
  { id: "account", label: "账号与会话", shortLabel: "账号会话" },
] as const;

const THEME_ICON_MAP: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

/** 分类写入 URL；配置控制器持续挂载，切换时保留未保存状态。 */
export function SettingsPage() {
  const routes = usePortalRoutes();
  const { themeId, themes, setTheme } = useTheme();

  const meQuery = useTeacherMe({ freshOnMount: true });
  const loginPath = useAccountLoginPath(
    meQuery.data?.accountKind,
    routes.management("login"),
  );
  const navigate = useNavigate();
  const location = useLocation();
  const loginTarget = loginPathWithReturnTo(
    loginPath,
    location.pathname + location.search + location.hash,
  );
  const onLoggedOut = () => navigate(loginTarget, { replace: true });
  const logoutTeacherMutation = useLogoutTeacher(onLoggedOut);
  const logoutPersonalMutation = useLogoutPersonal("teacher", onLoggedOut);
  const settingsNavigation = useSettingsNavigation();
  const [searchParams] = useSearchParams();
  if (meQuery.isPending) return <AuthScreenLoading text="正在加载设置…" />;
  if (meQuery.isError || !meQuery.data)
    return <Navigate to={loginTarget} replace />;
  const canManageBackup = meQuery.data.canManageInstanceBackup === true;
  const sections = canManageBackup
    ? SECTIONS
    : SECTIONS.filter((section) => section.id !== "backup");
  const activeSection =
    sections.find((section) => section.id === searchParams.get("section"))
      ?.id ?? "teaching";
  const personal = meQuery.data.accountKind === "personal";
  const logoutMutation = personal
    ? logoutPersonalMutation
    : logoutTeacherMutation;
  function handleLogout() {
    const action = () => logoutMutation.mutate();
    if (settingsNavigation) settingsNavigation.leave(action);
    else action();
  }
  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={Settings}
        title="设置"
        description="为你的课堂选择合适的作答方式，并管理外观皮肤、数据备份与账号会话。"
      />

      <SplitWorkbench
        asideAriaLabel="外观皮肤与快捷提示"
        aside={
          <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs leading-relaxed shadow-[var(--card-shadow)]">
            <p className="flex items-center gap-1.5 font-semibold text-foreground">
              <Palette aria-hidden className="size-4 shrink-0 text-primary" />
              <span>工作台皮肤</span>
            </p>
            <p className="mt-1.5 text-muted-foreground">
              实时切换工作台阅读皮肤；批改查看学生手写笔迹时将自动维持护眼纸面底色。
            </p>
            <div className="mt-3 grid grid-cols-3 gap-1.5">
              {themes.map((spec) => {
                const Icon = THEME_ICON_MAP[spec.id];
                const active = themeId === spec.id;
                return (
                  <button
                    key={spec.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTheme(spec.id)}
                    className={`flex min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center justify-center gap-1 rounded-lg border px-2 font-medium transition-colors ${
                      active
                        ? "border-primary bg-accent text-accent-foreground"
                        : "border-[var(--border-control)] bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon aria-hidden className="size-3.5 shrink-0" />
                    <span>{spec.shortLabel}</span>
                  </button>
                );
              })}
            </div>
          </div>
        }
      >
        <div className="min-w-0">
          <nav
            aria-label="设置分类"
            className="mb-6 flex flex-wrap gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/60 p-1"
          >
            {sections.map(({ id, label, shortLabel }) => {
              const active = activeSection === id;
              return (
                <Link
                  key={id}
                  to={routes.management(`settings?section=${id}`)}
                  aria-label={label}
                  aria-current={active ? "page" : undefined}
                  className={`flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-lg px-3.5 text-xs font-medium transition-colors ${
                    active
                      ? "bg-card font-semibold text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span className="hidden sm:inline">{label}</span>
                  <span className="sm:hidden">{shortLabel}</span>
                </Link>
              );
            })}
          </nav>

          <div hidden={activeSection !== "teaching"} className="space-y-6">
            <CapabilityProfileSection
              key={`capability:${meQuery.data.id}`}
              teacherId={meQuery.data.id}
            />
            <PracticeFeedbackSection
              key={`practice-feedback:${meQuery.data.id}`}
              teacherId={meQuery.data.id}
            />
          </div>

          <div hidden={activeSection !== "ai"}>
            <TeacherAiSettingsPanel />
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
              <div>
                <h2 className="text-sm font-semibold">让 AI 参与备课</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  连接你的 AI 客户端，读取学情并导入练习。
                </p>
              </div>
              <Link
                to={routes.management("connect")}
                className="flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
              >
                管理 AI 连接
                <ArrowRight aria-hidden className="size-3.5" />
              </Link>
            </div>
          </div>

          {canManageBackup && (
            <div hidden={activeSection !== "backup"}>
              <BackupSection />
            </div>
          )}

          <div hidden={activeSection !== "account"} className="space-y-6">
            {activeSection === "account" && (
              <DeviceSettingsSection
                key={`teacher:${meQuery.data.id}`}
                owner={{ type: "teacher", id: meQuery.data.id }}
                accountKind={meQuery.data.accountKind}
                {...(portalCapabilitiesOf("teacher", meQuery.data.accountKind)
                  .teacherAiConnections
                  ? { connectionSettingsHref: routes.management("connect") }
                  : {})}
              />
            )}
            <section>
              <h2 className="text-base font-semibold">教师账号</h2>
              <dl className="mt-3 divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-card px-5 text-sm shadow-[var(--card-shadow)]">
                <div className="flex flex-wrap justify-between gap-3 py-4">
                  <dt className="text-muted-foreground">登录名</dt>
                  <dd className="min-w-0 break-all font-medium">
                    {meQuery.data.loginName}
                  </dd>
                </div>
                <div className="flex flex-wrap justify-between gap-3 py-4">
                  <dt className="text-muted-foreground">创建时间</dt>
                  <dd className="tabular-nums">
                    {formatCnTime(meQuery.data.createdAt)}
                  </dd>
                </div>
              </dl>
              {meQuery.data.isAdmin && (
                <Link
                  to={routes.portal("admin").homePath}
                  className="mt-3 inline-flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
                >
                  <ShieldCheck aria-hidden className="size-4 text-primary" />
                  系统管理
                  <ArrowRight aria-hidden className="size-3.5" />
                </Link>
              )}
            </section>
            <section className="rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
              <h2 className="text-base font-semibold">登录会话</h2>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                {personal
                  ? "退出会同时结束学习视角与管理视角的会话，需要重新登录才能继续。"
                  : "退出后需要重新登录，才能继续使用教师工作台。"}
              </p>
              {logoutMutation.isError && (
                <p
                  role="alert"
                  className="mt-3 flex items-start gap-2 text-xs text-destructive"
                >
                  <TriangleAlert aria-hidden className="size-4 shrink-0" />
                  {logoutMutation.error instanceof Error
                    ? logoutMutation.error.message
                    : "退出失败"}
                  ，请重试。
                </p>
              )}
              <Button
                variant="outline"
                className="mt-4 h-9 max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={logoutMutation.isPending}
                onClick={handleLogout}
              >
                {logoutMutation.isPending ? (
                  <>
                    <Loader2 aria-hidden className="motion-safe:animate-spin" />
                    正在退出…
                  </>
                ) : (
                  <>
                    <LogOut aria-hidden />
                    退出登录
                  </>
                )}
              </Button>
            </section>
            <footer className="flex flex-wrap justify-between gap-3 border-t border-[var(--border-hairline)] pt-4 text-xs">
              <span className="font-semibold text-foreground">{BRAND_NAME}</span>
              <span lang="en" className="text-muted-foreground">
                {BRAND_TAGLINE}
              </span>
            </footer>
          </div>
        </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}
export default SettingsPage;
