import {
  BookOpen,
  BookX,
  ChevronRight,
  ClipboardList,
  FileBarChart2,
  School,
} from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useStudentMe } from "@/features/auth/student-auth";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  selectStudentTodayFocus,
  type StudentWrongCounts,
} from "@/features/student/select-student-today-focus";
import {
  useStudentAssignments,
  useStudentCourses,
} from "@/features/student/student-queries";
import { useStudentWrongQuestions } from "@/features/student/student-records-queries";
import {
  StudentAssignmentCard,
  StudentCourseCard,
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentSectionLink,
  StudentSectionTitle,
} from "@/features/student/student-ui";
import { MAX_HOME_PINNED_CARDS, selectPinnedShelf, usePinnedIds } from "@/features/student/course-pin-store";
import { loadWrongMasteryStandard } from "@/features/student/wrong-mastery";
import { portalCapabilitiesOf } from "@/portals/registry";

/**
 * v11 纸墨问候区：移除旧版刺眼蓝色渐变横幅，采用画布原生纸墨字阶与细线分隔，
 * 在日光 / 暖纸 / 深夜三套主题下恒保 >= 4.5:1 对比度。
 */
function GreetingHeader({
  title,
  summary,
}: {
  title: string;
  summary: string;
}) {
  return (
    <section
      aria-label="今日概览"
      className="border-b border-[var(--border-hairline)] pb-4"
    >
      <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-foreground sm:text-2xl">
        {title}
      </h1>
      <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
        {summary}
      </p>
    </section>
  );
}

/** 错题本概览卡：采用 v11 柔和语义色块，彻底去除荧光橙绿背景 */
function WrongQuestionsOverview({
  wrongQuery,
  counts,
}: {
  wrongQuery: ReturnType<typeof useStudentWrongQuestions>;
  counts: StudentWrongCounts | null;
}) {
  const routes = usePortalRoutes();

  if (wrongQuery.isPending) {
    return (
      <Skeleton
        role="status"
        aria-label="正在加载错题本"
        className="h-32 w-full rounded-xl border border-[var(--border-hairline)]"
      />
    );
  }
  if (wrongQuery.isError || counts === null) {
    return (
      <StudentErrorPanel
        title="错题本加载失败"
        message={
          wrongQuery.error instanceof Error
            ? wrongQuery.error.message
            : "网络异常，请稍后重试"
        }
        onRetry={() => void wrongQuery.refetch()}
      />
    );
  }

  const { total, pending, conquered } = counts;
  return (
    <div className="flex flex-col gap-3.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      {total === 0 ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm font-semibold text-foreground">还没有错题</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            做错的题会自动收进这里，随时可以回来复习。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          <div aria-hidden className="grid grid-cols-2 gap-2.5">
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--status-warning-bg)] px-3.5 py-2.5">
              <p className="text-2xl font-semibold tabular-nums text-[var(--status-warning-fg)]">
                {pending}
              </p>
              <p className="mt-0.5 text-xs font-medium text-[var(--status-warning-fg)]">
                待复习
              </p>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--status-success-bg)] px-3.5 py-2.5">
              <p className="text-2xl font-semibold tabular-nums text-[var(--status-success-fg)]">
                {conquered}
              </p>
              <p className="mt-0.5 text-xs font-medium text-[var(--status-success-fg)]">
                已攻克
              </p>
            </div>
          </div>
          <p className="text-xs tabular-nums text-muted-foreground">
            待复习 {pending} 题 · 已攻克 {conquered} 题
          </p>
        </div>
      )}
      <Button
        asChild
        variant={pending > 0 ? "default" : "outline"}
        className="min-h-10 w-full"
      >
        <Link to={routes.learning("wrong")}>
          {pending > 0 ? "去复习" : "查看错题本"}
        </Link>
      </Button>
    </div>
  );
}

/** 班级学生右侧诊断报告卡片（对齐 v11 右栏「学情诊断报告」布局） */
function DiagnosticReportsCard() {
  return (
    <section aria-label="学情诊断报告">
      <div className="mb-2.5 flex items-center justify-between">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground">
          <FileBarChart2 aria-hidden className="size-3.5" />
          <span>学情诊断</span>
        </h2>
      </div>
      <Link
        to="/s/reports"
        className="group flex min-h-14 items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-sm shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="min-w-0 space-y-1">
          <p className="font-semibold text-foreground">AI 报告</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            查看老师保存的学习报告
          </p>
        </div>
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
        />
      </Link>
    </section>
  );
}

export default function StudentHomePage() {
  const routes = usePortalRoutes();
  const me = useStudentMe();
  const capabilities = portalCapabilitiesOf(
    "student",
    me.data?.accountKind ?? "personal",
  );
  const assignmentsQuery = useStudentAssignments({
    enabled: me.isSuccess && capabilities.assignments,
  });
  const coursesQuery = useStudentCourses();
  const wrongQuery = useStudentWrongQuestions({ includeResolved: true });
  const masteryStandard = useMemo(() => loadWrongMasteryStandard(), []);
  const pinScope = `student:${me.data?.id ?? "guest"}`;
  const { pinnedIds, isPinned } = usePinnedIds(pinScope);
  const courseShelf = useMemo(
    () => selectPinnedShelf(coursesQuery.data?.courses ?? [], pinnedIds, MAX_HOME_PINNED_CARDS),
    [coursesQuery.data?.courses, pinnedIds],
  );

  const focus = useMemo(
    () =>
      selectStudentTodayFocus({
        displayName: me.data?.displayName,
        assignmentsEnabled: capabilities.assignments,
        assignments: assignmentsQuery.data?.assignments,
        wrongQuestions: wrongQuery.data?.questions,
        masteryStandard,
      }),
    [
      me.data?.displayName,
      capabilities.assignments,
      assignmentsQuery.data?.assignments,
      wrongQuery.data?.questions,
      masteryStandard,
    ],
  );

  const coursesSection = (
    <section aria-labelledby="home-courses" className="min-w-0">
      <StudentSectionTitle
        id="home-courses"
        icon={<School aria-hidden />}
        title={courseShelf.hasOverflow ? "常学课程" : "我的课程"}
        {...(courseShelf.totalCount > 0 ? { count: courseShelf.totalCount } : {})}
        action={
          <div className="flex items-center gap-1">
            {courseShelf.hasOverflow ? (
              <StudentSectionLink to={routes.learning("courses")}>
                查看全部 {courseShelf.totalCount} 门
              </StudentSectionLink>
            ) : null}
            <Link
              to={routes.learning("lectures")}
              className="inline-flex min-h-9 pointer-coarse:min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BookOpen aria-hidden className="size-3.5 shrink-0" />
              按讲义浏览
            </Link>
          </div>
        }
      />

      {coursesQuery.isPending && (
        <StudentListSkeleton label="正在加载课程" rows={2} />
      )}
      {coursesQuery.isError && (
        <StudentErrorPanel
          title="课程加载失败"
          message={
            coursesQuery.error instanceof Error
              ? coursesQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void coursesQuery.refetch()}
        />
      )}
      {coursesQuery.data &&
        (coursesQuery.data.courses.length === 0 ? (
          <StudentEmptyState
            compact
            icon={<School />}
            title="还没有加入课程"
            description={
              capabilities.assignments
                ? "老师把你加入课程后，这里的讲义和练习会自动出现。"
                : "切换到管理视角创建课程、导入资料，就能在这里开始学习。"
            }
          />
        ) : (
          <ul
            data-testid="student-home-course-shelf"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"
          >
            {courseShelf.shelfItems.map((course) => (
              <StudentCourseCard
                key={course.id}
                course={course}
                pinned={isPinned(course.id)}
              />
            ))}
          </ul>
        ))}
    </section>
  );

  return (
    <PageShellContainer width="standard" className="flex flex-col gap-6 pb-6">
      <GreetingHeader
        title={focus.greetingTitle}
        summary={focus.greetingSummary}
      />

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_312px] lg:items-start xl:grid-cols-[minmax(0,1fr)_336px]">
        {/* 主行动栏：优先待办作业 + 我的课程双列卡片 */}
        <div className="flex min-w-0 flex-col gap-8">
          {capabilities.assignments && (
            <section aria-labelledby="home-assignments" className="min-w-0">
              <StudentSectionTitle
                id="home-assignments"
                icon={<ClipboardList aria-hidden />}
                title="我的作业"
                action={
                  <StudentSectionLink to={routes.learning("assignments")}>
                    查看全部
                  </StudentSectionLink>
                }
                {...(focus.todoCount !== null && focus.todoCount > 0
                  ? { count: focus.todoCount }
                  : {})}
              />

              {assignmentsQuery.isPending && (
                <StudentListSkeleton label="正在加载作业" rows={2} />
              )}
              {assignmentsQuery.isError && (
                <StudentErrorPanel
                  title="作业加载失败"
                  message={
                    assignmentsQuery.error instanceof Error
                      ? assignmentsQuery.error.message
                      : "网络异常，请稍后重试"
                  }
                  onRetry={() => void assignmentsQuery.refetch()}
                />
              )}
              {assignmentsQuery.data &&
                (focus.todoAssignments?.length === 0 ? (
                  <StudentEmptyState
                    compact
                    icon={<ClipboardList />}
                    title="现在没有待完成的作业"
                    description={
                      assignmentsQuery.data.assignments.length > 0
                        ? "已完成的作业可以在“我的作业”中查看。"
                        : "老师布置作业后会出现在这里，也可以先去课程里看看讲义。"
                    }
                    action={
                      <StudentSectionLink to={routes.learning("courses")}>
                        去课程看看
                      </StudentSectionLink>
                    }
                  />
                ) : (
                  <ul
                    aria-label="最近待完成作业"
                    className="flex flex-col gap-3"
                  >
                    {focus.featuredTodo.map((assignment, index) => (
                      <StudentAssignmentCard
                        key={assignment.id}
                        assignment={assignment}
                        ctaVariant={
                          index === 0 || assignment.status === "in_progress"
                            ? "default"
                            : "outline"
                        }
                      />
                    ))}
                  </ul>
                ))}
            </section>
          )}

          {coursesSection}
        </div>

        {/* 右侧复盘与诊断侧栏：错题本概览 + AI 学习报告 */}
        <aside
          aria-label="复盘与学情概览"
          className="flex min-w-0 flex-col gap-6 lg:border-s lg:border-[var(--border-hairline)] lg:ps-7"
        >
          <section aria-labelledby="home-wrong">
            <StudentSectionTitle
              id="home-wrong"
              icon={<BookX aria-hidden />}
              title="错题本"
            />
            <WrongQuestionsOverview
              wrongQuery={wrongQuery}
              counts={focus.wrongCounts}
            />
          </section>

          {me.data?.accountKind === "class" && <DiagnosticReportsCard />}
        </aside>
      </div>
    </PageShellContainer>
  );
}
