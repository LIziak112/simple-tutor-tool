import type { AiMaterialKind, AiPolicyResolution, AiTaskPublic } from '@tutor/contract';
import { Image as ImageIcon, MessageSquareText, Plus, Send, Settings } from 'lucide-react';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { Link, UNSAFE_LocationContext } from 'react-router';
import { TutorMessageBubble, TutorStatusBanner } from '@/components/patterns/AiTutorPrimitives';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { type PortalRuntime, useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { CHANNEL_LABEL } from '@/features/student-ai/AiConnectionCard';
import { aiTaskStatusLabelOf } from '@/features/student-ai/ai-queue-groups';
import type { AiQueueAction } from '@/features/student-ai/ai-queue-queries';
import { InkLightbox } from '@/features/teacher-grading/InkLightbox';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { isLearningSession, StudentQuestionContext } from './student-run-access';
import type { AiMaterialSelection } from './capture-ai-question-materials';
import { KernelAiLinkShareBox } from './KernelAiLinkShareBox';
import { useFormalQuestionAiController } from './use-formal-question-ai-controller';
import { useQuestionAiDraftMap } from './use-question-ai-draft-map';

export function useSafeLocationSearch(): string {
  const ctx = useContext(UNSAFE_LocationContext);
  if (ctx) return ctx.location.search;
  return typeof window !== 'undefined' ? window.location.search : '';
}

function buildStudentSettingsReturnHref(
  ctxLocation: { readonly pathname: string; readonly search: string } | null,
  learningPrefix: string,
  settingsBasePath: string,
): string {
  const pathname = ctxLocation
    ? ctxLocation.pathname
    : typeof window !== 'undefined'
      ? window.location.pathname
      : '';
  const search = ctxLocation
    ? ctxLocation.search
    : typeof window !== 'undefined'
      ? window.location.search
      : '';
  if (
    pathname.startsWith(learningPrefix) &&
    !pathname.startsWith('//') &&
    pathname !== settingsBasePath &&
    !pathname.startsWith(`${settingsBasePath}/`)
  ) {
    return `${settingsBasePath}?from=${encodeURIComponent(`${pathname}${search}`)}`;
  }
  return settingsBasePath;
}

export interface KernelFormalQuestionAiSectionProps {
  readonly runId: string;
  readonly nodeId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly accountId?: string | null | undefined;
  readonly isActive?: boolean | undefined;
  readonly externalDraft?: { readonly text: string; readonly seq: number } | undefined;
  readonly onBeforeCaptureFlush?: (() => Promise<void> | void) | undefined;
  readonly className?: string | undefined;
}

const CHANNEL_OPTIONS: readonly { readonly value: AiTaskPublic['channel']; readonly label: string }[] = [
  { value: 'inapp', label: CHANNEL_LABEL.inapp },
  { value: 'mcp', label: CHANNEL_LABEL.mcp },
  { value: 'link', label: CHANNEL_LABEL.link },
];

const QUEUE_ACTION_LABELS: Readonly<Record<AiQueueAction, string>> = {
  cancel: '取消任务',
  resume: '继续任务',
  retry: '重试任务',
  archive: '归档任务',
};

const MATERIAL_KIND_LABELS: Readonly<Record<AiMaterialKind, string>> = {
  annotation: '题面圈画',
  draft: '演算草稿',
  formal_ink: '正式手写',
};

const PRE_SUBMIT_PROMPT_CHIPS: readonly string[] = [
  '帮我看卡在哪一步',
  '提示一下切入点，先别给答案',
  '检查我上面的手写推导',
];

const POST_SUBMIT_PROMPT_CHIPS: readonly string[] = [
  '为什么我的解法不对',
  '总结这道题的易错点',
  '拆解标准解法的关键步骤',
];

const MATERIAL_CHECKBOX_ITEMS: readonly {
  readonly key: keyof AiMaterialSelection;
  readonly label: string;
}[] = [
  { key: 'annotation', label: '附带题面圈画' },
  { key: 'draft', label: '附带演算草稿' },
  { key: 'formalInk', label: '附带正式手写' },
];

function policyNoticeText(resolution: AiPolicyResolution, completed: boolean): string {
  if (!resolution.usable) {
    if (resolution.reason === 'assignment_closed') {
      return '当前作业在作答期间关闭了助教求助，交卷并公布成绩后方可使用复盘提问。';
    }
    if (resolution.reason === 'student_closed') {
      return '当前作答期间暂未开放助教求助，交卷并公布成绩后方可使用复盘提问。';
    }
    return '当前练习作答期间未开放助教求助，交卷并公布成绩后方可使用复盘提问。';
  }
  if (completed || resolution.reason === 'completed') {
    return '本题已完成，可自由提问或针对错因开展完整复盘。';
  }
  if (resolution.mode === 'guided_only') {
    return '当前为启发辅导模式：助教会提示思路与排查方向，不会直接给出答案。';
  }
  return '当前为开放伴学模式：可结合当前卡点发起单题求助。';
}

function materialPngUrl(taskId: string, materialId: string): string {
  return `/api/student/ai/tasks/${encodeURIComponent(taskId)}/materials/${encodeURIComponent(materialId)}.png`;
}

const contextIdentity = z.object({ attemptId: z.uuid(), runId: z.string().min(1) });

export function KernelFormalQuestionAiSection(props: KernelFormalQuestionAiSectionProps) {
  const runtime = useOptionalPortalRuntime();
  const scope = useContext(StudentQuestionContext);
  if (props.isActive === false) return null;
  if (!runtime || !isLearningSession(runtime) || !runtime.subject) {
    return <p role="alert">请在学习空间打开自己的答卷后使用本题助教。</p>;
  }
  const nodeId = props.nodeId;
  const questionId = nodeId && scope?.runId === props.runId ? scope.questionByNode.get(nodeId) : undefined;
  if (!nodeId || !questionId || (props.questionId !== undefined && props.questionId !== questionId)) {
    return <p role="alert">无法确认当前题目，请重新打开答卷后再试。</p>;
  }
  return <QuestionAttempt
    key={JSON.stringify([runtime.portal, runtime.subject.id, props.runId, nodeId, questionId])}
    {...props} runtime={runtime} accountId={runtime.subject.id} nodeId={nodeId} questionId={questionId}
  />;
}

type BoundQuestion = KernelFormalQuestionAiSectionProps & {
  readonly nodeId: string;
  readonly questionId: string;
};

function QuestionAttempt({ runtime, ...props }: BoundQuestion & { readonly runtime: PortalRuntime }) {
  const [attemptId, setAttemptId] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    setAttemptId(undefined);
    void (async () => {
      try {
        const raw = await runtime.clients.fetchAttemptContextApi(props.runId);
        if (!current || runtime.signal.aborted) return;
        const parsed = contextIdentity.safeParse(raw);
        if (!parsed.success || parsed.data.runId !== props.runId) {
          setFailed(true);
          return;
        }
        setAttemptId(parsed.data.attemptId);
      } catch {
        if (current && !runtime.signal.aborted) setFailed(true);
      }
    })();
    return () => { current = false; };
  }, [props.runId, reload, runtime.clients, runtime.signal]);
  function retry() {
    setAttemptId(undefined);
    setReload(value => value + 1);
  }
  if (failed) return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      无法核对本次作答，请重试。
      <Button type="button" variant="outline" onClick={retry}>重试</Button>
    </div>
  );
  if (!attemptId) return <p role="status">正在核对本次作答…</p>;
  return <AuthorizedQuestion {...props} attemptId={attemptId} retry={retry} />;
}

function AuthorizedQuestion({
  runId, nodeId, attemptId, retry,
  questionId,
  accountId,
  isActive = true,
  externalDraft,
  onBeforeCaptureFlush,
  className,
}: BoundQuestion & { readonly attemptId: string; readonly retry: () => void }) {
  const locationCtx = useContext(UNSAFE_LocationContext);
  const hasRouter = locationCtx !== null;
  const runtime = useOptionalPortalRuntime();
  const learningPrefix = runtime ? runtime.routes.learning('/') : '/s/';
  const settingsBasePath = runtime ? runtime.routes.learning('settings') : '/s/settings';
  const settingsHref = buildStudentSettingsReturnHref(
    locationCtx?.location ?? null,
    learningPrefix,
    settingsBasePath,
  );
  const locationSearch = useSafeLocationSearch();
  const inputId = useId();

  const {
    draftKey,
    questionInput,
    materialSelection,
    setQuestionInput,
    setMaterialSelection,
    clearDraftForKey,
  } = useQuestionAiDraftMap({
    accountId,
    attemptId,
    questionId,
    externalDraft,
  });

  const ctrl = useFormalQuestionAiController({
    runId, nodeId,
    attemptId,
    questionId,
    accountId,
    isActive,
    locationSearch,
    draftKey,
    questionInput,
    materialSelection,
    clearDraftForKey,
    onBeforeCaptureFlush,
  });

  const [lightboxItem, setLightboxItem] = useState<{
    readonly pngUrl: string;
    readonly alt: string;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lightboxTriggerRef = useRef<HTMLButtonElement | null>(null);

  if (ctrl.loading && ctrl.statusData === null) {
    return (
      <div className={className}>
        <p role="status" className="py-2 text-muted-foreground">正在加载本题助教状态…</p>
      </div>
    );
  }

  if (ctrl.statusData === null) return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      无法加载本题助教状态，请重试。
      <Button type="button" variant="outline" onClick={retry}>重试</Button>
    </div>
  );

  const { activeTask } = ctrl;
  const promptChips = ctrl.statusData?.completed ? POST_SUBMIT_PROMPT_CHIPS : PRE_SUBMIT_PROMPT_CHIPS;
  const readyMaterials = activeTask?.materials.filter((m) => m.state === 'ready') ?? [];
  const showShareBoxOnActiveTask =
    activeTask !== null &&
    (activeTask.channel === 'link' ||
      activeTask.channel === 'mcp' ||
      activeTask.allowedActions.includes('share') ||
      (activeTask.status === 'created' && activeTask.archivedAt === null) ||
      ctrl.shareInfo !== null);

  return (
    <div className={`space-y-3 ${className ?? ''}`}>
      {ctrl.statusData ? (
        <TutorStatusBanner tone={ctrl.usable ? 'neutral' : 'warning'} role="status">
          {policyNoticeText(ctrl.statusData.resolution, ctrl.statusData.completed)}
        </TutorStatusBanner>
      ) : null}

      {ctrl.showUnconnectedGuidance ? (
        <div
          data-slot="ai-unconnected-guidance"
          role="region"
          aria-label="AI 助教连接引导"
          className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
        >
          <p className="leading-relaxed text-foreground">
            {ctrl.statusData?.channelDefault === null
              ? '尚未配置可用的 AI 助教连接。请先前往设置配置页内模型、外部 MCP 或切换至分享链接通道，也可使用下方本地兜底复制题目与下载手写图片。'
              : '当前默认 AI 助教连接凭证需重新配置，请前往设置检查并更新连接，或在下方切换至分享链接/外部工具通道发起求助。'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {hasRouter ? (
              <Link
                to={settingsHref}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-primary px-3 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
              >
                <Settings aria-hidden className="size-3.5" />
                <span>前往设置配置 AI 连接</span>
              </Link>
            ) : (
              <a
                href={settingsHref}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-primary px-3 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
              >
                <Settings aria-hidden className="size-3.5" />
                <span>前往设置配置 AI 连接</span>
              </a>
            )}
          </div>
          <KernelAiLinkShareBox
            runId={runId}
            questionId={nodeId}
            accountId={accountId}
            task={null}
            draftQuestionText={questionInput}
            materialSelection={materialSelection}
            shareInfo={null}
            shareStatus={null}
            busy={ctrl.busy}
          />
        </div>
      ) : null}

      {ctrl.errorMsg ? <TutorStatusBanner tone="warning" role="alert">{ctrl.errorMsg}</TutorStatusBanner> : null}

      {activeTask && ctrl.failedMaterialCapture?.taskId === activeTask.id ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px]">
          <span className="text-foreground">手写截图尚未附上，你可以重试上传或仅按纯文字继续：</span>
          <button
            type="button"
            disabled={ctrl.busy}
            onClick={() => void ctrl.handleRetryMaterialUpload()}
            className="inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground disabled:opacity-50"
          >
            重试上传笔迹截图
          </button>
          <button
            type="button"
            disabled={ctrl.busy}
            onClick={() => void ctrl.handleFallbackTextOnly()}
            className="inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-md border border-[var(--border-control)] bg-card px-2.5 py-1 font-medium text-foreground hover:bg-[var(--surface-hover)] disabled:opacity-50"
          >
            仅按纯文字继续
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
          <MessageSquareText aria-hidden className="size-3.5 shrink-0" />
          <span>本题求助记录（{ctrl.tasks.length}）</span>
        </div>
        {activeTask && ctrl.usable && !ctrl.composeNew ? (
          <button
            type="button"
            onClick={ctrl.startComposeNew}
            className="inline-flex min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-[var(--surface-hover)]"
          >
            <Plus aria-hidden className="size-3" /><span>新建求助</span>
          </button>
        ) : null}
      </div>

      {ctrl.tasks.length > 1 ? (
        <div className="flex flex-wrap gap-1.5">
          {ctrl.tasks.map((t, index) => (
            <button
              key={t.id}
              type="button"
              onClick={() => ctrl.selectTaskById(t.id)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                ctrl.selectedTaskId === t.id && !ctrl.composeNew
                  ? 'border-primary bg-[var(--surface-selected)] text-primary'
                  : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 text-muted-foreground hover:text-foreground'
              }`}
            >
              求助 #{ctrl.tasks.length - index} · {aiTaskStatusLabelOf(t.status)}
            </button>
          ))}
        </div>
      ) : null}

      {activeTask && !ctrl.composeNew ? (
        <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <span>{aiTaskStatusLabelOf(activeTask.status)}</span>
              {activeTask.status === 'replied' && activeTask.replyDeliveredAt === null ? (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">未读</span>
              ) : null}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {(['cancel', 'resume', 'retry', 'archive'] as const)
                .filter((act) => activeTask.allowedActions.includes(act))
                .map((act) => (
                  <button
                    key={act}
                    type="button"
                    disabled={ctrl.busy}
                    onClick={() => void ctrl.handleTaskAction(act)}
                    className="inline-flex min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-[var(--surface-hover)] disabled:opacity-50"
                  >
                    {QUEUE_ACTION_LABELS[act]}
                  </button>
                ))}
            </div>
          </div>
          {activeTask.errorText ? <p className="text-[11px] text-destructive">{activeTask.errorText}</p> : null}

          {showShareBoxOnActiveTask ? (
            <KernelAiLinkShareBox
              runId={runId}
              questionId={nodeId}
              accountId={accountId}
              task={activeTask}
              draftQuestionText={questionInput}
              materialSelection={materialSelection}
              shareInfo={ctrl.shareInfo}
              shareStatus={ctrl.shareStatus}
              shareRevoked={ctrl.shareRevoked}
              busy={ctrl.busy}
              onGenerateOrRegenerateShare={ctrl.handleShare}
              onRevokeShare={ctrl.handleRevokeShare}
              onRefreshShareStatus={ctrl.handleRefreshShareStatus}
              onUpdatePendingQuestion={ctrl.handleUpdatePendingQuestion}
            />
          ) : null}

          {readyMaterials.length > 0 ? (
            <div className="space-y-1.5 pt-1" aria-label="已附带笔迹快照">
              <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                <ImageIcon aria-hidden className="size-3 shrink-0" />
                <span>已附带手写快照（{readyMaterials.length}）</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {readyMaterials.map((mat) => {
                  const url = materialPngUrl(activeTask.id, mat.id);
                  const pageSuffix = readyMaterials.filter((m) => m.kind === mat.kind).length > 1
                    ? `（第 ${mat.pageIndex + 1} 页）`
                    : '';
                  const label = `${MATERIAL_KIND_LABELS[mat.kind]}快照${pageSuffix}`;
                  return (
                    <button
                      key={mat.id}
                      type="button"
                      onClick={(e) => {
                        lightboxTriggerRef.current = e.currentTarget;
                        setLightboxItem({ pngUrl: url, alt: label });
                      }}
                      className="group flex min-h-11 items-center gap-2 rounded-lg border border-[var(--border-control)] bg-card p-1.5 text-left text-[11px] transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      <img
                        src={url}
                        alt={label}
                        className="h-10 w-14 rounded border border-[var(--border-hairline)] bg-white object-contain"
                      />
                      <span className="pr-1 font-medium text-foreground">
                        {MATERIAL_KIND_LABELS[mat.kind]}{pageSuffix}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="max-h-60 space-y-2 overflow-y-auto pt-1 pr-0.5">
            {(ctrl.messages.length > 0
              ? ctrl.messages
              : [{ id: `fallback:${activeTask.id}`, role: 'student' as const, contentMd: activeTask.question }]
            ).map((msg) => (
              <TutorMessageBubble key={msg.id} speaker={msg.role === 'student' ? 'student' : 'assistant'} label={msg.role === 'student' ? '我：' : '助教：'}>
                <RichMarkdown source={msg.contentMd} className="inline min-w-0 break-words [&_p]:my-0 [&_p+p]:mt-1.5" />
              </TutorMessageBubble>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-lg bg-[var(--surface-subtle)]/45 px-3 py-2.5 leading-relaxed text-muted-foreground">
          写下当前卡住的步骤或划选题干句子提问，系统会自动附上本题题目与当前作答内容。
        </div>
      )}

      <div className="space-y-2 pt-0.5">
        {ctrl.canComposeOnline ? (
          <div className="flex flex-wrap gap-1.5" aria-label="快捷提问词">
            {promptChips.map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={!ctrl.canComposeOnline || ctrl.busy}
                onClick={() => {
                  setQuestionInput(chip);
                  inputRef.current?.focus();
                }}
                className="min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-full border border-[var(--border-control)] bg-card px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground disabled:opacity-50"
              >
                {chip}
              </button>
            ))}
          </div>
        ) : null}

        {!ctrl.canFollowup ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-muted-foreground">发送方式</span>
              <div className="flex flex-wrap gap-1">
                {CHANNEL_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={!ctrl.usable || ctrl.busy}
                    aria-pressed={ctrl.channel === opt.value}
                    onClick={() => ctrl.setChannel(opt.value)}
                    className={`min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                      ctrl.channel === opt.value
                        ? 'border-primary bg-[var(--surface-selected)] text-primary'
                        : 'border-[var(--border-hairline)] bg-card text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3" role="group" aria-label="附带笔迹快照选项">
              {MATERIAL_CHECKBOX_ITEMS.map((item) => (
                <label
                  key={item.key}
                  className="inline-flex min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-1.5 text-[11px] text-foreground select-none"
                >
                  <input
                    type="checkbox"
                    disabled={!ctrl.usable || ctrl.busy}
                    checked={materialSelection[item.key]}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setMaterialSelection((prev) => ({ ...prev, [item.key]: checked }));
                    }}
                    className="size-3.5 accent-primary"
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label htmlFor={inputId} className="font-medium text-muted-foreground">本题求助问题</label>
          <div className="flex gap-2">
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              disabled={!(ctrl.canComposeOnline || ctrl.canFollowup) || ctrl.busy}
              value={questionInput}
              onChange={(e) => setQuestionInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void ctrl.handleSend();
                }
              }}
              placeholder={
                ctrl.showUnconnectedGuidance
                  ? '请先前往设置配置 AI 助教连接，或切换至分享链接通道…'
                  : ctrl.canFollowup
                    ? '围绕本题回复继续追问…'
                    : '输入本题卡住的步骤或疑问…'
              }
              className="min-h-10 flex-1 rounded-xl border border-[var(--border-control)] bg-card px-3 py-1.5 text-foreground shadow-2xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:opacity-50"
            />
            <button
              type="button"
              disabled={!(ctrl.canComposeOnline || ctrl.canFollowup) || ctrl.busy || !questionInput.trim()}
              onClick={() => void ctrl.handleSend()}
              className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 font-medium text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              <Send aria-hidden className="size-3.5" />
              <span>{ctrl.canFollowup ? '发送追问' : '发送求助'}</span>
            </button>
          </div>
        </div>
      </div>

      {lightboxItem ? (
        <InkLightbox
          pngUrl={lightboxItem.pngUrl}
          alt={lightboxItem.alt}
          hasStrokes={false}
          portal="student"
          triggerRef={lightboxTriggerRef}
          onClose={() => setLightboxItem(null)}
        />
      ) : null}
    </div>
  );
}
