import type { StudentUnitLandingData } from "@tutor/contract";
import {
  ArrowLeft,
  Dumbbell,
  Play,
  RotateCcw,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { Button } from "@/components/ui/button";
import {
  } from "@/components/ui/dialog";
import {
  useStartCourseAttempt,
  useStudentUnitLanding,
  workflowStartOptions,
} from "@/features/practice-prefs/practice-start-queries";
import { setAttemptStartLayoutIntent } from "@/features/practice-prefs/attempt-start-intent";
import {
  readAutoSubmitChoice,
  saveAutoSubmitChoice,
} from "@/features/practice-prefs/choice-submit-mode";
import { ChoiceSubmitOptions } from "@/features/practice-prefs/ChoiceSubmitOptions";
import {
  getPracticePreference,
  usePracticePreference,
} from "@/features/practice-prefs/practice-preference-store";
import {
  practiceLayoutLabel,
  practiceLayoutOptions,
  practiceRhythmLabel,
} from "@/features/practice-prefs/practice-protocol";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import {
  initialTimeLimitOf,
  TimeLimitPicker,
  timeLimitStartOption,
} from "@/features/practice-prefs/TimeLimitPicker";
import { LocalAttemptStartFailure } from "@/features/persistence/LocalAttemptArchive";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import {
  PRACTICE_QUESTION_TYPE_LABELS,
  PracticeAccessDeniedCard,
  PracticeAttemptHistorySection,
  PracticeRestartConfirmDialog,
} from "@/features/student/StudentPracticeLandingShell";
import {
  StudentErrorPanel,
  StudentListSkeleton,
} from "@/features/student/student-ui";
import { ApiError } from "@/lib/api-response";


/**
 * /s/courses/:id/units/:unitId 单元落地页（T2A.6，D10）：
 * - 单元信息：标题/主题/题数/题型分布 + 首次/最近/最佳题数汇总；
 * - 入口三态：开始练习（从未做）/ 继续作答（存在未交卷作答 → 直接进答题页）/
 *   再做一次（已交卷后，确认「将开始第 n+1 次，从空白开始」）；
 * - 历次记录列表：点击进入该次结果视图（只读，/s/attempts/:attemptId）。
 * 越权（D22）：非成员/课程归档 → 403 COURSE_ACCESS_DENIED（中文引导）；
 * 课程或条目不可见 → 404（不暴露存在性）。
 */

/**
 * 选择器初值链（裁决⑨）：已保存偏好 → 单元推荐 → 缺省（列表/逐题）。
 * 两处消费（单一出处）：挂载 useState 初值 + 未绑定→已绑定对齐 effect（闸门 B1）。
 */
function initialSelectionOf(
  recommendation: StudentUnitLandingData["practiceRecommendation"],
): { layout: "list" | "single"; feedback: "per_question" | "after_attempt" } {
  const saved = getPracticePreference();
  return {
    layout: saved.layout ?? recommendation?.layout ?? "list",
    feedback: saved.feedback ?? recommendation?.feedback ?? "per_question",
  };
}

/** 再做一次的确认弹层（D10：新一次从空白开始） */
function RedoConfirmDialog({
  open,
  nextAttemptNo,
  restarting,
  busy,
  invalidTimeLimit,
  onConfirm,
  onCancel,
  onClosed,
  error,
}: {
  open: boolean;
  nextAttemptNo: number;
  restarting: boolean;
  busy: boolean;
  invalidTimeLimit: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onClosed: () => void;
  error: string | null;
}) {
  return (
    <PracticeRestartConfirmDialog
      open={open}
      mode={restarting ? "clear_restart" : "redo"}
      nextAttemptNo={nextAttemptNo}
      busy={busy}
      confirmDisabled={invalidTimeLimit}
      error={error}
      onConfirm={onConfirm}
      onCancel={onCancel}
      onClosed={onClosed}
    />
  );
}

export default function StudentCourseUnitPage() {
  const routes = usePortalRoutes();

  const { id: courseId = "", unitId = "" } = useParams<{
    id: string;
    unitId: string;
  }>();
  const navigate = useNavigate();
  const landingQuery = useStudentUnitLanding(courseId, unitId);

  const accessDenied =
    landingQuery.error instanceof ApiError &&
    landingQuery.error.code === "COURSE_ACCESS_DENIED";
  const notVisible =
    landingQuery.error instanceof ApiError && landingQuery.error.status === 404;

  if (landingQuery.isPending) {
    return <StudentListSkeleton label="正在加载练习" />;
  }
  if (landingQuery.isError) {
    if (accessDenied) {
      return (
        <PageShellContainer width="reading">
          <PracticeAccessDeniedCard
            title="暂时看不到这个练习"
            description="你可能已被移出这门课，或课程已结束归档。有疑问请联系老师。"
            backTo={routes.learning("courses")}
            backLabel="返回我的课程"
          />
        </PageShellContainer>
      );
    }
    return (
      <StudentErrorPanel
        title={notVisible ? "练习还没有开放" : "练习加载失败"}
        message={
          notVisible
            ? "这个练习可能还未发布或已被移除，可以先看看课程里的其他内容。"
            : landingQuery.error instanceof Error
              ? landingQuery.error.message
              : "网络异常，请稍后重试"
        }
        onRetry={
          notVisible
            ? () => void navigate(routes.learning("courses"))
            : () => void landingQuery.refetch()
        }
      />
    );
  }

  // 数据就绪后挂载子组件：选择器 useState 初值才能读到单元推荐与本机偏好
  return (
    <UnitLandingView
      courseId={courseId}
      unitId={unitId}
      landing={landingQuery.data}
    />
  );
}

/** 做题方式反馈节奏两枚选项（标签复用 practiceRhythmLabel 单一出处） */
const rhythmOptions = ["per_question", "after_attempt"] as const;

/**
 * 单元落地视图（数据就绪后挂载；M5-D3 裁决⑨）：
 * - 呈现单元推荐标注（布局与节奏标签，同源 practiceLayoutLabel/RhythmLabel）；
 * - 两枚选择器初值 = 已保存偏好 → 单元推荐 → 缺省（列表/逐题）；显式点选后
 *   本次访问内恒定（无 effect 拉扯）；
 * - 「开始练习」仅显式触碰节奏选择器才发 feedbackMode（显式选择恒最高），
 *   未触碰维持 M5-D2 建卷裁决链（学生偏好 → 单元推荐 → 教师约束，服务端裁决）；
 * - 布局当前值恒经一次性 transient 传作答页（不经服务端，硬刷新回落本机偏好）。
 */
function UnitLandingView({
  courseId,
  unitId,
  landing,
}: {
  courseId: string;
  unitId: string;
  landing: StudentUnitLandingData;
}) {
  const routes = usePortalRoutes();

  const navigate = useNavigate();
  const startAttempt = useStartCourseAttempt(courseId, unitId);
  const redoTriggerRef = useRef<HTMLButtonElement>(null);
  const [redoOpen, setRedoOpen] = useState(false);
  const [restartTarget, setRestartTarget] = useState<string | null>(null);

  const summary = landing.summary;
  const draft = landing.attempts.find((attempt) => attempt.status === "draft");
  const hasDraft = summary?.hasDraft === true;
  const submittedCount = summary?.submittedCount ?? 0;
  const nextAttemptNo =
    Math.max(0, ...landing.attempts.map((attempt) => attempt.attemptNo)) + 1;
  const [choiceOverride, setChoiceOverride] = useState<boolean | null>(null);
  const autoSubmitChoice =
    choiceOverride ??
    (draft !== undefined && readAutoSubmitChoice(draft.attemptId));
  const busy = startAttempt.isPending;

  // 初值链：已保存偏好 → 单元推荐 → 缺省；子组件在落地数据到达后挂载，
  // useState 初值可安全读取推荐；本机偏好若绑定晚到由下方对齐 effect 补
  const [selected, setSelected] = useState(() =>
    initialSelectionOf(landing.practiceRecommendation),
  );
  // 节奏是否被显式触碰：未触碰不携 feedbackMode（M5-D2 链不因本页中断）
  const [rhythmTouched, setRhythmTouched] = useState(false);
  // 模块 2 限时测试：初值取单元推荐时长（有则默认开启）；继续作答时不生效
  const recommendedMinutes = landing.practiceRecommendation?.timeLimitMinutes;
  const [timeLimit, setTimeLimit] = useState(() =>
    initialTimeLimitOf(recommendedMinutes),
  );

  // 闸门 B1（M3-D1.5 同款竞态）：硬刷新时布局层的账号绑定 effect 晚于本组件
  // 首渲染，初值链可能读到未绑定 store——已保存偏好被错过退化为 推荐??缺省，
  // 而点击「开始」时 store 已绑定、workflowStartOptions 照发已保存节奏，
  // 展示预选与实际建卷不一致。store 从未绑定变已绑定的那一刻按初值链对齐
  // 一次；任一选择器被显式触碰后不再拉扯（裁决⑨「显式点选后本次访问内
  // 恒定」；换绑与解绑不对齐）。
  const explicitSelectionRef = useRef(false);
  const { accountId: boundAccountId } = usePracticePreference();
  const prevBoundAccountRef = useRef(boundAccountId);
  useEffect(() => {
    const previous = prevBoundAccountRef.current;
    prevBoundAccountRef.current = boundAccountId;
    if (previous !== null || boundAccountId === null) return;
    if (explicitSelectionRef.current) return;
    setSelected(initialSelectionOf(landing.practiceRecommendation));
  }, [boundAccountId, landing.practiceRecommendation]);

  const enterAttempt = (attemptId: string) => {
    void navigate(routes.learning(`attempts/${attemptId}`));
  };

  const timeLimitOption = timeLimitStartOption(timeLimit);
  const onStart = (restartAttemptId?: string) => {
    // 新建卷（首次 / 再做 / 清空重做）才带限时；继续作答取回原卷，服务端忽略
    const timed =
      hasDraft && restartAttemptId === undefined ? {} : timeLimitOption;
    if (timed === null) return;
    const timedOn = timed.timeLimitMinutes !== undefined;
    startAttempt.mutate(
      rhythmTouched || restartAttemptId !== undefined || timedOn
        ? {
            ...workflowStartOptions(),
            ...(rhythmTouched ? { feedbackMode: selected.feedback } : {}),
            ...(restartAttemptId !== undefined ? { restartAttemptId } : {}),
            ...timed,
          }
        : undefined,
      {
        onSuccess: (attempt) => {
          // 建卷成功才写一次性 transient（含继续作答/再做一次路径，三入口
          // 统一；闸门 A1）：失败/中断不得残留——模块级值永不过期，会劫持
          // 之后任意无关作答的初始布局（裁决⑨「一次性」变「下一次消费」）
          setAttemptStartLayoutIntent(selected.layout);
          if (choiceOverride !== null || attempt.id !== draft?.attemptId) {
            saveAutoSubmitChoice(attempt.id, autoSubmitChoice);
          }
          enterAttempt(attempt.id);
        },
      },
    );
  };

  const recommendation = landing.practiceRecommendation;
  const recommendationParts =
    recommendation === null
      ? []
      : [
          recommendation.layout !== undefined
            ? practiceLayoutLabel(recommendation.layout)
            : null,
          recommendation.feedback !== undefined
            ? practiceRhythmLabel(recommendation.feedback)
            : null,
        ].filter((part) => part !== null);
  // 空推荐（practice: {} 契约合法）join 得空串，不得按非 null 过渲染门出
  // 「本单元推荐：」悬空标签（M6 闸门 A3）
  const recommendationText =
    recommendationParts.length > 0 ? recommendationParts.join(" · ") : null;

  const typeBadges = Object.entries(landing.typeDistribution)
    .map(([type, count]) => `${PRACTICE_QUESTION_TYPE_LABELS[type] ?? type} ${count}`)
    .join(" · ");

  return (
    <PageShellContainer as="section" width="reading" aria-label="单元练习" className="flex flex-col gap-4">
      <header className="flex items-center gap-2">
        <Link
          to={routes.learning(`courses/${courseId}`)}
          aria-label="返回课程目录"
          className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ArrowLeft aria-hidden className="size-5" />
        </Link>
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            课程：{landing.courseName}
          </p>
          <h1 className="flex items-center gap-2 truncate text-xl font-semibold text-foreground">
            <span
              aria-hidden
              className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
            >
              <Dumbbell className="size-4" />
            </span>
            <span className="truncate">{landing.title}</span>
          </h1>
        </div>
      </header>

      {/* 单元信息卡：题数/题型分布/作答表现 + 做题方式选择 + 入口按钮 */}
      <div className="flex flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)] sm:p-6">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span>
            共 <b className="text-primary">{landing.questionCount}</b> 题
          </span>
          {typeBadges !== "" && (
            <span className="text-xs text-muted-foreground">{typeBadges}</span>
          )}
        </div>
        {summary !== null && submittedCount > 0 && (
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {[
              { label: "首次", value: summary.firstResultCounts },
              { label: "最近", value: summary.latestResultCounts },
              { label: "最佳", value: summary.bestResultCounts },
            ].map((tile) => (
              <div
                key={tile.label}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-xl bg-muted/60 px-3 py-2.5 sm:flex-col sm:items-start"
              >
                <dt className="text-xs text-muted-foreground">
                  {tile.label}表现
                </dt>
                <dd className="m-0 text-sm font-semibold tabular-nums">
                  {formatResultCounts(tile.value)}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {summary !== null && submittedCount > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>已做 {summary.count} 次</span>

            {summary.pendingCount > 0 && (
              <span className="rounded-md border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-2 py-0.5 font-medium text-[var(--status-warning-fg)]">
                有 {summary.pendingCount} 题待批
              </span>
            )}
          </div>
        )}

        {/* 开始前做题方式选择（M5-D3）：推荐只做标注，授权结论仍由服务端
            建卷 resolver 裁决；触控目标 ≥44px */}
        <div className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-3.5">
          <p className="text-xs text-muted-foreground">
            做题方式
            {recommendationText !== null && (
              <span> · 本单元推荐：{recommendationText}</span>
            )}
          </p>
          <fieldset className="grid min-w-0 gap-2 sm:grid-cols-2">
            <legend className="sr-only">选择做题布局</legend>
            {practiceLayoutOptions.map(({ value, title }) => (
              <label
                key={value}
                className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 outline-none has-focus-visible:ring-3 has-focus-visible:ring-ring/50 ${
                  selected.layout === value
                    ? "border-primary bg-[var(--surface-selected)]"
                    : "border-[var(--border-hairline)] bg-card hover:bg-[var(--surface-hover)]"
                }`}
              >
                <input
                  className="size-4 shrink-0 accent-primary"
                  type="radio"
                  name="practice-start-layout"
                  value={value}
                  checked={selected.layout === value}
                  onChange={() => {
                    explicitSelectionRef.current = true;
                    setSelected((prev) => ({ ...prev, layout: value }));
                  }}
                />
                <span className="text-sm font-medium">{title}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="grid min-w-0 gap-2 sm:grid-cols-2">
            <legend className="sr-only">选择反馈节奏</legend>
            {rhythmOptions.map((value) => (
              <label
                key={value}
                className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 outline-none has-focus-visible:ring-3 has-focus-visible:ring-ring/50 ${
                  selected.feedback === value
                    ? "border-primary bg-[var(--surface-selected)]"
                    : "border-[var(--border-hairline)] bg-card hover:bg-[var(--surface-hover)]"
                }`}
              >
                <input
                  className="size-4 shrink-0 accent-primary"
                  type="radio"
                  name="practice-start-rhythm"
                  value={value}
                  checked={selected.feedback === value}
                  onChange={() => {
                    explicitSelectionRef.current = true;
                    setRhythmTouched(true);
                    setSelected((prev) => ({ ...prev, feedback: value }));
                  }}
                />
                <span className="text-sm font-medium">
                  {practiceRhythmLabel(value)}
                </span>
              </label>
            ))}
          </fieldset>
          <ChoiceSubmitOptions
            value={autoSubmitChoice}
            onChange={setChoiceOverride}
            disabled={selected.feedback !== "per_question"}
          />
          <p className="text-xs text-muted-foreground">
            进入练习后可在右上角「做题方式」调整。选中即提交仅在逐题反馈时生效。
          </p>
        </div>
        {/* 模块 2：限时测试（通用，学习者自选）；有进行中卷时只对「清空并重新作答」生效 */}
        <TimeLimitPicker
          value={timeLimit}
          recommended={recommendedMinutes}
          onChange={setTimeLimit}
        />

        {/* 入口：开始练习（从未做）/ 继续作答（有未交卷）/ 再做一次（确认后新建） */}
        <div className="flex flex-wrap items-center gap-3">
          {summary === null ? (
            <Button
              className="min-h-12 px-8 text-base"
              disabled={busy || timeLimitOption === null}
              onClick={() => onStart()}
              aria-label={`开始练习 ${landing.title}`}
            >
              <Play aria-hidden className="size-4" />
              {busy ? "正在开始…" : "开始练习"}
            </Button>
          ) : hasDraft ? (
            <>
              <Button
                className="min-h-12 px-8 text-base"
                disabled={busy}
                onClick={() => onStart()}
                aria-label="继续作答"
              >
                <Play aria-hidden className="size-4" />
                {busy && !redoOpen ? "正在打开…" : "继续作答"}
              </Button>
              {draft !== undefined && (
                <Button
                  variant="outline"
                  className="min-h-12 px-4 text-destructive"
                  ref={redoTriggerRef}
                  disabled={busy || timeLimitOption === null}
                  onClick={() => {
                    startAttempt.reset();
                    setRestartTarget(draft.attemptId);
                    setRedoOpen(true);
                  }}
                >
                  <RotateCcw aria-hidden className="size-4" />
                  清空并重新作答
                </Button>
              )}
            </>
          ) : (
            <Button
              className="min-h-12 px-8 text-base"
              ref={redoTriggerRef}
              disabled={busy || timeLimitOption === null}
              onClick={() => {
                startAttempt.reset();
                setRestartTarget(null);
                setRedoOpen(true);
              }}
              aria-label="再做一次"
            >
              <RotateCcw aria-hidden className="size-4" />
              再做一次
            </Button>
          )}
          {!redoOpen && startAttempt.isError && (
            <LocalAttemptStartFailure error={startAttempt.error} />
          )}
        </div>
      </div>

      <PracticeAttemptHistorySection
        attempts={landing.attempts}
        emptyText="还没有做过——从上面的按钮开始第一次练习。"
        itemAriaLabel={(attempt) => `查看第 ${attempt.attemptNo} 次记录`}
        onSelectAttempt={(attempt) => enterAttempt(attempt.attemptId)}
      />

      <RedoConfirmDialog
        open={redoOpen}
        nextAttemptNo={nextAttemptNo}
        restarting={restartTarget !== null}
        busy={busy}
        invalidTimeLimit={timeLimitOption === null}
        onClosed={() => redoTriggerRef.current?.focus()}
        error={
          startAttempt.isError
            ? startAttempt.error instanceof Error
              ? startAttempt.error.message
              : "开始失败，请稍后重试"
            : null
        }
        onConfirm={() => {
          onStart(restartTarget ?? undefined);
        }}
        onCancel={() => {
          startAttempt.reset();
          setRedoOpen(false);
        }}
      />
    </PageShellContainer>
  );
}
