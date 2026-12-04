import {
  ClipboardList,
  FileText,
  LayoutDashboard,
  Loader2,
  UserRound,
  UserRoundCheck,
  Users,
} from "lucide-react";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SectionCard } from "@/components/patterns/SectionCard";
import { Button } from "@/components/ui/button";
import {
  useAdminOverview,
  useUpdateAdminSettings,
} from "@/features/admin/admin-queries";
import { PersonalInviteCodeCard } from "@/features/admin/PersonalInviteCodeCard";
import { formatCnTime } from "@/lib/time";

export function AdminOverviewPage() {
  const overviewQuery = useAdminOverview();
  const updateSettings = useUpdateAdminSettings();

  if (overviewQuery.isPending) {
    return (
      <PageShellContainer as="section" width="wide" className="gap-5">
        <PageHeader icon={LayoutDashboard} title="概览" />
        <LoadingSkeleton label="正在加载概览" preset="card-grid" count={4} />
      </PageShellContainer>
    );
  }
  if (overviewQuery.isError) {
    return (
      <PageShellContainer as="section" width="wide">
        <ErrorState
          title="概览加载失败"
          message={
            overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void overviewQuery.refetch()}
        />
      </PageShellContainer>
    );
  }

  const data = overviewQuery.data;
  const cards = [
    {
      icon: UserRound,
      label: "教师",
      value: `${data.teacherCount} 人`,
      hint: `未禁用 ${data.activeTeacherCount} 人`,
    },
    {
      icon: Users,
      label: "学生总数",
      value: `${data.studentCount} 人`,
      hint: "全体教师合计",
    },
    {
      icon: ClipboardList,
      label: "作答总数",
      value: `${data.attemptCount} 份`,
      hint: "全体学生合计",
    },
    {
      icon: FileText,
      label: "共享文件",
      value: `${data.sharedFileCount} 个`,
      hint: "共享目录内的讲义与练习",
    },
  ] as const;

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={LayoutDashboard}
        title="概览"
        description={`系统规模一览（${formatCnTime(new Date().toISOString())}，北京时间）。管理端只管账号、注册准入开关与共享目录，不触碰任何老师的题库、课程与学生隐私数据。`}
      />

      {/* 4 栏单底面细线指标带（对齐 v11 13_admin_overview_and_auth 规格） */}
      <div className="grid grid-cols-2 divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)] sm:divide-x lg:grid-cols-4 lg:divide-y-0">
        {cards.map((card, index) => (
          <div
            key={card.label}
            className={`flex flex-col gap-1.5 px-4 py-4 sm:px-5 ${
              index >= 2 ? "lg:border-t-0" : ""
            }`}
          >
            <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <card.icon aria-hidden className="size-3.5 shrink-0" />
              {card.label}
            </p>
            <p className="text-[26px] leading-tight font-semibold tracking-tight tabular-nums text-foreground">
              {card.value}
            </p>
            <p className="text-xs text-muted-foreground">{card.hint}</p>
          </div>
        ))}
      </div>

      {updateSettings.isError ? (
        <p
          role="alert"
          className="rounded-lg border border-destructive/25 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
        >
          {updateSettings.error instanceof Error
            ? updateSettings.error.message
            : "切换失败，请稍后重试"}
        </p>
      ) : null}

      {/* 双栏准入控制：左 教师自助注册 / 右 个人学习注册（邀请码） */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-stretch">
        <SectionCard className="flex flex-col justify-between gap-4 p-5">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
                <UserRoundCheck
                  aria-hidden
                  className="size-4 shrink-0 text-primary"
                />
                教师自助注册
              </h2>
              <span
                data-testid="registration-state"
                className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${
                  data.registrationOpen
                    ? "border-emerald-600/20 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400"
                    : "border-[var(--border-hairline)] bg-muted text-muted-foreground"
                }`}
              >
                {data.registrationOpen ? "开放中" : "已关闭"}
              </span>
            </div>
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              开启后，新老师可在教师登录页自助创建教学账号。关闭后登录页隐藏注册入口，注册页显示暂停提示；已注册老师账号与学生课程数据不受影响。
            </p>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3.5">
            <span className="text-xs text-muted-foreground">
              {data.registrationOpen
                ? "当前允许新教师自助注册"
                : "仅管理员可在「教师管理」手动创建账号"}
            </span>
            <Button
              variant={data.registrationOpen ? "outline" : "default"}
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-4"
              disabled={updateSettings.isPending}
              aria-pressed={data.registrationOpen}
              onClick={() =>
                updateSettings.mutate({
                  allowRegistration: !data.registrationOpen,
                  ...(data.settingsUpdatedAt && { baseUpdatedAt: data.settingsUpdatedAt }),
                })
              }
            >
              {updateSettings.isPending ? (
                <>
                  <Loader2 aria-hidden className="animate-spin" />
                  正在切换…
                </>
              ) : data.registrationOpen ? (
                "关闭注册"
              ) : (
                "开放注册"
              )}
            </Button>
          </div>
        </SectionCard>

        <PersonalInviteCodeCard />
      </div>
    </PageShellContainer>
  );
}

export default AdminOverviewPage;
