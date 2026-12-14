import { useQuery } from "@tanstack/react-query";
import type {
  NotebookKernelEvidence,
  NotebookRound,
  NotebookRoundContext,
  NoteRecordMeta,
} from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  History,
  Layers,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { formatReferenceAnswers, letterOf } from "@/features/question-display/answer-format";
import {
  MaterialPanel,
  materialVersionKey,
  materialVersionNotesOf,
} from "@/features/question-display/MaterialPanel";
import { SolutionFold } from "@/features/question-display/SolutionFold";
import { useOptionalPortalRuntime, usePortalClients, usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  extractNotebookInkPreview,
  HistoricalNoteVersionInkBlock,
  NotebookReadOnlyInkPreview,
  useRoundCorrectionPadPreview,
} from "@/features/student/NotebookHistoricalInkPreview";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentPageHeader,
} from "@/features/student/student-ui";
import { KernelSealedScratchpad } from "@/kernel/KernelScratchpadPanel";
import { ApiError } from "@/lib/api-response";
import { formatCnTime } from "@/lib/time";

export { extractNotebookInkPreview };

/** 笔记本查询键 */
export const studentNotebookKey = (questionId: string) =>
  ["student", "notebook", questionId] as const;

type SealedCorrectionRow = NoteRecordMeta & { readonly sealedAt: string };

function sealedCorrectionsOf(rows: readonly NoteRecordMeta[]): SealedCorrectionRow[] {
  return rows.filter((row): row is SealedCorrectionRow => row.sealedAt != null);
}

function ReflectionSummary({ row }: { readonly row: Pick<NoteRecordMeta, "stuckAt" | "errorCause"> }) {
  return (
    <>
      {row.stuckAt != null && row.stuckAt !== "" && (
        <p className="text-sm"><span className="text-muted-foreground">我卡在哪里：</span>{row.stuckAt}</p>
      )}
      {row.errorCause != null && row.errorCause !== "" && (
        <p className="text-sm"><span className="text-muted-foreground">我的错因：</span>{row.errorCause}</p>
      )}
    </>
  );
}

function safeCnTime(utcIso: string | null | undefined): string {
  return utcIso == null || utcIso === "" ? "" : formatCnTime(utcIso);
}

export default function StudentQuestionNotebookPage() {
  const { fetchStudentNotebookApi } = usePortalClients();
  const routes = usePortalRoutes();
  const { questionId = "" } = useParams();
  const [params] = useSearchParams();
  const source = params.get("returnTo");

  const returnTo =
    source &&
    routes.learningPattern("(?:attempts|assignments)\\/[a-zA-Z0-9_-]+(?:[?#].*)?$", "").test(source) &&
    !source.includes("\\")
      ? source
      : null;

  const back = (
    <Link
      to={returnTo ?? routes.learning("records")}
      className="flex min-h-11 w-fit items-center gap-2 rounded-lg border border-border px-3 text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <ArrowLeft aria-hidden className="size-4" />
      {returnTo ? "返回作答结果" : "返回我的记录"}
    </Link>
  );

  const notebookQuery = useQuery({
    queryKey: studentNotebookKey(questionId),
    queryFn: () => fetchStudentNotebookApi(questionId),
    enabled: questionId !== "",
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: (count, err) => !(err instanceof ApiError) && count < 2,
  });

  if (notebookQuery.isPending) {
    return (
      <PageShellContainer width="reading" className="flex flex-col gap-4">
        {back}
        <StudentListSkeleton label="正在加载题目笔记本" />
      </PageShellContainer>
    );
  }

  if (notebookQuery.isError || notebookQuery.data === undefined) {
    return (
      <PageShellContainer width="reading" className="flex flex-col gap-4">
        {back}
        <StudentErrorPanel
          title="笔记本加载失败"
          message={notebookQuery.error instanceof Error ? notebookQuery.error.message : "网络异常，请稍后重试"}
          onRetry={() => void notebookQuery.refetch()}
        />
      </PageShellContainer>
    );
  }

  const { rounds } = notebookQuery.data;

  return (
    <PageShellContainer width="reading" className="flex flex-col gap-4">
      {back}
      <StudentPageHeader
        icon={<History aria-hidden className="size-5" />}
        title="题目笔记本"
        description="这道题历次作答的原稿、订正与补充材料。"
      />
      {rounds.length === 0 ? (
        <StudentEmptyState
          icon={<BookOpen />}
          title="这道题还没有历史记录"
          description="交卷后的轮次会自动收进这里（作业、课程练习与错题重练都算）。"
          action={
            <Link
              to={routes.learning("home")}
              className="flex min-h-11 items-center rounded-lg border border-border px-4 text-sm font-medium outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              返回首页
            </Link>
          }
        />
      ) : (
        <NotebookRounds rounds={rounds} />
      )}
    </PageShellContainer>
  );
}

function NotebookRounds({ rounds }: { readonly rounds: NotebookRound[] }) {
  const [index, setIndex] = useState<number | null>(null);
  const [seenRounds, setSeenRounds] = useState(rounds);
  if (seenRounds !== rounds) {
    setSeenRounds(rounds);
    setIndex(null);
  }
  const current = index ?? rounds.length - 1;
  const round = rounds[current];
  if (round === undefined) return <p className="text-sm text-muted-foreground">没有可显示的轮次。</p>;

  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="轮次导航" className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          className="h-11"
          disabled={current === 0}
          aria-label="上一轮"
          onClick={() => setIndex(Math.max(0, current - 1))}
        >
          <ChevronLeft aria-hidden className="size-4" />
          上一轮
        </Button>
        <div className="flex flex-wrap items-center gap-1.5">
          {rounds.map((r, i) => (
            <Button
              key={r.attemptId}
              type="button"
              variant={i === current ? "secondary" : "ghost"}
              aria-pressed={i === current}
              className="h-11"
              onClick={() => setIndex(i)}
            >
              第 {r.roundOrdinal} 次
            </Button>
          ))}
        </div>
        <Button
          type="button"
          variant="outline"
          className="h-11"
          disabled={current === rounds.length - 1}
          aria-label="下一轮"
          onClick={() => setIndex(Math.min(rounds.length - 1, current + 1))}
        >
          下一轮
          <ChevronRight aria-hidden className="size-4" />
        </Button>
      </nav>
      <RoundCard key={round.attemptId} round={round} />
    </div>
  );
}

function RoundContextSection({ context }: { readonly context: NotebookRoundContext }) {
  const versionNotes = useMemo(() => materialVersionNotesOf(context.materials), [context.materials]);
  const groupVersionNotes = useMemo(() => materialVersionNotesOf(context.groups), [context]);
  return (
    <section aria-label="来源材料与题组" className="flex flex-col gap-2">
      <p className="text-sm font-medium">来源材料与题组</p>
      <p className="text-xs text-muted-foreground">
        这一轮作答时看到的材料与题组（开卷时冻结），老师后来的改动不影响这里的展示。
      </p>
      <div className="flex flex-col gap-3">
        {context.groups.map((group) => {
          const title = group.title?.trim();
          const label = group.label?.trim();
          const intro = group.introMd.trim();
          const groupVersionNote = groupVersionNotes.get(materialVersionKey(group));
          return (
            <header
              key={`${group.id}|${group.sourceVersion}`}
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-muted/30 px-4 py-3"
            >
              <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold">
                <Layers aria-hidden className="size-4 shrink-0" />
                {title && title.length > 0 ? title : "题组"}
                {label && label.length > 0 && (
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">{label}</span>
                )}
                {groupVersionNote !== undefined && (
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">{groupVersionNote}</span>
                )}
              </p>
              {intro.length > 0 && (
                <div className="rich-markdown min-w-0 text-sm leading-7">
                  <RichMarkdown source={intro} />
                </div>
              )}
            </header>
          );
        })}
        {context.materials.map((material) => (
          <MaterialPanel
            key={materialVersionKey(material)}
            material={material}
            versionNote={versionNotes.get(materialVersionKey(material))}
          />
        ))}
      </div>
    </section>
  );
}

function KernelSubmissionEvidence({ evidence }: { readonly evidence: NotebookKernelEvidence }) {
  const routes = usePortalRoutes();
  return (
    <div className="flex min-w-0 flex-col gap-3" aria-label="已提交证据">
      {evidence.deliveries.length === 0 && (
        <p className="text-sm text-muted-foreground">这一轮没有可验证的题目提交证据。</p>
      )}
      {evidence.deliveries.map((delivery) => (
        <div key={delivery.deliveryId} className="min-w-0 rounded-lg border border-border p-3">
          <p className="mb-2 text-xs text-muted-foreground">提交于 {formatCnTime(delivery.recordedAt)}</p>
          {delivery.entries.map((entry) => {
            const payload = entry.payload.kind === "reuse_delivery" ? entry.payload.frozenPayload : entry.payload;
            if (!payload) {
              return <p key={entry.slotId} className="text-sm text-muted-foreground">此复用记录没有可验证的冻结正文。</p>;
            }
            switch (payload.kind) {
              case "scalar":
                return (
                  <pre key={entry.slotId} className="whitespace-pre-wrap break-words text-sm">
                    {typeof payload.value === "string" ? payload.value : JSON.stringify(payload.value)}
                  </pre>
                );
              case "explicit_blank":
                return <p key={entry.slotId} className="text-sm text-muted-foreground">已明确提交空白</p>;
              case "artifact_ref":
                return (
                  <div key={entry.slotId} className="flex min-w-0 flex-col gap-1 text-sm">
                    <p className="break-words">已保存证据：{payload.ref.driverId} · 版本 {payload.ref.revision}</p>
                    <Link className="flex min-h-11 items-center text-primary underline" to={routes.learning(`runs/${evidence.runId}`)}>
                      在本轮作答中查看已提交证据
                    </Link>
                  </div>
                );
              default: {
                const _exhaustive: never = payload;
                return _exhaustive;
              }
            }
          })}
        </div>
      ))}
    </div>
  );
}

function RoundCard({ round }: { readonly round: NotebookRound }) {
  const routes = usePortalRoutes();
  const runtime = useOptionalPortalRuntime();
  const roundHref = routes.learning(
    round.kernelEvidence ? `runs/${round.kernelEvidence.runId}` : `attempts/${round.attemptId}`,
  );
  const sealed = sealedCorrectionsOf(round.corrections);
  const openRows = round.corrections.filter((row) => row.sealedAt == null);
  const v3Correction =
    round.correctionNote && round.correctionNote.text.trim().length > 0 ? round.correctionNote : null;
  const v3CorrectionPad = useRoundCorrectionPadPreview(round.kernelEvidence, {
    accountId: runtime?.subject?.id,
  });
  const hasV3CorrectionPad = v3CorrectionPad.preview !== null;
  const correctionCount =
    (v3Correction ? 1 : 0) +
    (hasV3CorrectionPad && !v3Correction ? 1 : 0) +
    round.corrections.length;
  const hasVisibleScratch = round.scratchEvidence !== undefined && round.scratchEvidence.state !== "none";

  return (
    <article
      className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-xs sm:p-5"
      aria-label={`第 ${round.roundOrdinal} 次作答`}
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
          第 {round.roundOrdinal} 次
        </span>
        <span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">{round.sourceLabel}</span>
        <span className="text-xs text-muted-foreground">交卷时间：{formatCnTime(round.submittedAt)}</span>
        {round.questionVersion !== null && (
          <span
            className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground"
            title="这道题在题库中的版本号（改版对照用）"
          >
            题目 v{round.questionVersion}
          </span>
        )}
        <Link
          to={roundHref}
          className="ml-auto flex min-h-11 items-center rounded-lg px-2 text-sm text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          查看这一轮
        </Link>
      </header>

      {round.context !== null && <RoundContextSection context={round.context} />}

      <section aria-label="题目" className="flex flex-col gap-2">
        <p className="text-sm font-medium">题目</p>
        {round.question === null ? (
          <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
            这一轮的历史题目快照缺失，可点击右上角「查看这一轮」进入完整结果页查看。
          </div>
        ) : (
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:p-4">
            <RichMarkdown source={displayStemMd(round.question)} className="text-base" />
            {round.question.options && round.question.options.length > 0 && (
              <ol className="flex flex-col gap-1.5" aria-label="选项">
                {round.question.options.map((option, idx) => (
                  <li key={option} className="flex min-h-11 items-start gap-2 rounded-lg border border-transparent px-3 py-1.5 text-sm">
                    <span className="mt-0.5 w-5 shrink-0 font-semibold text-muted-foreground">{letterOf(idx)}.</span>
                    <RichMarkdown source={option} className="min-w-0 flex-1 text-sm [&_p]:my-0" />
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </section>

      {round.question !== null && (
        <section aria-label="解析" className="flex flex-col gap-2">
          <p className="text-sm font-medium">参考答案与解析</p>
          {round.release === null ? (
            <div className="rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground">
              这一轮的答案还未公布，公布后可在此直接查看参考答案与详解。
            </div>
          ) : (
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:p-4">
              <div className="flex min-w-0 flex-wrap items-baseline gap-2 text-sm">
                <span className="shrink-0 font-medium text-muted-foreground">正确答案：</span>
                {round.release.answers === null ? (
                  <span className="text-muted-foreground">本题无标准参考答案（主观题由老师批改）</span>
                ) : (
                  <RichMarkdown source={formatReferenceAnswers(round.release.answers)} className="min-w-0 font-medium [&_p]:my-0" />
                )}
              </div>
              <SolutionFold solutionMd={round.release.solutionMd} />
            </div>
          )}
        </section>
      )}

      <section aria-label="原稿" className="flex flex-col gap-2">
        <p className="text-sm font-medium">原稿</p>
        {round.kernelEvidence ? (
          <>
            <KernelSubmissionEvidence evidence={round.kernelEvidence} />
            {hasVisibleScratch && round.scratchEvidence && <KernelSealedScratchpad evidence={round.scratchEvidence} />}
          </>
        ) : hasVisibleScratch && round.scratchEvidence ? (
          <KernelSealedScratchpad evidence={round.scratchEvidence} />
        ) : (
          <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
            这一轮没有可核验的原稿快照，可点击右上角「查看这一轮」进入作答页查看。
          </p>
        )}
      </section>

      <section aria-label="订正" className="flex flex-col gap-2">
        <p className="text-sm font-medium">订正（{correctionCount} 份）</p>
        {correctionCount === 0 ? (
          <p className="text-xs text-muted-foreground">这一轮没有订正。</p>
        ) : (
          <div className="flex flex-col gap-2">
            {v3Correction !== null && (
              <div className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">第 {v3Correction.revision} 版</span>
                  <span>更新于 {safeCnTime(v3Correction.updatedAt)}</span>
                </p>
                <RichMarkdown source={v3Correction.text} className="min-w-0 whitespace-pre-line text-sm" />
              </div>
            )}
            {v3CorrectionPad.preview !== null && (
              <div className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">
                    订正演算纸{v3CorrectionPad.revision > 0 ? ` · v${v3CorrectionPad.revision}` : ""}
                  </span>
                  <span>{v3CorrectionPad.preview.strokes.length} 笔 · 只读回看</span>
                </p>
                <NotebookReadOnlyInkPreview
                  preview={v3CorrectionPad.preview}
                  label="订正演算纸历史手写笔迹"
                />
              </div>
            )}
            {sealed.map((row) => (
              <div key={row.noteId} className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
                <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>封存于 {safeCnTime(row.sealedAt)}</span>
                  {row.revision > 0 && <span>第 {row.revision} 版</span>}
                </p>
                <ReflectionSummary row={row} />
                <HistoricalNoteVersionInkBlock
                  row={row}
                  label={`历史订正第 ${row.revision} 版手写笔迹`}
                />
              </div>
            ))}
            {openRows.map((row) => (
              <div key={row.noteId} className="flex flex-col gap-2 rounded-lg border border-dashed border-border px-3 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-amber-100 px-2.5 py-1 font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                      编辑中
                    </span>
                    <span>该轮历史订正草稿未封存，可前往本轮作答结果页的「原题重做订正台」继续完成订正。</span>
                    {row.serverSavedAt !== null && <span>保存于 {safeCnTime(row.serverSavedAt)}</span>}
                  </p>
                  <Link
                    to={roundHref}
                    className="inline-flex min-h-11 items-center font-medium text-primary underline outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    打开结果页订正台
                  </Link>
                </div>
                <HistoricalNoteVersionInkBlock
                  row={row}
                  label="未封存历史订正手写笔迹"
                />
              </div>
            ))}
          </div>
        )}
      </section>

      <section aria-label="补充稿" className="flex flex-col gap-2">
        <p className="text-sm font-medium">补充稿（{round.supplements.length} 份）</p>
        {round.supplements.length === 0 ? (
          <p className="text-xs text-muted-foreground">这一轮没有补充稿。</p>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">交卷后找回的材料，不能证明交卷前已固定。</p>
            {round.supplements.map((row) => {
              const savedLabel = safeCnTime(row.serverSavedAt);
              return (
                <div key={row.noteId} className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
                  <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">补充稿</span>
                    {savedLabel !== "" && <span>保存于 {savedLabel}</span>}
                  </p>
                  <HistoricalNoteVersionInkBlock
                    row={row}
                    label="历史补充稿手写笔迹"
                  />
                </div>
              );
            })}
          </div>
        )}
      </section>
    </article>
  );
}
