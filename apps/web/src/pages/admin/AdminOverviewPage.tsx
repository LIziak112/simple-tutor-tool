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
      <PageShellContainer as="section" width="standard" className="gap-6">
        <PageHeader icon={LayoutDashboard} title="概览" />
        <LoadingSkeleton label="正在加载概览" preset="card-grid" count={4} />
      </PageShellContainer>
    );
  }
  if (overviewQuery.isError) {
    return (
      <PageShellContainer as="section" width="standard">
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
      hint: "共享目录内的 .md 文件",
    },
  ] as const;

  return (
    <PageShellContainer as="section" width="standard" className="gap-6">
      <PageHeader
        icon={LayoutDashboard}
        title="概览"
        description={`系统规模一览（${formatCnTime(new Date().toISOString())}，北京时间）。管理端只管账号与注册开关，不涉及任何老师的题库、课程与学生数据。`}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map((card) => (
          <SectionCard key={card.label} className="flex flex-col gap-1 p-4">
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <card.icon aria-hidden className="size-3.5" />
              {card.label}
            </p>
            <p className="text-2xl font-semibold tabular-nums">{card.value}</p>
            <p className="text-xs text-muted-foreground">{card.hint}</p>
          </SectionCard>
        ))}
      </div>

      <SectionCard className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <UserRoundCheck aria-hidden className="size-4 text-primary" />
            教师自助注册
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            当前状态：
            <span
              data-testid="registration-state"
              className={
                data.registrationOpen
                  ? "font-medium text-primary"
                  : "font-medium text-muted-foreground"
              }
            >
              {data.registrationOpen ? "开放中" : "已关闭"}
            </span>
            。关闭后登录页不再显示注册入口，注册页提示已关闭；已注册老师不受影响。
          </p>
        </div>
        <Button
          variant={data.registrationOpen ? "outline" : "default"}
          className="min-h-11 px-4"
          disabled={updateSettings.isPending}
          aria-pressed={data.registrationOpen}
          onClick={() =>
            updateSettings.mutate({
              allowRegistration: !data.registrationOpen,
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
      </SectionCard>

      {updateSettings.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {updateSettings.error instanceof Error
            ? updateSettings.error.message
            : "切换失败，请稍后重试"}
        </p>
      ) : null}

      <PersonalInviteCodeCard />
    </PageShellContainer>
  );
}

export default AdminOverviewPage;
