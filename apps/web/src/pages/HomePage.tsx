import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  BookOpenCheck,
  GraduationCap,
  Loader2,
  type LucideIcon,
  Presentation,
  RefreshCw,
  ServerCog,
  ShieldCheck,
} from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { useStudentMe } from "@/features/auth/student-auth";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { BRAND_NAME, BRAND_TAGLINE } from "@/lib/brand";
import { formatCnTime } from "@/lib/time";
import { PORTALS } from "@/portals/registry";

/**
 * 身份入口卡（首页登录面板）：整卡为一个 Link（触控目标远超 44px），
 * 已登录时由调用方换标题/说明/动作，落点也换成对应端内页。
 */
function RoleEntryCard({
  to,
  icon: Icon,
  title,
  description,
  actionLabel,
}: {
  to: string;
  icon: LucideIcon;
  title: string;
  description: string;
  actionLabel: string;
}) {
  return (
    <Link
      to={to}
      className="group flex min-h-44 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] transition-all hover:border-primary/40 hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    >
      <span
        aria-hidden
        className="flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary"
      >
        <Icon className="size-6" />
      </span>
      <div>
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      <span className="mt-auto inline-flex items-center gap-1 pt-2 text-sm font-medium text-primary">
        {actionLabel}
        <ArrowRight
          aria-hidden
          className="size-4 transition-transform group-hover:translate-x-0.5"
        />
      </span>
    </Link>
  );
}

/**
 * 首页：登录入口面板（学生 / 教师 / 个人学习三张身份卡）+ 底部系统状态卡。
 * - 两端会话独立，useStudentMe / useTeacherMe 未登录时 401（isError），
 *   探测未落定或未登录一律显示登录入口；已登录则换文案直接进对应端；
 * - 所有登录门户始终显示，个人身份归个人入口，管理员另有管理端入口。
 * - 系统状态卡保留 T1.x 的前后端联通自检（部署排障用），加载中 /
 *   错误（含重试）/ 成功 三态齐全（UI 约定硬性要求）。
 */
export function HomePage() {
  const { fetchHealth } = usePortalClients();

  const healthQuery = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
  });
  const { data } = healthQuery;
  const studentMe = useStudentMe();
  const teacherMe = useTeacherMe();
  const student =
    studentMe.data?.accountKind === "class" ? studentMe.data : undefined;
  const teacher =
    teacherMe.data?.accountKind === "class" ? teacherMe.data : undefined;
  const personalStudent =
    studentMe.data?.accountKind === "personal" ? studentMe.data : null;
  const personalTeacher =
    teacherMe.data?.accountKind === "personal" ? teacherMe.data : null;
  const entryLayout = teacherMe.data?.isAdmin
    ? "max-w-5xl sm:grid-cols-2 lg:grid-cols-4"
    : "max-w-4xl sm:grid-cols-3";

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-8 bg-background px-6 py-12 text-foreground">
      <header className="text-center">
        <h1 className="text-4xl font-semibold tracking-tight">{BRAND_NAME}</h1>
        <p lang="en" className="mt-3 text-base text-muted-foreground">
          {BRAND_TAGLINE}
        </p>
        <p className="mt-5 text-sm text-muted-foreground">请选择你的身份进入</p>
      </header>

      <section
        aria-label="登录入口"
        className={`grid w-full grid-cols-1 gap-4 ${entryLayout}`}
      >
        <RoleEntryCard
          to={student ? PORTALS.student.homePath : PORTALS.student.loginPath}
          icon={GraduationCap}
          title={student ? "学生端" : "学生登录"}
          description={
            student
              ? `已登录：${student.displayName}`
              : "用老师给的登录名和密码登录，或打开老师发的专属链接"
          }
          actionLabel={student ? `以${student.displayName}身份进入` : "登录"}
        />
        <RoleEntryCard
          to={teacher ? PORTALS.teacher.homePath : PORTALS.teacher.loginPath}
          icon={Presentation}
          title={teacher ? "教师端" : "教师登录"}
          description={
            teacher
              ? `已登录：${teacher.loginName}`
              : "进入辅导工作台，管理课程、讲义、作业与学情"
          }
          actionLabel={teacher ? `以${teacher.loginName}身份进入` : "登录"}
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
          description={
            personalStudent
              ? `已登录：${personalStudent.displayName}`
              : personalTeacher
                ? `管理视角已登录：${personalTeacher.loginName}`
                : "自己导入资料、自己练、自己看学情。一个账号同时拥有学习与管理两个视角。"
          }
          actionLabel={
            personalStudent
              ? `以${personalStudent.displayName}身份进入`
              : personalTeacher
                ? `以${personalTeacher.loginName}身份进入管理视角`
                : "登录"
          }
        />
        {teacherMe.data?.isAdmin && (
          <RoleEntryCard
            to={PORTALS.admin.homePath}
            icon={ShieldCheck}
            title={PORTALS.admin.label}
            description={`已登录：${teacherMe.data.loginName}`}
            actionLabel={`以${teacherMe.data.loginName}身份进入`}
          />
        )}
      </section>

      <section
        aria-label="系统状态"
        aria-live="polite"
        className="w-full max-w-2xl rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-card-foreground shadow-[var(--card-shadow)]"
      >
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
          系统状态
        </h2>
        {healthQuery.isPending ? (
          <p className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="animate-spin" />
            正在连接服务器…
          </p>
        ) : healthQuery.isError ? (
          <div className="flex flex-col items-start gap-2 py-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="flex items-center gap-2 text-sm text-destructive">
              <ServerCog aria-hidden className="size-5 shrink-0" />
              <span>
                无法获取服务器时间：
                {healthQuery.error instanceof Error
                  ? healthQuery.error.message
                  : "网络异常，请稍后重试"}
              </span>
            </p>
            {/* 触控目标不小于 44px（UI 约定），min-h-11 覆盖默认 h-8 */}
            <Button
              variant="outline"
              className="min-h-11 shrink-0 px-5"
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw aria-hidden />
              重试
            </Button>
          </div>
        ) : data ? (
          <div className="flex items-center justify-between gap-3 py-2">
            <p className="text-sm text-muted-foreground">
              服务器时间：
              <span className="font-medium tabular-nums text-foreground">
                {formatCnTime(data.time)}
              </span>
            </p>
            <Button
              variant="outline"
              className="min-h-11 shrink-0 px-4"
              disabled={healthQuery.isFetching}
              onClick={() => void healthQuery.refetch()}
            >
              <RefreshCw
                aria-hidden
                className={healthQuery.isFetching ? "animate-spin" : undefined}
              />
              刷新
            </Button>
          </div>
        ) : null}
      </section>
    </main>
  );
}
