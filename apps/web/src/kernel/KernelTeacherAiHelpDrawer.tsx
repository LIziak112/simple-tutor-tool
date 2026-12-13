import {
  type AiHelpCategoryLabel,
  type AiMaterialKind,
  type TeacherAttemptAiHelpData,
  teacherAttemptAiHelpDataSchema,
} from '@tutor/contract';
import { AlertCircle, Image as ImageIcon, MessageSquareText, RefreshCw, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { CHANNEL_LABEL } from '@/features/student-ai/AiConnectionCard';
import { aiTaskStatusLabelOf } from '@/features/student-ai/ai-queue-groups';
import { InkLightbox } from '@/features/teacher-grading/InkLightbox';
import { callApiData, isAbortReason } from '@/lib/api-response';
import { formatCnTime } from '@/lib/time';

const MATERIAL_KIND_LABELS: Readonly<Record<AiMaterialKind, string>> = {
  annotation: '题面圈画',
  draft: '演算草稿',
  formal_ink: '正式手写',
};

const CATEGORY_BADGE_STYLES: Readonly<Record<AiHelpCategoryLabel, string>> = {
  思路引导: 'border-sky-500/40 bg-sky-500/12 text-sky-800 dark:text-sky-300',
  概念追问: 'border-violet-500/40 bg-violet-500/12 text-violet-800 dark:text-violet-300',
  步骤核查: 'border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-300',
  错因复盘: 'border-rose-500/40 bg-rose-500/12 text-rose-800 dark:text-rose-300',
};

type DrawerLoadState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly data: TeacherAttemptAiHelpData };

export interface KernelTeacherAiHelpDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly attemptOrRunId: string;
  readonly questionId: string;
  readonly questionNo: number;
}

export function KernelTeacherAiHelpDrawer({
  open,
  onOpenChange,
  attemptOrRunId,
  questionId,
  questionNo,
}: KernelTeacherAiHelpDrawerProps) {
  const [reloadTick, setReloadTick] = useState(0);
  const [state, setState] = useState<DrawerLoadState>({ kind: 'idle' });
  const [lightboxItem, setLightboxItem] = useState<{
    readonly pngUrl: string;
    readonly alt: string;
  } | null>(null);
  const lightboxTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    void reloadTick;
    let active = true;
    const ac = new AbortController();
    setState({ kind: 'loading' });

    const url = `/api/teacher/attempts/${encodeURIComponent(attemptOrRunId)}/ai-help?questionId=${encodeURIComponent(questionId)}`;
    void (async () => {
      try {
        const data = await callApiData(teacherAttemptAiHelpDataSchema, () =>
          fetch(url, {
            credentials: 'include',
            headers: { 'x-portal': 'teacher' },
            signal: ac.signal,
          }),
        );
        if (!active || ac.signal.aborted) return;
        setState({ kind: 'ready', data });
      } catch (err) {
        if (!active || ac.signal.aborted || isAbortReason(err)) return;
        setState({
          kind: 'error',
          message: err instanceof Error ? err.message : '加载 AI 求助记录失败，请稍后重试。',
        });
      }
    })();

    return () => {
      active = false;
      ac.abort();
    };
  }, [attemptOrRunId, open, questionId, reloadTick]);

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="right"
          closeLabel="关闭 AI 求助详情"
          className="sm:max-w-[min(86vw,40rem)]"
        >
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              <Sparkles aria-hidden className="size-4 shrink-0 text-primary" />
              <span>第 {questionNo} 题 · 学生 AI 求助详情</span>
            </SheetTitle>
            <SheetDescription>
              查看学生在本题发起的 AI 求助提问、意图分类、助教回复正文与附带的手写或圈画快照。
            </SheetDescription>
          </SheetHeader>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5">
            {state.kind === 'loading' || state.kind === 'idle' ? (
              <div role="status" className="space-y-3">
                <p className="text-xs text-muted-foreground">正在加载本题 AI 求助记录…</p>
                <Skeleton className="h-24 w-full rounded-xl" />
                <Skeleton className="h-36 w-full rounded-xl" />
              </div>
            ) : state.kind === 'error' ? (
              <div
                role="alert"
                className="space-y-3 rounded-xl border border-destructive/35 bg-destructive/10 p-4 text-xs"
              >
                <p className="flex items-start gap-2 font-medium text-destructive">
                  <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <span>{state.message}</span>
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setReloadTick((n) => n + 1)}
                >
                  <RefreshCw aria-hidden className="size-3.5" />
                  重试加载
                </Button>
              </div>
            ) : state.data.tasks.length === 0 ? (
              <div
                role="status"
                className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 p-6 text-center text-xs text-muted-foreground"
              >
                暂无本题 AI 求助明细记录。
              </div>
            ) : (
              <div className="space-y-4">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <MessageSquareText aria-hidden className="size-3.5 shrink-0" />
                  <span>共 {state.data.tasks.length} 次求助任务</span>
                </p>

                {state.data.tasks.map((task, taskIdx) => {
                  const readyMaterials = task.materials.filter(
                    (m) => m.state === 'ready' && m.imageUrl !== null,
                  );
                  const nonReadyMaterials = task.materials.filter((m) => m.state !== 'ready');

                  return (
                    <article
                      key={task.taskId}
                      aria-label={`求助 #${taskIdx + 1}`}
                      className="space-y-3.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35 p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-foreground">
                            求助 #{taskIdx + 1}
                          </span>
                          <span className="rounded-md border border-[var(--border-hairline)] bg-card px-2 py-0.5 text-[11px] font-medium text-foreground">
                            {CHANNEL_LABEL[task.channel]}
                          </span>
                          <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            {task.beforeSubmit ? '交卷前求助' : '交卷后复盘'}
                          </span>
                        </div>
                        <span className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {aiTaskStatusLabelOf(task.status)}
                        </span>
                      </div>

                      {readyMaterials.length > 0 || nonReadyMaterials.length > 0 ? (
                        <div className="space-y-2" aria-label="求助附带材料">
                          <p className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                            <ImageIcon aria-hidden className="size-3.5 shrink-0" />
                            <span>附带手写与圈画快照（{task.materials.length}）</span>
                          </p>
                          {readyMaterials.length > 0 ? (
                            <div className="flex flex-wrap gap-2">
                              {readyMaterials.map((mat) => {
                                const sameKindCount = readyMaterials.filter(
                                  (item) => item.kind === mat.kind,
                                ).length;
                                const pageSuffix =
                                  sameKindCount > 1 ? `（第 ${mat.pageIndex + 1} 页）` : '';
                                const label = `${MATERIAL_KIND_LABELS[mat.kind]}快照${pageSuffix}`;
                                const imgUrl = mat.imageUrl!;
                                return (
                                  <button
                                    key={mat.id}
                                    type="button"
                                    onClick={(e) => {
                                      lightboxTriggerRef.current = e.currentTarget;
                                      setLightboxItem({ pngUrl: imgUrl, alt: label });
                                    }}
                                    className="group flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-control)] bg-card p-1.5 text-left text-xs transition-colors hover:bg-[var(--surface-hover)]"
                                  >
                                    <img
                                      src={imgUrl}
                                      alt={label}
                                      className="h-10 w-14 rounded border border-[var(--border-hairline)] bg-white object-contain"
                                    />
                                    <span className="pr-1.5 font-medium text-foreground">
                                      {MATERIAL_KIND_LABELS[mat.kind]}
                                      {pageSuffix}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          ) : null}
                          {nonReadyMaterials.map((mat) => (
                            <p key={mat.id} className="text-[11px] text-muted-foreground">
                              {MATERIAL_KIND_LABELS[mat.kind]}：
                              {mat.missingReason ?? '快照尚未就绪'}
                            </p>
                          ))}
                        </div>
                      ) : null}

                      <div className="space-y-3">
                        {task.turns.map((turn) => (
                          <div
                            key={`${task.taskId}:turn:${turn.turnIndex}`}
                            className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-card p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {task.turns.length > 1 ? (
                                  <span className="font-semibold text-muted-foreground">
                                    第 {turn.turnIndex} 轮
                                  </span>
                                ) : null}
                                <span
                                  data-slot="ai-help-category-tag"
                                  className={`inline-flex items-center rounded-md border px-2 py-0.5 font-medium ${CATEGORY_BADGE_STYLES[turn.categoryLabel]}`}
                                >
                                  {turn.categoryLabel}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 text-muted-foreground tabular-nums">
                                <span>提问：{formatCnTime(turn.createdAt)}</span>
                                {turn.completedAt ? (
                                  <span>回复：{formatCnTime(turn.completedAt)}</span>
                                ) : null}
                              </div>
                            </div>

                            <div className="space-y-1">
                              <p className="text-[11px] font-semibold text-muted-foreground">
                                学生提问
                              </p>
                              <div className="rounded-lg bg-[var(--surface-subtle)]/70 px-3 py-2 text-sm leading-relaxed text-foreground">
                                <RichMarkdown
                                  source={turn.studentPromptMd}
                                  className="min-w-0 break-words [&_p]:my-0 [&_p+p]:mt-1.5"
                                />
                              </div>
                            </div>

                            <div className="space-y-1">
                              <p className="text-[11px] font-semibold text-muted-foreground">
                                AI 助教回复
                              </p>
                              {turn.aiReplyMd !== null ? (
                                <div className="rounded-lg border border-primary/20 bg-[var(--surface-selected)]/45 px-3 py-2.5 text-sm leading-relaxed text-foreground">
                                  <RichMarkdown
                                    source={turn.aiReplyMd}
                                    className="min-w-0 break-words [&_p]:my-0 [&_p+p]:mt-1.5"
                                  />
                                </div>
                              ) : (
                                <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-2 text-xs text-muted-foreground">
                                  {task.channel === 'link'
                                    ? '通过分享链接在外部 AI 查看，站内未回传回复正文。'
                                    : task.errorText
                                      ? `未生成回复：${task.errorText}`
                                      : '当前尚未收到 AI 回复。'}
                                </p>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {lightboxItem ? (
        <InkLightbox
          pngUrl={lightboxItem.pngUrl}
          alt={lightboxItem.alt}
          hasStrokes={false}
          portal="teacher"
          triggerRef={lightboxTriggerRef}
          onClose={() => setLightboxItem(null)}
        />
      ) : null}
    </>
  );
}
