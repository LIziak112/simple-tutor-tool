import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import {
  ArrowRight,
  BookOpen,
  BookOpenCheck,
  GraduationCap,
  Loader2,
  type LucideIcon,
  Moon,
  Presentation,
  RefreshCw,
  ServerCog,
  ShieldCheck,
  Sun,
} from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { usePublicSession } from "@/features/auth/public-session";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { BRAND_NAME, BRAND_TAGLINE } from "@/lib/brand";
import { formatCnTime } from "@/lib/time";
import { PORTALS } from "@/portals/registry";

const THEME_ICONS: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

type StatusTone = "active" | "admin" | "neutral";

/**
 * 身份入口卡（v11 沉稳纸墨认证门户规格）：
 * 整卡保持单一 `<Link>` 无障碍语义，顶栏左置图标块、右置登录状态胶囊，底栏为平静的整宽入口条。
 */
function RoleEntryCard({
  to,
  icon: Icon,
  title,
  badgeText,
  badgeTone = "neutral",
  description,
  actionLabel,
  emphasized = false,
}: {
  to: string;
  icon: LucideIcon;
  title: string;
  badgeText: string;
  badgeTone?: StatusTone;
  description: string;
  actionLabel: string;
  emphasized?: boolean;
}) {
  return (
    <Link
      to={to}
      className="group flex min-h-48 flex-col justify-between gap-4 rounded-[14px] border border-[var(--border-hairline)] bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] transition-all hover:border-foreground/25 hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:p-6"
    >
      <div className="space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <span
            aria-hidden
            className={cn(
              "flex size-10 shrink-0 items-center justify-center rounded-xl border",
              badgeTone === "admin"
                ? "border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]"
                : "border-[var(--border-hairline)] bg-[var(--surface-sunken)] text-foreground",
            )}
          >
            <Icon className="size-[18px]" />
          </span>

          <span
            className={cn(
              "max-w-[65%] truncate rounded-full px-2.5 py-0.5 text-xs font-medium",
              badgeTone === "active"
                ? "border border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]"
                : badgeTone === "admin"
                  ? "border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]"
                  : "border border-[var(--border-hairline)] bg-[var(--surface-sunken)] text-muted-foreground",
            )}
          >
            {badgeText}
          </span>
        </div>

        <div>
          <h2 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {title}
          </h2>
          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
      </div>

      <span
        className={cn(
          "inline-flex h-10 max-md:min-h-11 pointer-coarse:min-h-11 w-full items-center justify-center gap-1.5 rounded-lg px-4 text-sm font-medium transition-colors",
          emphasized
            ? "bg-primary text-primary-foreground group-hover:bg-primary/90"
            : "border border-[var(--border-control)] bg-background text-foreground group-hover:border-foreground/30 group-hover:bg-accent/60",
        )}
      >
        <span className="truncate">{actionLabel}</span>
        <ArrowRight
          aria-hidden
          className="size-4 shrink-0 transition-transform group-hover:translate-x-0.5"
        />
      </span>
    </Link>
  );
}

/**
 * 首页：v11 四端沉稳纸墨门户（学生 / 教师 / 个人学习 / 管理员）+ 底部系统运行状态条。
 */
export function HomePage() {
  const { fetchHealth } = usePortalClients();
  const { themeId, themes, setTheme } = useTheme();

  const healthQuery = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
  });
  const { data } = healthQuery;
  const publicSession = usePublicSession();
  const studentSnapshot = publicSession.data?.student ?? null;
  const teacherSnapshot = publicSession.data?.teacher ?? null;
  const student =
    studentSnapshot?.accountKind === "class" ? studentSnapshot : undefined;
  const teacher =
    teacherSnapshot?.accountKind === "class" ? teacherSnapshot : undefined;
  const personalStudent =
    studentSnapshot?.accountKind === "personal" ? studentSnapshot : null;
  const personalTeacher =
    teacherSnapshot?.accountKind === "personal" ? teacherSnapshot : null;
  const isAdmin = teacherSnapshot?.isAdmin === true;

  const containerWidth = isAdmin ? "max-w-[820px]" : "max-w-4xl";
  const gridCols = isAdmin ? "sm:grid-cols-2" : "sm:grid-cols-3";

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-background px-4 py-10 text-foreground sm:px-6 sm:py-12">
      <header
        className={`flex w-full ${containerWidth} flex-wrap items-center justify-between gap-4`}
      >
        <div className="flex items-center gap-3.5">
          <span
            aria-hidden
            className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-2xs"
          >
            <GraduationCap className="size-6" />
          </span>
          <div>
            <div className="flex flex-wrap items-baseline gap-2.5">
              <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                {BRAND_NAME}
              </h1>
              <span lang="en" className="text-xs text-muted-foreground">
                {BRAND_TAGLINE}
              </span>
            </div>
            <p className="mt-0.5 text-sm text-muted-foreground">
              请选择你的身份进入工作区
            </p>
          </div>
        </div>

        <div
          role="group"
          aria-label="界面皮肤"
          className="inline-flex items-center gap-0.5 rounded-xl border border-[var(--border-hairline)] bg-card p-1 shadow-2xs"
        >
          {themes.map((spec) => {
            const Icon = THEME_ICONS[spec.id];
            const active = themeId === spec.id;
            return (
              <button
                key={spec.id}
                type="button"
                aria-label={`切换到${spec.shortLabel}主题`}
                aria-pressed={active}
                onClick={() => setTheme(spec.id)}
                className={`inline-flex h-8 max-md:min-h-10 pointer-coarse:min-h-10 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-accent text-accent-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon aria-hidden className="size-3.5" />
                <span>{spec.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </header>

      <section
        aria-label="登录入口"
        className={`grid w-full ${containerWidth} grid-cols-1 gap-4 ${gridCols}`}
      >
        <RoleEntryCard
          to={student ? PORTALS.student.homePath : PORTALS.student.loginPath}
          icon={GraduationCap}
          title={student ? "学生端" : "学生登录"}
          badgeText={student ? `已登录：${student.displayName}` : "班级学习"}
          badgeTone={student ? "active" : "neutral"}
          description="进入班级学习空间，完成课程讲义、作业作答与错题复盘。"
          actionLabel={student ? `以${student.displayName}身份进入` : "登录"}
          emphasized={Boolean(student)}
        />
        <RoleEntryCard
          to={teacher ? PORTALS.teacher.homePath : PORTALS.teacher.loginPath}
          icon={Presentation}
          title={teacher ? "教师端" : "教师登录"}
          badgeText={teacher ? `已登录：${teacher.loginName}` : "教学工作台"}
          badgeTone={teacher ? "active" : "neutral"}
          description="管理题库讲义、课程章节、作业布置、主观题批改与学情导出。"
          actionLabel={teacher ? `以${teacher.loginName}身份进入` : "登录"}
          emphasized={Boolean(!student && teacher)}
        />
        <RoleEntryCard
          to={
            personalStudent
              ? PORTALS.personal.homePath
              : personalTeacher
                ? PORTALS.teacher.homePath
                : PORTALS.personal.loginPath
          }
          icon={BookOpenCheck}
          title="个人学习"
          badgeText={
            personalStudent
              ? `已登录：${personalStudent.displayName}`
              : personalTeacher
                ? `管理视角已登录：${personalTeacher.loginName}`
                : "学习与管理一体"
          }
          badgeTone={
            personalStudent || personalTeacher ? "active" : "neutral"
          }
          description="自主建立题库、练习与错题复盘，顶栏可随时切换学习视角与管理视角。"
          actionLabel={
            personalStudent
              ? `以${personalStudent.displayName}身份进入`
              : personalTeacher
                ? `以${personalTeacher.loginName}身份进入管理视角`
                : "登录"
          }
          emphasized={Boolean(
            !student && !teacher && (personalStudent || personalTeacher),
          )}
        />
        {isAdmin && teacherSnapshot && (
          <RoleEntryCard
            to={PORTALS.admin.homePath}
            icon={ShieldCheck}
            title={PORTALS.admin.label}
            badgeText={`已登录：${teacherSnapshot.loginName}`}
            badgeTone="admin"
            description="管理全站教师账号、自助注册开关、个人注册邀请码与共享文件目录。"
            actionLabel={`以${teacherSnapshot.loginName}身份进入`}
          />
        )}
      </section>

      <section
        aria-label="系统状态"
        aria-live="polite"
        className={`w-full ${containerWidth} rounded-[14px] border border-[var(--border-hairline)] bg-card px-4 py-3 text-card-foreground shadow-[var(--card-shadow)] sm:px-5`}
      >
        {healthQuery.isPending ? (
          <div className="flex items-center justify-between gap-3 py-1">
            <span className="text-xs font-medium text-muted-foreground">
              系统状态
            </span>
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
              正在连接服务器…
            </p>
          </div>
        ) : healthQuery.isError ? (
          <div className="flex flex-col items-start gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <p className="flex items-center gap-2 text-xs text-destructive sm:text-sm">
              <ServerCog aria-hidden className="size-4 shrink-0" />
              <span>
                无法获取服务器时间：
                {healthQuery.error instanceof Error
                  ? healthQuery.error.message
                  : "网络异常，请稍后重试"}
              </span>
            </p>
            <Button
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-4 text-xs"
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw aria-hidden className="size-3.5" />
              重试
            </Button>
          </div>
        ) : data ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground sm:text-[13px]">
              <span
                aria-hidden
                className="size-2 rounded-full bg-emerald-500"
              />
              <span className="font-medium text-foreground">系统状态</span>
              <span aria-hidden className="text-muted-foreground/50">
                ·
              </span>
              <span>
                服务器时间：
                <span className="font-medium tabular-nums text-foreground">
                  {formatCnTime(data.time)}
                </span>
              </span>
            </div>
            <Button
              variant="outline"
              className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-3 text-xs"
              disabled={healthQuery.isFetching}
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw
                aria-hidden
                className={`size-3.5 ${healthQuery.isFetching ? "animate-spin" : ""}`}
              />
              刷新
            </Button>
          </div>
        ) : null}
      </section>
    </main>
  );
}
