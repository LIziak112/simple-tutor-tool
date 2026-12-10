import type { NodeId } from '@learning-kernel/core';
import type {
  parseQuestionSlotMeta,
  ToolActivationController,
  ToolMountRegistry,
  ToolPlacementConfig,
} from '@ownclass/web-sdk';
import type { QuestionType } from '@tutor/contract';
import {
  CircleHelp,
  CircleX,
  Eye,
  EyeOff,
  Flag,
  FlagOff,
  Info,
  MoreHorizontal,
  NotebookPen,
} from 'lucide-react';
import { type ReactNode, useContext, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { LearningHostContext } from '@/features/learning-context/learning-context-store';
import { useMemoQuickCaptureScope } from '@/features/memos/MemoQuickCapture';
import { QuestionMemoAction } from '@/features/memos/QuestionMemoCapture';
import {
  QUESTION_TYPE_BADGE_CLASS,
  QUESTION_TYPE_LABELS,
} from '@/features/question-display/answer-format';
import { KERNEL_QUESTION_TYPE_LABELS, type OutcomeBadge } from './kernel-attempt-formatters.js';
import type { KernelToolExtra } from './react-registries.js';
import { ToolMountHost } from './ToolMountHost.js';

export interface KernelQuestionCardHeaderProps {
  readonly idx: number;
  readonly nodeId: NodeId;
  readonly meta: ReturnType<typeof parseQuestionSlotMeta>;
  readonly stemMd: string;
  readonly readOnly: boolean;
  readonly isLesson: boolean;
  readonly reviewAttemptId?: string | undefined;
  readonly completionLabel: string;
  readonly outcomeBadge: OutcomeBadge | null;
  readonly annotationStrokeCount: number;
  readonly annotationHidden: boolean;
  readonly onToggleAnnotationHidden: () => void;
  readonly toolRegistry: ToolMountRegistry<ReactNode, KernelToolExtra>;
  readonly toolController: ToolActivationController;
  readonly effectivePlacement: ToolPlacementConfig;
  readonly toolCtx: {
    readonly scopeKey: string;
    readonly nodeId: NodeId;
    readonly slotDriverIds: string[];
    readonly readOnly: boolean;
    readonly role: 'student';
  };
  readonly toolExtra: KernelToolExtra;
  readonly isFlagged?: boolean | undefined;
  readonly isUnsure?: boolean | undefined;
  readonly onToggleFlagged?: (() => void) | undefined;
  readonly onToggleUnsure?: (() => void) | undefined;
}

function isKnownQuestionType(val: string): val is QuestionType {
  return Object.prototype.hasOwnProperty.call(QUESTION_TYPE_LABELS, val);
}

function clampStars(difficulty: number): number {
  return Math.max(1, Math.min(5, Math.round(difficulty)));
}

function buildFallbackMemoPrefill(idx: number, typeLabel: string, stemMd: string): string {
  const snippet = stemMd.replace(/\s+/g, ' ').trim().slice(0, 140);
  if (!snippet) return `【第 ${idx + 1} 题 · ${typeLabel}】\n`;
  return `【第 ${idx + 1} 题 · ${typeLabel}】\n> ${snippet}\n\n`;
}

/**
 * 1:1 对齐 V2 `AttemptQuestionMeta`：
 * - 左侧：`第 N 题` + 彩色轻量题型徽章 + 完成度（做题态）/ 批改结果徽标 + 激活态小旗/琥珀问号；
 * - 未交卷做题态（`!readOnly`）默认完全隐藏难度星级与 `#考点` 标签防剧透（仅经 `··· -> 显示题目资料` 或复盘态展开）；
 * - 右侧：固定 4 枚无框 `variant="ghost"` 轻钮：`圈画`、`草稿` 或 `手写`（单画布互斥）、`✨`、`···`。
 */
export function KernelQuestionCardHeader({
  idx,
  nodeId,
  meta,
  stemMd,
  readOnly,
  isLesson,
  reviewAttemptId,
  completionLabel,
  outcomeBadge,
  annotationStrokeCount,
  annotationHidden,
  onToggleAnnotationHidden,
  toolRegistry,
  toolController,
  effectivePlacement,
  toolCtx,
  toolExtra,
  isFlagged,
  isUnsure,
  onToggleFlagged,
  onToggleUnsure,
}: KernelQuestionCardHeaderProps) {
  const [detailsOpen, setDetailsOpen] = useState(readOnly);
  const learningLease = useContext(LearningHostContext);
  const memoScope = useMemoQuickCaptureScope();

  useEffect(() => {
    setDetailsOpen(readOnly);
  }, [nodeId, readOnly]);

  const knownType = isKnownQuestionType(meta.questionType) ? meta.questionType : undefined;
  const typeLabel = knownType
    ? QUESTION_TYPE_LABELS[knownType]
    : (KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '题目');
  const badgeClass = knownType
    ? QUESTION_TYPE_BADGE_CLASS[knownType]
    : 'bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300';

  const surface: 'attempt' | 'result' | 'lesson' = isLesson
    ? 'lesson'
    : readOnly
      ? 'result'
      : 'attempt';
  const useLeaseMemoAction = Boolean(learningLease && reviewAttemptId);

  return (
    <div
      data-slot="question-header"
      className="flex min-h-11 flex-wrap items-start justify-between gap-2 sm:items-center"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
        <p className="flex items-center gap-2 text-sm font-semibold whitespace-nowrap text-foreground">
          <span>第 {idx + 1} 题</span>
        </p>
        <span className={`whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium ${badgeClass}`}>
          {typeLabel}
        </span>
        {!readOnly ? (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {completionLabel}
          </span>
        ) : null}
        {outcomeBadge ? (
          <span className={`whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium ${outcomeBadge.tone}`}>
            {outcomeBadge.label}
          </span>
        ) : null}
        {isFlagged ? (
          <Flag aria-label="待检查" className="size-3.5 shrink-0 fill-primary text-primary" />
        ) : null}
        {isUnsure ? (
          <CircleHelp
            aria-label="标过不会"
            className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          />
        ) : null}
        {detailsOpen ? (
          <div className="contents">
            {meta.difficulty !== undefined ? (
              <span
                role="img"
                className="whitespace-nowrap text-xs text-amber-500"
                aria-label={`难度 ${clampStars(meta.difficulty)} 星（满分 5 星）`}
              >
                {'★'.repeat(clampStars(meta.difficulty))}
                <span className="text-muted-foreground/50">
                  {'★'.repeat(5 - clampStars(meta.difficulty))}
                </span>
              </span>
            ) : null}
            {meta.knowledge.map((name) => (
              <span
                key={name}
                className="max-w-full break-words rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground"
              >
                {name}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-0 sm:gap-1">
        <ToolMountHost<KernelToolExtra>
          mount="block-header"
          className="flex items-center gap-0 sm:gap-1"
          registry={toolRegistry}
          controller={toolController}
          placement={effectivePlacement}
          context={toolCtx}
          extra={toolExtra}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="size-11 pointer-coarse:min-h-11 p-0"
              title="更多"
              aria-label={`第 ${idx + 1} 题更多`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <MoreHorizontal aria-hidden className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-48 max-w-[calc(100vw-24px)] motion-reduce:animate-none"
          >
            {useLeaseMemoAction ? (
              <QuestionMemoAction
                surface={surface}
                attemptId={reviewAttemptId}
                questionId={nodeId}
              />
            ) : memoScope ? (
              <DropdownMenuItem
                onSelect={() =>
                  memoScope.openCapture({
                    initialText: buildFallbackMemoPrefill(idx, typeLabel, stemMd),
                  })
                }
              >
                <NotebookPen aria-hidden className="size-4" />
                记随笔
              </DropdownMenuItem>
            ) : null}
            {annotationStrokeCount > 0 ? (
              <DropdownMenuItem onSelect={onToggleAnnotationHidden}>
                {annotationHidden ? <Eye aria-hidden /> : <EyeOff aria-hidden />}
                {annotationHidden ? '显示标画' : '隐藏标画'}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => setDetailsOpen((v) => !v)}>
              <Info aria-hidden />
              {detailsOpen ? '隐藏题目资料' : '显示题目资料'}
            </DropdownMenuItem>
            {onToggleFlagged || onToggleUnsure ? <DropdownMenuSeparator /> : null}
            {onToggleFlagged ? (
              <DropdownMenuItem onSelect={onToggleFlagged}>
                {isFlagged ? <FlagOff aria-hidden /> : <Flag aria-hidden />}
                {isFlagged ? '取消待检查' : '标记待检查'}
              </DropdownMenuItem>
            ) : null}
            {onToggleUnsure ? (
              <DropdownMenuItem onSelect={onToggleUnsure}>
                {isUnsure ? <CircleX aria-hidden /> : <CircleHelp aria-hidden />}
                {isUnsure ? '取消不会标记' : '标记不会（进错题本）'}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
