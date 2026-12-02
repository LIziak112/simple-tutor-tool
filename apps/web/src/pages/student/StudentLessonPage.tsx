import { SelectionTutorPopover } from "@/components/patterns/SelectionTutorPopover";
import { useMemoQuickCaptureScope } from "@/features/memos/MemoQuickCapture";
import { useQuestionQuoteMemo } from "@/features/memos/QuestionMemoCapture";
import type {
  AttemptContextMaterial,
  AttemptQuestionPublic,
  HintOpenedEntry,
  LessonStartData,
} from "@tutor/contract";
import { attemptPhaseOf } from "@tutor/contract";
import { CheckCircle2, LoaderCircle, RotateCw } from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useParams, useSearchParams } from "react-router";
import { Button } from "@/components/ui/button";
import {
  } from "@/components/ui/dialog";
import {
  AttemptEditorNotice,
  AttemptEditorProvider,
  useAttemptEditor,
} from "@/features/answering/AttemptEditorContext";
import { questionBindings } from "@/features/answering/question-binding";
import { AttemptElapsedTime } from "@/features/attempt/AttemptElapsedTime";
import type { GroupContextSegment } from "@/features/attempt/attempt-context-view";
import { LessonResultLinks } from "@/features/attempt/LessonResultLinks";
import {
  EnabledCapabilitiesProvider,
  toEnabledCapabilities,
} from "@/features/capability/enabled-capabilities";
import {
  type HostLease,
  LearningHostContext,
} from "@/features/learning-context/learning-context-store";
import { useLearningContextPublisher } from "@/features/learning-context/use-learning-context-publisher";
import { CompletedLessonRestartDialog } from "@/features/lesson/CompletedLessonRestartDialog";
import { LessonDraftNotices } from "@/features/lesson/LessonDraftNotices";
import {
  LessonGroupBlock,
  LessonQuestionMaterials,
} from "@/features/lesson/LessonGroupBlock";
import { LessonHeaderBar as HeaderBar } from "@/features/lesson/LessonHeaderBar";
import { LessonQuestionCard } from "@/features/lesson/LessonQuestionCard";
import {
  isStaleLessonRestart,
  useLessonStart,
  useRestartLesson,
} from "@/features/lesson/lesson-queries";
import {
  type LessonQuestionSlot,
  lessonQuestionOrder,
} from "@/features/lesson/lesson-question-order";
import { useLessonAttempt } from "@/features/lesson/use-lesson-attempt";
import { useLessonGroupAnchors } from "@/features/lesson/use-lesson-group-anchors";
import { useLessonReadingPosition } from "@/features/lesson/use-lesson-reading-position";
import {
  ReadingOutlineDesktopSidebar,
  ReadingOutlineMobileDialog,
  ReadingOutlineTrigger,
} from "@/features/student/StudentReadingOutlineFrame";
import { extractOutline, type OutlineItem } from "@/features/markdown/outline";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import {
  LESSON_HEADING_SELECTOR,
  scrollToHeadingAt,
  useLectureSectionFocus,
} from "@/features/markdown/use-lecture-section-focus";
import { AttemptSnapshotScope } from "@/features/persistence/AttemptSnapshotScope";
import { LocalAttemptSnapshotConflictError } from "@/features/persistence/attempt-local-session";
import { LocalAttemptSnapshotConflictPanel } from "@/features/persistence/LocalAttemptArchive";
import { DraftSyncProvider } from "@/features/persistence/use-draft-sync";
import { LocalAttemptRecoveryNotice } from "@/features/persistence/use-local-attempt-activation";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { lessonHref } from "@/features/student/lesson-navigation";
import {
  StudentErrorPanel,
  StudentListSkeleton,
} from "@/features/student/student-ui";
import { useStudentWorkspace } from "@/features/student/student-workspace-layout";
import { useAiCompanionDock } from "@/features/student-ai/AiCompanionDock";
import { AiQueueButton } from "@/features/student-ai/AiQueueButton";
import { useDesktopViewport } from "@/lib/use-desktop-viewport";

/**
 * /s/lectures/:id/lesson/run 学生讲练作答页（2026-10 讲练一体；10-13 教师
 * 演示口径拆双页后本页承接 /lesson/run，入口/返回键统一指向落地页 /lesson）：
 * - 进入即幂等开卷（POST lesson/start——进行中取回同一份 draft、已完成取回
 *   最新那份，刷新安全不消耗 attemptNo）；?courseId= 课程上下文（返回键）；
 * - blocks 渲染：md 段 RichMarkdown 与题卡按讲义顺序交替（切段经
 *   data-lesson-md 限定目录标题采集范围——题干内的标题不进目录）；question
 *   槽按 questionId 绑定冻结题；孤儿冻结题（教师重导后不在当前 markdown）
 *   在页尾「本次练习其余题目」分组渲染（不丢失，方案决策 2）；
 * - QM-14 组段呈现：冻结上下文（/attempts/:id/context）经 groupSegmentsOfUnit
 *   单源解释成组段，组头+共享材料（LessonGroupBlock）在首个成员题卡之前
 *   渲染一次；context 失败/为空非阻断（材料列缺失不阻塞作答）；
 * - 目录：全部 md 段拼接 extractOutline（桌面 sticky 侧栏 / 窄屏弹层，
 *   LectureOutline 复用）；
 * - 顶部：标题 + 课程/讲练次数 + 草稿保存状态（教师演示口径：无「完成练习」
 *   与进度计数——讲练是老师讲解材料，收尾只在最后一题「显示答案」事务内
 *   自动发生）；已完成时「再做一次」（restart）与「查看结果」（/s/attempts/:id）；
 * - 三态齐全：加载骨架 / 错误（重试）/ 零题讲练页纯阅读提示。
 */

const LessonMarkdown = memo(RichMarkdown);
/** 空提示集（模块级稳定引用：题卡 memo 比较不因 `?? []` 每次新数组失效） */
const EMPTY_HINTS: readonly HintOpenedEntry[] = [];

export default function StudentLessonPage() {
  const routes = usePortalRoutes();

  useStudentWorkspace();
  const { id = "" } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const courseId = searchParams.get("courseId") ?? undefined;
  const lessonQuery = useLessonStart(id.length > 0 ? id : undefined, courseId);
  if (lessonQuery.error instanceof LocalAttemptSnapshotConflictError)
    return <LocalAttemptSnapshotConflictPanel error={lessonQuery.error} />;

  if (lessonQuery.isPending) {
    return <StudentListSkeleton label="正在打开讲练页" />;
  }
  if (lessonQuery.isError || lessonQuery.data === undefined) {
    return (
      <section aria-label="讲练页打开失败" className="flex flex-col gap-4">
        <HeaderBar
          title="讲练页"
          backTo={lessonHref(routes, id, courseId)}
          backLabel="返回讲练"
          actions={null}
          context={<span>讲练</span>}
        />
        <StudentErrorPanel
          title="讲练页打开失败"
          message={
            lessonQuery.error instanceof Error
              ? lessonQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void lessonQuery.refetch()}
        />
      </section>
    );
  }
  const data = lessonQuery.data;
  return (
    <>
      <LocalAttemptRecoveryNotice attemptId={data.attempt.id} />
      <AttemptSnapshotScope attempt={data.attempt}>
        {attemptPhaseOf(data.attempt) === "finished" ? (
          <LessonCompletedView data={data} courseId={courseId} lectureId={id} />
        ) : (
          <LessonAnswerView
            key={data.attempt.id}
            data={data}
            courseId={courseId}
            lectureId={id}
            refetch={lessonQuery.refetch}
          />
        )}
      </AttemptSnapshotScope>
    </>
  );
}

/** 顶部工具栏：所有尺寸随正文阅读收起，圈画模式固定。 */

/** 题槽：题目 + 全卷题号（0 起，孤儿排后）+ 是否孤儿冻结题 */
/** 讲练目录状态（页面顶部工具栏与正文共用一份：入口在顶部，目录在侧栏/弹层） */
interface LessonOutlineState {
  items: OutlineItem[];
  /** 目录重建键（md 段内容变化时重挂观察器与目录） */
  contentKey: string;
  /** 当前阅读节（与目录下标同源；null = 尚未确立） */
  currentIndex: number | null;
  open: boolean;
  setOpen: (value: boolean) => void;
  mobileOpen: boolean;
  setMobileOpen: (value: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  pendingHeadingRef: RefObject<number | null>;
  navigate: (index: number) => void;
}

/**
 * 讲练目录与当前阅读节（2026-10-30，#16910）：目录入口从「正文最底部的按钮」
 * 上移到页面顶部工具栏（对齐讲义阅读页），桌面侧栏与窄屏弹层共用同一份状态；
 * 分节观察用讲练选择器（[data-lesson-md]，题干里的标题既不进目录也不改高亮）。
 */
function useLessonOutline(data: LessonStartData): LessonOutlineState {
  const isDesktop = useDesktopViewport();
  const items = useMemo(
    () =>
      extractOutline(
        data.blocks
          .filter((block) => block.type === "md")
          .map((block) => (block.type === "md" ? block.md : ""))
          .join("\n\n"),
      ),
    [data.blocks],
  );
  const contentKey = useMemo(
    () => data.blocks.map((b) => (b.type === "md" ? b.md : "q")).join("¦"),
    [data.blocks],
  );
  const [open, setOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingHeadingRef = useRef<number | null>(null);
  useEffect(() => {
    if (isDesktop) setMobileOpen(false);
  }, [isDesktop]);
  useLectureSectionFocus({
    enabled: items.length > 0,
    selector: LESSON_HEADING_SELECTOR,
    sourceKey: contentKey,
    onSectionFocus: setCurrentIndex,
  });
  const navigate = useCallback(
    (index: number) => {
      if (!isDesktop) {
        // Radix 完成弹层关闭后再聚焦正文，避免焦点被模态圈闭抢回。
        pendingHeadingRef.current = index;
        setMobileOpen(false);
        return;
      }
      scrollToHeadingAt(LESSON_HEADING_SELECTOR, index);
    },
    [isDesktop],
  );
  return {
    items,
    contentKey,
    currentIndex,
    open,
    setOpen,
    mobileOpen,
    setMobileOpen,
    triggerRef,
    pendingHeadingRef,
    navigate,
  };
}

/** 顶部工具栏目录入口（与讲义阅读页同文案/同交互：桌面收起侧栏，窄屏开弹层） */
function LessonOutlineTrigger({ outline }: { outline: LessonOutlineState }) {
  const isDesktop = useDesktopViewport();
  return (
    <ReadingOutlineTrigger
      hasItems={outline.items.length > 0}
      isDesktop={isDesktop}
      desktopOpen={outline.open}
      mobileOpen={outline.mobileOpen}
      desktopControlsId="lesson-desktop-outline"
      mobileControlsId="lesson-mobile-outline"
      triggerRef={outline.triggerRef}
      onToggleDesktop={() => outline.setOpen(!outline.open)}
      onOpenMobile={() => outline.setMobileOpen(true)}
    />
  );
}

/**
 * 正文：目录（md 段拼接）+ blocks 交替渲染 + 孤儿题分组。
 * renderCard 由两个视图注入（作答卡带 handlers / 完成卡只读）；order 由
 * 父组件 useMemo 算好传入（两视图与题槽渲染同一份）。
 */
function LessonBody({
  learningLease,
  data,
  order,
  renderCard,
  anchors,
  soloMaterials,
  contextError,
  contextRetry,
  contextFetching,
  outline,
}: {
  learningLease: HostLease | null;
  data: LessonStartData;
  order: {
    ordered: LessonQuestionSlot[];
    byId: Map<string, LessonQuestionSlot>;
  };
  renderCard: (
    question: AttemptQuestionPublic,
    index: number,
    orphan: boolean,
  ) => ReactNode;
  /** QM-14：questionId → 首成员组段（组头+材料锚点）；缺省空映射零变化 */
  anchors?: ReadonlyMap<string, GroupContextSegment>;
  /** P1-2：questionId → 题级材料（solo 题自然阅读块）；缺省空映射零变化 */
  soloMaterials?: ReadonlyMap<string, readonly AttemptContextMaterial[]>;
  /** 冻结上下文加载失败（非阻断：材料列缺失不阻塞作答） */
  contextError?: string | null;
  contextRetry?: () => void;
  contextFetching?: boolean;
  /** 目录与当前阅读节（页面顶部工具栏共用同一份状态） */
  outline: LessonOutlineState;
}) {
  const isDesktop = useDesktopViewport();
  const orphans = order.ordered.filter((slot) => slot.orphan);
  /** blocks 渲染键：md 段按内容（同名去重）、题槽按 questionId（不用数组下标） */
  const blockKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return data.blocks.map((block) => {
      if (block.type === "question") return `q-${block.questionId}`;
      const base = `md-${block.md.slice(0, 80)}`;
      const occurrence = (seen.get(base) ?? 0) + 1;
      seen.set(base, occurrence);
      return occurrence === 1 ? base : `${base}-${occurrence}`;
    });
  }, [data.blocks]);

  const body = (
    <div className="flex min-w-0 flex-col gap-5 lg:flex-row lg:items-start">
      {isDesktop && outline.open && outline.items.length > 0 ? (
        <ReadingOutlineDesktopSidebar
          id="lesson-desktop-outline"
          title="讲练目录"
          asNav
          items={outline.items}
          contentKey={outline.contentKey}
          currentIndex={outline.currentIndex}
          onNavigate={outline.navigate}
        />
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col gap-4">
        {/* 冻结上下文加载失败（QM-14）：非阻断提示 + 重试（题面不依赖本载荷） */}
        {contextError !== null && contextError !== undefined && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-4"
          >
            <p className="min-w-0 text-sm">{contextError}</p>
            {contextRetry !== undefined && (
              <Button
                variant="outline"
                className="min-h-11"
                disabled={contextFetching ?? false}
                onClick={contextRetry}
              >
                重试加载共享材料
              </Button>
            )}
          </div>
        )}
        {/* blocks：md 段与题卡按讲义顺序交替 */}
        {data.blocks.map((block, blockIndex) => {
          if (block.type === "md") {
            return (
              <section
                key={blockKeys[blockIndex]}
                data-lesson-md
                aria-label="讲义段落"
                className="rounded-xl border border-[var(--border-hairline)] bg-card px-5 py-6 shadow-[var(--card-shadow)] sm:px-7 lg:px-8"
              >
                <LessonMarkdown source={block.md} className="lecture-body" />
              </section>
            );
          }
          const slot = order.byId.get(block.questionId);
          const anchor =
            slot === undefined ? undefined : anchors?.get(slot.question.id);
          const soloBlock =
            slot === undefined || anchor !== undefined
              ? undefined
              : soloMaterials?.get(slot.question.id);
          return slot !== undefined ? (
            <Fragment key={`slot-${block.questionId}`}>
              {/* QM-14：首个组员题卡之前的组头+共享材料（单列流式呈现） */}
              {anchor !== undefined && (
                <LessonGroupBlock
                  group={anchor.group}
                  materials={anchor.materials}
                />
              )}
              {/* P1-2：solo 题级材料随题卡之前自然阅读（组员题级引用已并入组块） */}
              {soloBlock !== undefined && (
                <LessonQuestionMaterials materials={soloBlock} />
              )}
              {renderCard(slot.question, slot.index, slot.orphan)}
            </Fragment>
          ) : (
            // 题槽未冻结（重导新增的题）：本次练习按开卷内容进行，占位说明
            <p
              key={`slot-${block.questionId}`}
              className="rounded-xl border border-dashed border-[var(--border-control)] bg-[var(--surface-subtle)]/60 px-4 py-3 text-xs text-muted-foreground"
            >
              老师在讲练页里新增了题目；本次练习仍按开卷时的内容进行，完成后「再做一次」可以练到新题。
            </p>
          );
        })}

        {/* 孤儿冻结题（不在当前 markdown）：页尾分组，不丢失（方案决策 2） */}
        {orphans.length > 0 && (
          <section
            aria-labelledby="lesson-orphans"
            className="flex flex-col gap-3 rounded-xl border border-dashed border-[var(--border-control)] bg-[var(--surface-subtle)]/50 p-4"
          >
            <h2
              id="lesson-orphans"
              className="flex items-center gap-2 text-sm font-semibold text-foreground before:h-4 before:w-1 before:rounded-full before:bg-primary"
            >
              本次练习其余题目
            </h2>
            <p className="text-xs text-muted-foreground">
              老师更新了这份讲练页，这些题不在当前讲义里，但仍在你的本次练习中——照常作答即可。
            </p>
            <div className="flex flex-col gap-4">
              {orphans.map(({ question, index }) => {
                const anchor = anchors?.get(question.id);
                const soloBlock =
                  anchor === undefined
                    ? soloMaterials?.get(question.id)
                    : undefined;
                return (
                  <Fragment key={`orphan-${question.id}`}>
                    {/* QM-14：全孤儿组的组头+材料也随孤儿分组渲染（不丢共享材料） */}
                    {anchor !== undefined && (
                      <LessonGroupBlock
                        group={anchor.group}
                        materials={anchor.materials}
                      />
                    )}
                    {/* P1-2：孤儿 solo 题的题级材料同样不丢 */}
                    {soloBlock !== undefined && (
                      <LessonQuestionMaterials materials={soloBlock} />
                    )}
                    {renderCard(question, index, true)}
                  </Fragment>
                );
              })}
            </div>
          </section>
        )}
      </div>

      {outline.items.length > 0 ? (
        <ReadingOutlineMobileDialog
          id="lesson-mobile-outline"
          title="讲练目录"
          open={outline.mobileOpen}
          isDesktop={isDesktop}
          items={outline.items}
          contentKey={outline.contentKey}
          currentIndex={outline.currentIndex}
          headingSelector={LESSON_HEADING_SELECTOR}
          pendingHeadingRef={outline.pendingHeadingRef}
          triggerRef={outline.triggerRef}
          onOpenChange={outline.setMobileOpen}
          onNavigate={outline.navigate}
        />
      ) : null}
    </div>
  );
  return (
    <LearningHostContext value={learningLease}>{body}</LearningHostContext>
  );
}

/** 进行中卷（draft）：作答视图（伴学装配需要编辑器上下文，内容拆 Inner） */
function LessonAnswerView({
  data,
  courseId,
  lectureId,
  refetch,
}: {
  data: LessonStartData;
  courseId: string | undefined;
  lectureId: string;
  refetch: () => Promise<unknown>;
}) {
  const session = useLessonAttempt(data, { refetch });

  // 末题提交自动收尾：先切完成视图（refetch 落地后由页面级分支接管并卸载作答会话）
  if (session.attempt.status !== "draft") {
    return (
      <LessonCompletedView
        data={{
          ...data,
          attempt: session.attempt,
          released: { ...session.released },
          ...(session.summary !== null ? { summary: session.summary } : {}),
        }}
        courseId={courseId}
        lectureId={lectureId}
      />
    );
  }
  return (
    <AttemptEditorProvider>
      <DraftSyncProvider value={session.draftSyncContext}>
        <LessonAnswerInner
          data={data}
          courseId={courseId}
          lectureId={lectureId}
          session={session}
        />
      </DraftSyncProvider>
    </AttemptEditorProvider>
  );
}

/**
 * 作答视图内容（编辑器/草稿上下文内）：SAI-22 讲练 AI 伴学装配——
 * 身份（attempt + 题集）与阶段（当前作答题/编辑器/材料面）传共享 dock。
 * 当前来源由页面publisher把已有阅读位置与显式题卡动作发布到公共仓；
 * Dock只消费该仓，不再维护另一份AI当前题（题级完成仍由服务端status裁决）。
 * 材料面收窄：讲练题卡无圈画层 → 只呈纸面（草稿/正式手写）。
 */
function LessonAnswerInner({
  data,
  courseId,
  lectureId,
  session,
}: {
  data: LessonStartData;
  courseId: string | undefined;
  lectureId: string;
  session: ReturnType<typeof useLessonAttempt>;
}) {
  const routes = usePortalRoutes();

  const attemptId = session.attemptId;
  const capabilities = useMemo(
    () => toEnabledCapabilities(data.enabledCapabilities),
    [data.enabledCapabilities],
  );
  const order = useMemo(() => lessonQuestionOrder(data), [data]);
  const editor = useAttemptEditor(null);
  const [readingQuestionId, setReadingQuestionId] = useState<string | null>(
    null,
  );
  const learningQuestions = useMemo(
    () => order.ordered.map((slot) => slot.question),
    [order],
  );
  const publisher = useLearningContextPublisher({
    route: attemptId,
    surface: "lesson",
    questions: learningQuestions,
    title: data.lecture.title,
    attemptStatus: data.attempt.status,
    observedId: readingQuestionId,
    isEditing: (id) =>
      editor?.getActive()?.questionId === id ||
      editor?.getPaper()?.questionId === id,
  });
  // QM-14：组段呈现（作答态与完成回看同一组锚点；context 失败非阻断）
  const {
    anchors,
    soloMaterials,
    contextError,
    contextRetry,
    contextFetching,
  } = useLessonGroupAnchors(attemptId, order, data.attempt.frozenAt);
  const questionIds = useMemo(
    () => data.questions.map((question) => question.id),
    [data.questions],
  );
  const total = data.questions.length;

  const outline = useLessonOutline(data);
  const answerArticleRef = useRef<HTMLElement>(null);
  const memoScope = useMemoQuickCaptureScope();
  const quoteQuestionMemo = useQuestionQuoteMemo({
    attemptId,
    surface: "lesson",
    lease: publisher.lease,
    fallbackQuestionId: readingQuestionId,
  });
  const cardElements = useRef(new Map<string, HTMLElement>());
  // 阅读位置：按作答卷保存「读到哪一节/哪道题」，重进本页自动回到原位。
  useLessonReadingPosition({
    attemptId,
    cards: cardElements,
    onCurrent: setReadingQuestionId,
  });
  const onCardElement = useCallback(
    (questionId: string, el: HTMLElement | null) => {
      if (el === null) cardElements.current.delete(questionId);
      else cardElements.current.set(questionId, el);
    },
    [],
  );
  const indexById = useMemo(
    () =>
      new Map(
        order.ordered.map((slot, i) => [slot.question.id, i + 1] as const),
      ),
    [order],
  );
  const aiCompanion = useAiCompanionDock({
    attemptId,
    questions: data.questions,
    isHandwritten: (questionId) => {
      const question = data.questions.find((item) => item.id === questionId);
      // UA-03：纸面角色经题型绑定（paperRole=answerInk ≡ 旧七型手写资格，I09）
      return (
        question !== undefined &&
        questionBindings[question.type].paperRole === "answerInk"
      );
    },
    surfaceOf: (questionId) =>
      cardElements.current
        .get(questionId)
        ?.querySelector<HTMLElement>('[data-slot="question-surface"]') ?? null,
    flush: (questionId) =>
      editor !== null ? editor.flush(questionId) : Promise.resolve(),
    titleOf: (questionId) =>
      `第 ${indexById.get(questionId) ?? "？"} 题 · ${data.lecture.title}`,
    labelOf: (questionId) =>
      indexById.has(questionId) ? `第 ${indexById.get(questionId)} 题` : null,
    currentQuestionId: readingQuestionId,
    editor,
    materials: { annotation: false, paper: true },
  });

  const renderCard = (
    question: AttemptQuestionPublic,
    index: number,
    _orphan: boolean,
  ) => (
    <div key={question.id} className="min-w-0">
      <LessonQuestionCard
        index={index}
        question={question}
        attemptId={attemptId}
        answer={session.answers?.[question.id]}
        hints={session.hintsOpened[question.id] ?? EMPTY_HINTS}
        released={session.released[question.id]}
        handlers={session.handlers}
        onCardElement={onCardElement}
        aiTrigger={aiCompanion.triggerForQuestion(question.id)}
      />
      {aiCompanion.inlineForQuestion(question.id)}
    </div>
  );

  return (
    <EnabledCapabilitiesProvider value={capabilities}>
      <article ref={answerArticleRef} aria-label="讲练作答" className="flex flex-col gap-4 pb-8">
        <HeaderBar
          title={data.lecture.title}
          backTo={lessonHref(routes, lectureId, courseId)}
          backLabel="返回讲练"
          context={
            <>
              <span>
                {data.lecture.courseName !== null
                  ? `课程：${data.lecture.courseName} · `
                  : ""}
                讲练 · 第 {data.attempt.attemptNo} 次
              </span>
              <span aria-live="polite">{session.saveStatus}</span>
              <AttemptElapsedTime
                attemptId={attemptId}
                time={data.time}
                initialEstimate={data.timeEstimate}
                timed={false}
              />
            </>
          }
          toc={<LessonOutlineTrigger outline={outline} />}
          readingBlocked={outline.mobileOpen}
          actions={
            <AiQueueButton
              currentAttemptId={aiCompanion.send.attemptId}
              onOpenTask={aiCompanion.openTask}
              onOpenQuestion={aiCompanion.openQuestion}
            />
          }
        />

        <AttemptEditorNotice />
        {/* 零题讲练页：纯阅读提示（开卷合法但不构成练习） */}
        {total === 0 && (
          <p className="rounded-2xl border border-dashed border-border bg-card px-4 py-3 text-sm text-muted-foreground">
            这份讲练页暂时没有题目，可以先阅读讲义内容。
          </p>
        )}

        <LessonDraftNotices
          attemptId={attemptId}
          questionIds={questionIds}
          session={session}
          beforeResolve={async () => !editor || (await editor.request(null))}
        />

        {aiCompanion.rail(
          <LessonBody
            learningLease={publisher.lease}
            data={data}
            order={order}
            renderCard={renderCard}
            soloMaterials={soloMaterials}
            anchors={anchors}
            contextError={contextError}
            contextRetry={contextRetry}
            contextFetching={contextFetching}
            outline={outline}
          />,
        )}
        <SelectionTutorPopover
          containerRef={answerArticleRef}
          allowAskTutor={data.questions.length > 0}
          onAskTutor={({ selectedText, questionId }) => {
            void aiCompanion.askWithQuote(selectedText, questionId);
          }}
          onQuoteMemo={({ selectedText, questionId }) => {
            if (!quoteQuestionMemo(selectedText, questionId)) {
              memoScope?.openCapture({ initialText: `> ${selectedText}\n\n` });
            }
          }}
        />
      </article>
    </EnabledCapabilitiesProvider>
  );
}

/** 已完成卷（submitted/graded）：完成视图（只读结果卡 + 再做一次） */
function LessonCompletedView({
  data,
  courseId,
  lectureId,
}: {
  data: LessonStartData;
  courseId: string | undefined;
  lectureId: string;
}) {
  const routes = usePortalRoutes();

  const restart = useRestartLesson(lectureId);
  const [restartTarget, setRestartTarget] = useState<string | null>(null);
  const summary = data.summary;
  const attemptId = data.attempt.id;
  const order = useMemo(() => lessonQuestionOrder(data), [data]);
  const [readingQuestionId, setReadingQuestionId] = useState<string | null>(
    null,
  );
  const learningQuestions = useMemo(
    () => order.ordered.map((slot) => slot.question),
    [order],
  );
  const publisher = useLearningContextPublisher({
    route: attemptId,
    surface: "lesson",
    questions: learningQuestions,
    title: data.lecture.title,
    attemptStatus: data.attempt.status,
    observedId: readingQuestionId,
  });
  const outline = useLessonOutline(data);
  const cardElements = useRef(new Map<string, HTMLElement>());
  const onCardElement = useCallback(
    (questionId: string, el: HTMLElement | null) => {
      if (el === null) cardElements.current.delete(questionId);
      else cardElements.current.set(questionId, el);
    },
    [],
  );
  const completedArticleRef = useRef<HTMLElement>(null);
  const completedMemoScope = useMemoQuickCaptureScope();
  const completedQuoteMemo = useQuestionQuoteMemo({
    attemptId,
    surface: "lesson",
    lease: publisher.lease,
    fallbackQuestionId: readingQuestionId,
  });
  // 回看同样记住读到哪一节/哪道题：重进已完成卷回到原位。
  useLessonReadingPosition({
    attemptId,
    cards: cardElements,
    onCurrent: setReadingQuestionId,
  });
  // QM-14：完成回看同样呈现组段（材料随冻结上下文可见，回看不依赖当前讲义）
  const {
    anchors,
    soloMaterials,
    contextError,
    contextRetry,
    contextFetching,
  } = useLessonGroupAnchors(attemptId, order, data.attempt.frozenAt);
  const capabilities = useMemo(
    () => toEnabledCapabilities(data.enabledCapabilities),
    [data.enabledCapabilities],
  );
  const aiCompanion = useAiCompanionDock({
    attemptId,
    questions: data.questions,
    currentQuestionId: readingQuestionId,
    isHandwritten: () => false,
    surfaceOf: () => null,
    flush: async () => {},
    editor: null,
    titleOf: (id) => `${data.lecture.title} · ${id}`,
    labelOf: (id) => {
      const index = data.questions.findIndex((question) => question.id === id);
      return index < 0 ? null : `第 ${index + 1} 题`;
    },
    materials: { annotation: false, paper: false },
    triggerLabel: "AI 复盘",
  });
  const restartErrorText = restart.isError
    ? restart.error instanceof Error
      ? restart.error.message
      : "网络异常，请稍后重试"
    : null;

  const renderCard = (
    question: AttemptQuestionPublic,
    index: number,
    _orphan: boolean,
  ) => (
    <div key={question.id} className="min-w-0">
      <LessonQuestionCard
        index={index}
        question={question}
        attemptId={attemptId}
        answer={data.drafts[question.id]}
        hints={EMPTY_HINTS}
        released={data.released[question.id]}
        handlers={undefined}
        onCardElement={onCardElement}
        aiTrigger={aiCompanion.triggerForQuestion(question.id)}
      />
      {aiCompanion.inlineForQuestion(question.id)}
    </div>
  );

  return (
    <EnabledCapabilitiesProvider value={capabilities}>
      <article ref={completedArticleRef} aria-label="讲练回看" className="flex flex-col gap-4 pb-8">
        <HeaderBar
          title={data.lecture.title}
          backTo={lessonHref(routes, lectureId, courseId)}
          backLabel="返回讲练"
          context={
            <>
              <span>
                {data.lecture.courseName !== null
                  ? `课程：${data.lecture.courseName} · `
                  : ""}
                讲练 · 第 {data.attempt.attemptNo} 次
              </span>
              <span className="flex items-center gap-1 text-[var(--status-success-fg)]">
                <CheckCircle2 aria-hidden className="size-3.5" />
                已完成
              </span>
              {summary !== null && (
                <span>
                  {/* QM-12：有效判定口径——待判断含待教师批改与待自评 */}
                  答对 {summary.correct} · 答错 {summary.wrong} · 待判断{" "}
                  {summary.pending}
                </span>
              )}
            </>
          }
          toc={<LessonOutlineTrigger outline={outline} />}
          readingBlocked={outline.mobileOpen}
          actions={
            <>
              <AiQueueButton
                currentAttemptId={aiCompanion.send.attemptId}
                onOpenTask={aiCompanion.openTask}
                onOpenQuestion={aiCompanion.openQuestion}
              />
              <LessonResultLinks attemptId={attemptId} />
              <Button
                className="min-h-11"
                disabled={restart.isPending}
                onClick={() => setRestartTarget(attemptId)}
              >
                {restart.isPending ? (
                  <LoaderCircle aria-hidden className="size-4 animate-spin" />
                ) : (
                  <RotateCw aria-hidden className="size-4" />
                )}
                再做一次
              </Button>
            </>
          }
        />

        {aiCompanion.rail(
          <LessonBody
            learningLease={publisher.lease}
            data={data}
            order={order}
            renderCard={renderCard}
            soloMaterials={soloMaterials}
            anchors={anchors}
            contextError={contextError}
            contextRetry={contextRetry}
            contextFetching={contextFetching}
            outline={outline}
          />,
        )}

        {/* 再做一次确认：显式动作（新卷从空白开始，之前作答保留可回看） */}
        <CompletedLessonRestartDialog
          open={restartTarget !== null}
          busy={restart.isPending}
          nextAttemptNo={data.attempt.attemptNo + 1}
          error={restartErrorText}
          onClose={() => setRestartTarget(null)}
          onConfirm={() => {
            if (restartTarget === null) return;
            restart.mutate(restartTarget, {
              onSuccess: () => setRestartTarget(null),
              onError: (error) => {
                if (isStaleLessonRestart(error)) setRestartTarget(null);
              },
            });
          }}
        />
        {restartTarget === null && restartErrorText !== null && (
          <p role="alert" className="text-sm text-destructive">
            再做一次失败：{restartErrorText}
          </p>
        )}
        <SelectionTutorPopover
          containerRef={completedArticleRef}
          allowAskTutor={data.questions.length > 0}
          onAskTutor={({ selectedText, questionId }) => {
            void aiCompanion.askWithQuote(selectedText, questionId);
          }}
          onQuoteMemo={({ selectedText, questionId }) => {
            if (!completedQuoteMemo(selectedText, questionId)) {
              completedMemoScope?.openCapture({
                initialText: `> ${selectedText}\n\n`,
              });
            }
          }}
        />
      </article>
    </EnabledCapabilitiesProvider>
  );
}
