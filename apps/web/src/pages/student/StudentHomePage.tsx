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
import {
  buildPinScopeKey,
  MAX_HOME_PINNED_CARDS,
  selectPinnedShelf,
  usePinnedIds,
} from "@/features/courses/course-pin-store";
import {
  useOptionalPortalRuntime,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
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
import { loadWrongMasteryStandard } from "@/features/student/wrong-mastery";
import { UI_COPY } from "@/lib/copy";
import { portalCapabilitiesOf } from "@/portals/registry";

/**
 * 单轴叙事问候区：保留问候语与今日摘要，班级学生右侧嵌入安静的 AI 报告胶囊入口。
 */
function GreetingHeader({
  title,
  summary,
  showReportsLink,
}: {
  title: string;
  summary: string;
  showReportsLink: boolean;
}) {
  return (
    <header
      aria-label="今日概览"
      className="flex flex-col gap-3 border-b border-[var(--border-hairline)] pb-4 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="min-w-0">
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-foreground sm:text-2xl">
          {title}
        </h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          {summary}
        </p>
      </div>
      {showReportsLink ? (
        <Link
          to="/s/reports"
          className="inline-flex min-h-8 pointer-coarse:min-h-11 w-fit shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-card px-3 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <FileBarChart2
            aria-hidden
            className="size-3.5 shrink-0 text-[var(--brand,#3b5bdb)]"
          />
          <span>AI 报告</span>
          <ChevronRight aria-hidden className="size-3 shrink-0 opacity-70" />
        </Link>
      ) : null}
    </header>
  );
}

/**
 * 错题本极细分割线单行复盘条：去除大色块双盒，单行呈现待复习/已攻克计数与复习入口。
 */
function WrongQuestionsReviewRow({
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
        className="h-14 w-full rounded-xl border border-[var(--border-hairline)]"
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
    <div className="flex flex-col gap-3 border-y border-border/60 py-3.5 sm:flex-row sm:items-center sm:justify-between">
      {total === 0 ? (
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-sm font-medium text-foreground">还没有错题</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            做错的题会自动收进这里，随时可以回来复习。
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className={
              pending > 0
                ? "size-2 shrink-0 rounded-full bg-[var(--status-warning-fg)]"
                : "size-2 shrink-0 rounded-full bg-[var(--status-success-fg)]"
            }
          />
          <p className="text-sm font-medium tabular-nums text-foreground">
            待复习 {pending} 题 · 已攻克 {conquered} 题
          </p>
        </div>
      )}
      <Button
        asChild
        size="sm"
        variant={pending > 0 ? "default" : "outline"}
        className="min-h-9 pointer-coarse:min-h-11 w-full shrink-0 px-3.5 sm:w-auto"
      >
        <Link to={routes.learning("wrong")}>
          {pending > 0 ? "去复习" : "查看错题本"}
        </Link>
      </Button>
    </div>
  );
}

export default function StudentHomePage() {
  const routes = usePortalRoutes();
  const runtime = useOptionalPortalRuntime();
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
  const masteryStandard = useMemo(
    () => runtime?.clients.wrongQuestionResolution ?? loadWrongMasteryStandard(),
    [runtime?.clients.wrongQuestionResolution],
  );

  const studentId =
    me.data?.id ??
    (runtime?.subject?.type === "student" ? runtime.subject.id : undefined);
  const pinScope = buildPinScopeKey("student", studentId);
  const { pinnedIds, isPinned } = usePinnedIds(pinScope);
  const courseShelf = useMemo(
    () =>
      selectPinnedShelf(
        coursesQuery.data?.courses ?? [],
        pinnedIds,
        MAX_HOME_PINNED_CARDS,
      ),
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

  return (
    <PageShellContainer
      width="standard"
      className="mx-auto flex max-w-[880px] flex-col gap-7 pb-8"
    >
      <GreetingHeader
        title={focus.greetingTitle}
        summary={focus.greetingSummary}
        showReportsLink={me.data?.accountKind === "class"}
      />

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
              <ul aria-label="最近待完成作业" className="flex flex-col gap-2.5">
                {focus.featuredTodo.map((assignment, index) => (
                  <StudentAssignmentCard
                    key={assignment.id}
                    assignment={assignment}
                    variant={index === 0 ? "focal" : "row"}
                    className={
                      index > 0
                        ? "border-t border-border/60 last:border-b last:border-border/60"
                        : undefined
                    }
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

      <section aria-labelledby="home-wrong" className="min-w-0">
        <StudentSectionTitle
          id="home-wrong"
          icon={<BookX aria-hidden />}
          title="错题本"
        />
        <WrongQuestionsReviewRow
          wrongQuery={wrongQuery}
          counts={focus.wrongCounts}
        />
      </section>

      <section aria-labelledby="home-courses" className="min-w-0">
        <StudentSectionTitle
          id="home-courses"
          icon={<School aria-hidden />}
          title={
            courseShelf.hasOverflow
              ? UI_COPY.courseWorkbench.studentShelfOverflowTitle
              : UI_COPY.courseWorkbench.studentShelfDefaultTitle
          }
          {...(courseShelf.totalCount > 0
            ? { count: courseShelf.totalCount }
            : {})}
          action={
            <div className="flex flex-wrap items-center gap-1">
              {courseShelf.hasOverflow ? (
                <StudentSectionLink to={routes.learning("courses")}>
                  查看全部 {courseShelf.totalCount} 门
                </StudentSectionLink>
              ) : null}
              <Link
                to={routes.learning("lectures")}
                className="inline-flex min-h-8 pointer-coarse:min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <BookOpen aria-hidden className="size-3.5 shrink-0" />
                按讲义浏览
              </Link>
            </div>
          }
        />

        {(coursesQuery.isPending ||
          (pinScope === null &&
            (coursesQuery.data?.courses.length ?? 0) > 0)) && (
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
          ) : pinScope !== null ? (
            <ul
              data-testid="student-home-course-shelf"
              className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3"
            >
              {courseShelf.shelfItems.map((course) => (
                <StudentCourseCard
                  key={course.id}
                  course={course}
                  pinned={isPinned(course.id)}
                />
              ))}
            </ul>
          ) : null)}
      </section>
    </PageShellContainer>
  );
}
