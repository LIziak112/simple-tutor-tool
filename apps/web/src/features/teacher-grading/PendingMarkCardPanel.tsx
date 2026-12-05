import type { PendingMarkCard } from "@tutor/contract";
import { TEACHER_COMMENT_MAX } from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import { cn } from "cn";
import { Check, Lightbulb, PenLine, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SourceBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import {
  formatReferenceAnswers,
  HANDWRITTEN_TYPES,
  letterOf,
  QUESTION_TYPE_BADGE_CLASS,
  QUESTION_TYPE_LABELS,
} from "@/features/question-display/answer-format";
import { responseTimeLabel } from "@/features/question-display/attempt-time-label";
import { sourceContextOf } from "@/features/teacher-grading/attempt-views";
import { InkLightbox } from "@/features/teacher-grading/InkLightbox";
import { KernelSealedScratchpad } from "@/kernel/KernelScratchpadPanel";
import { formatCnTime } from "@/lib/time";

function QueueInkThumbnail({
  card,
  onZoomChange,
}: {
  readonly card: PendingMarkCard;
  readonly onZoomChange: (zoomed: boolean) => void;
}) {
  const ink = card.ink;
  const zoomTriggerRef = useRef<HTMLButtonElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [unavailableUrl, setUnavailableUrl] = useState<string>();
  const [loaded, setLoaded] = useState<{ source: string; url: string }>();
  const protectedUrl = ink?.pngUrl.startsWith(
    "/api/kernel/artifacts/ownclass.ink/",
  )
    ? ink.pngUrl
    : undefined;

  useEffect(() => {
    if (!protectedUrl) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void fetch(protectedUrl, {
      credentials: "include",
      headers: { "x-portal": "teacher" },
      signal: controller.signal,
    })
      .then((response) => {
        if (
          !response.ok ||
          response.headers.get("content-type") !== "image/png"
        ) {
          throw new Error("Handwriting image unavailable");
        }
        return response.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ source: protectedUrl, url: objectUrl });
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnavailableUrl(protectedUrl);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [protectedUrl]);

  const pngUrl =
    protectedUrl === undefined
      ? ink?.pngUrl
      : loaded?.source === protectedUrl
        ? loaded.url
        : undefined;
  if (!ink || unavailableUrl === ink.pngUrl || !pngUrl) return null;

  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <PenLine aria-hidden className="size-3.5" />
        手写笔迹
        {!ink.hasStrokes && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
            有笔迹记录但无笔画
          </span>
        )}
      </p>
      <button
        ref={zoomTriggerRef}
        type="button"
        className="min-h-11 w-full rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`放大查看 ${card.studentName} 这道题的手写笔迹`}
        onClick={() => {
          setZoomed(true);
          onZoomChange(true);
        }}
      >
        <img
          src={pngUrl}
          alt={`${card.studentName} 这道题的手写笔迹`}
          loading="lazy"
          className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
          onError={() => setUnavailableUrl(ink.pngUrl)}
        />
      </button>
      {zoomed && (
        <InkLightbox
          pngUrl={pngUrl}
          alt={`${card.studentName} 这道题的手写笔迹`}
          triggerRef={zoomTriggerRef}
          documentUrl={ink.documentUrl}
          hasStrokes={ink.hasStrokes}
          onClose={() => {
            setZoomed(false);
            onZoomChange(false);
          }}
        />
      )}
    </div>
  );
}

/** 单张待批卡片（v11 去眩光双栏对照批改布局，V3 原生封存演算纸与矢量回放） */
export function PendingMarkCardPanel({
  card,
  position,
  commentValue,
  markPending,
  onCommentChange,
  onMark,
  onZoomChange,
}: {
  readonly card: PendingMarkCard;
  readonly position: { readonly index: number; readonly total: number };
  readonly commentValue: string;
  readonly markPending: boolean;
  readonly onCommentChange: (value: string) => void;
  readonly onMark: (mark: "correct" | "wrong") => void;
  readonly onZoomChange: (zoomed: boolean) => void;
}) {
  const showScratchpad =
    !HANDWRITTEN_TYPES.has(card.type) ||
    (card.scratchEvidence !== undefined &&
      card.scratchEvidence.state !== "none");

  return (
    <article
      className="flex flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-card-foreground shadow-[var(--card-shadow)] sm:p-5"
      aria-label={`待批卡片：${card.studentName}`}
    >
      <header className="flex flex-col gap-1.5 border-b border-[var(--border-hairline)] pb-3">
        <p className="flex flex-wrap items-center gap-2">
          <span className="text-base font-semibold">{card.studentName}</span>
          <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
            第 {position.index} / {position.total} 张
          </span>
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            交卷：{formatCnTime(card.submittedAt)}
          </span>
        </p>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <SourceBadge sourceType={card.sourceType} />
          <span className="min-w-0">{sourceContextOf(card)}</span>
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span
          className={`rounded-md px-2 py-0.5 text-xs font-medium ${QUESTION_TYPE_BADGE_CLASS[card.type]}`}
        >
          {QUESTION_TYPE_LABELS[card.type]}
        </span>
        <span
          role="img"
          className="text-xs text-amber-500"
          aria-label={`难度 ${card.difficulty} 星`}
        >
          {"★".repeat(card.difficulty)}
          <span className="text-muted-foreground/50">
            {"★".repeat(5 - card.difficulty)}
          </span>
        </span>
        {card.knowledge.map((name) => (
          <span
            key={name}
            className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
          >
            {name}
          </span>
        ))}
      </div>

      <RichMarkdown source={displayStemMd(card)} className="text-base" />
      {card.options !== undefined && (
        <ol className="flex flex-col gap-1.5" aria-label="选项">
          {card.options.map((option, index) => (
            <li
              key={option}
              className="flex min-h-10 items-start gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/35 px-3 py-2 text-sm"
            >
              <span className="mt-0.5 w-5 shrink-0 font-semibold">
                {letterOf(index)}
              </span>
              <RichMarkdown
                source={option}
                className="min-w-0 flex-1 text-sm"
              />
            </li>
          ))}
        </ol>
      )}

      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
          <p className="text-xs font-semibold text-foreground">
            学生手写笔迹与作答
          </p>

          <QueueInkThumbnail card={card} onZoomChange={onZoomChange} />

          {showScratchpad && (
            <KernelSealedScratchpad
              evidence={card.scratchEvidence ?? { state: "none" }}
            />
          )}

          <div className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-sm">
            <span className="shrink-0 text-muted-foreground">
              学生最终答案：
            </span>
            <span
              className={cn(
                "font-medium",
                card.answerText === null && "text-muted-foreground",
              )}
            >
              {card.answerText === null ? "未作答（仅笔迹）" : card.answerText}
            </span>
          </div>

          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>{responseTimeLabel(card.time)}</span>
            <span className="flex items-center gap-1">
              <Lightbulb aria-hidden className="size-3.5" />
              提示 {card.hintsUsed} 次
            </span>
            <span>改答 {card.changeCount ?? 0} 次</span>
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
          <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
            标准参考答案与高速批改
          </p>

          <div className="flex min-w-0 flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-sm">
            <span className="shrink-0 text-muted-foreground">参考答案：</span>
            {card.answers === null ? (
              <span className="font-medium">无标准答案（由你裁定）</span>
            ) : (
              <RichMarkdown
                source={formatReferenceAnswers(card.answers)}
                className="min-w-0 font-medium [&_p]:my-0"
              />
            )}
          </div>

          <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-hairline)] bg-card p-3.5">
            <div className="flex flex-wrap gap-2">
              <Button
                className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 bg-emerald-700 px-5 text-white hover:bg-emerald-800"
                disabled={markPending}
                onClick={() => onMark("correct")}
              >
                <Check aria-hidden />
                标对（1）
              </Button>
              <Button
                variant="destructive"
                className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 px-5"
                disabled={markPending}
                onClick={() => onMark("wrong")}
              >
                <X aria-hidden />
                标错（2）
              </Button>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="pending-comment-input"
                className="text-xs text-muted-foreground"
              >
                评语（标对 / 标错时会随判定一并提交）
              </label>
              <textarea
                id="pending-comment-input"
                className="min-h-20 rounded-lg border border-[var(--border-control)] bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                maxLength={TEACHER_COMMENT_MAX}
                rows={3}
                value={commentValue}
                placeholder="写给学生的批改评语（可不填）"
                onChange={(e) => onCommentChange(e.target.value)}
              />
            </div>
            {markPending && (
              <p className="text-xs text-muted-foreground">提交中…</p>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
