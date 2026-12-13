/**
 * OwnClass v3 Real React TSX Registries (V2 Header Trigger, Single-Canvas Parity & Per-Block ErrorBoundary)
 *
 * - `RichMarkdown` (`@/features/markdown/RichMarkdown`) -> BlockRendererRegistry (wrapped per-block in `KernelBlockErrorBoundary`)
 * - `KernelAnnotationPanel` -> ToolMountRegistry (`ownclass.annotation`, order 10, frameless `圈画`)
 * - Strictly mutually-exclusive `ownclass.scratchpad` (`草稿`, non-handwritten) OR `ownclass.ink` (`手写`, handwritten) at order 20
 * - `KernelAiCompanionPanel` -> ToolMountRegistry (`ownclass.ai_companion`, order 30, frameless `✨`)
 */
import type { RunId } from '@learning-kernel/core';
import {
  BlockRendererRegistry,
  type BlockRenderContext,
  type OwnClassKernelClient,
  ToolMountRegistry,
} from '@ownclass/web-sdk';
import { slotNumberedContentOf } from '@tutor/md-dsl';
import { Eye, NotebookPen, Pencil, RotateCcw, Sparkles, TriangleAlert } from 'lucide-react';
import { Component, Fragment, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import {
  QuestionDslContext,
  resolveQuestionDslVersion,
} from '@/features/question-display/question-render-context';
import { UI_COPY } from '@/lib/copy';
import { stripDuplicateTrailingChoiceOptions } from './choice-stem-dedup.js';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel.js';
import { KernelAnnotationPanel } from './KernelAnnotationPanel.js';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad.js';
import type { ScratchpadLayoutMode } from './KernelNoteScratchpad.js';
import { KernelScratchpadPanel } from './KernelScratchpadPanel.js';
import { OPTION_CARD_TYPES } from './kernel-attempt-formatters.js';
import { extractNestedBlockItems, toSafePublicProps } from './ownclass-registries.js';
import { optionInkAnchor, questionInkAnchor } from './question-ink-anchors.js';
import { judgeDisplayStemOf } from './slot-input-renderers.js';

const CHOICE_BLOCK_KINDS: ReadonlySet<string> = new Set([
  'ownclass.question.choice',
  'ownclass.question.single-choice',
  'ownclass.question.multi',
  'ownclass.question.multi-choice',
  'ownclass.question.multiple-choice',
]);

export interface KernelToolExtra {
  readonly runId: RunId;
  readonly client?: OwnClassKernelClient;
  readonly workspaceReadOnly?: boolean | undefined;
  readonly nodeId?: string;
  readonly annotationTargetId?: string | undefined;
  readonly annotationDraftScope?: string | undefined;
  readonly annotationVisible?: boolean | undefined;
  readonly annotationStrokeCount?: number | undefined;
  readonly onAnnotationStrokeCountChange?: ((count: number) => void) | undefined;
  readonly onShowAnnotation?: (() => void) | undefined;
  readonly scratchScope?: string | undefined;
  readonly scratchBusy?: boolean | undefined;
  readonly scratchStrokeCount?: number | undefined;
  readonly onScratchStrokeCountChange?: ((count: number) => void) | undefined;
  readonly scratchLayout?: ScratchpadLayoutMode | undefined;
  readonly onScratchLayoutChange?: ((mode: ScratchpadLayoutMode) => void) | undefined;
  readonly stemPreviewNode?: ReactNode | undefined;
  readonly formalInkManagedInline?: boolean | undefined;
  readonly formalInkExpanded?: boolean | undefined;
  readonly formalInkHasStrokes?: boolean | undefined;
  readonly hasOtherScopePointerActive?: boolean | undefined;
  readonly onExpandFormalInk?: (() => void) | undefined;
  readonly onCollapseFormalInk?: (() => void) | undefined;
  readonly onScratchSettling?: ((flush: (() => Promise<boolean>) | undefined) => void) | undefined;
  readonly scalarValue?: unknown;
  readonly onScalarChange?: (val: unknown) => void;
  readonly onInkChange?: (doc: KernelInkDoc) => void;
  readonly initialInkDoc?: KernelInkDoc | undefined;
  readonly companionDraft?:
    | { readonly text: string; readonly seq: number }
    | undefined;
}

interface KernelBlockErrorCardProps {
  readonly itemKind: string;
  readonly itemId: string;
  readonly onRetry?: (() => void) | undefined;
}

export function KernelBlockDegradedCard({ itemKind, itemId, onRetry }: KernelBlockErrorCardProps) {
  return (
    <div
      role="status"
      data-slot="block-error-boundary"
      data-block-kind={itemKind}
      data-block-item-id={itemId}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3.5 py-2.5 text-xs text-[var(--status-warning-fg)]"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="flex items-center gap-1.5 font-semibold">
          <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
          <span>{UI_COPY.blockBoundary.degradedTitle}</span>
        </p>
        <p className="leading-relaxed opacity-90">{UI_COPY.blockBoundary.degradedHint}</p>
      </div>
      {onRetry ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 gap-1 text-xs"
        >
          <RotateCcw aria-hidden className="size-3" />
          <span>{UI_COPY.blockBoundary.retryAction}</span>
        </Button>
      ) : null}
    </div>
  );
}

interface KernelBlockErrorBoundaryProps {
  readonly resetKey: string;
  readonly itemKind: string;
  readonly itemId: string;
  readonly children: ReactNode;
}

interface KernelBlockErrorBoundaryState {
  readonly failed: boolean;
  readonly resetKey: string;
}

export class KernelBlockErrorBoundary extends Component<
  KernelBlockErrorBoundaryProps,
  KernelBlockErrorBoundaryState
> {
  override state: KernelBlockErrorBoundaryState = {
    failed: false,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromProps(
    nextProps: KernelBlockErrorBoundaryProps,
    prevState: KernelBlockErrorBoundaryState,
  ): Partial<KernelBlockErrorBoundaryState> | null {
    if (nextProps.resetKey !== prevState.resetKey) {
      return { failed: false, resetKey: nextProps.resetKey };
    }
    return null;
  }

  static getDerivedStateFromError(): Partial<KernelBlockErrorBoundaryState> {
    return { failed: true };
  }

  private readonly handleRetry = () => {
    this.setState({ failed: false });
  };

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <KernelBlockDegradedCard
          itemKind={this.props.itemKind}
          itemId={this.props.itemId}
          onRetry={this.handleRetry}
        />
      );
    }
    return this.props.children;
  }
}

function BlockRenderEvaluator({ evaluate }: { readonly evaluate: () => ReactNode }) {
  return <>{evaluate()}</>;
}

function materialSlotIds(value: unknown): readonly { readonly id: string }[] {
  if (!Array.isArray(value)) return [];
  const slots: { id: string }[] = [];
  for (const slot of value) {
    if (typeof slot !== 'object' || slot === null || Array.isArray(slot)) continue;
    const id: unknown = Reflect.get(slot, 'id');
    if (typeof id === 'string' && id.trim().length > 0) slots.push({ id: id.trim() });
  }
  return slots;
}

function renderNestedBlocks(
  value: unknown,
  renderBlock: BlockRenderContext<ReactNode>['renderBlock'],
): ReactNode {
  if (!renderBlock) return null;
  const children = extractNestedBlockItems(value);
  if (children.length === 0) return null;
  return (
    <div className="space-y-3">
      {children.map((child, index) => (
        <Fragment key={`${child.itemId}-${index}`}>{renderBlock(child)}</Fragment>
      ))}
    </div>
  );
}

class ReactSafeBlockRendererRegistry extends BlockRendererRegistry<ReactNode> {
  override render(ctx: BlockRenderContext<ReactNode>): ReactNode {
    const itemIdStr = typeof ctx.item.itemId === 'string' ? ctx.item.itemId : String(ctx.item.itemId ?? '');
    const depth = ctx.depth ?? 0;
    const resetKey = `${ctx.item.kind}:${itemIdStr}:${ctx.mode}:${depth}`;
    return (
      <KernelBlockErrorBoundary resetKey={resetKey} itemKind={ctx.item.kind} itemId={itemIdStr}>
        <BlockRenderEvaluator evaluate={() => super.render(ctx)} />
      </KernelBlockErrorBoundary>
    );
  }
}

/** Real React BlockRendererRegistry backed by OwnClass's `RichMarkdown` pipeline & per-block ErrorBoundary. */
export function createReactBlockRegistry(): BlockRendererRegistry<ReactNode> {
  const reg = new ReactSafeBlockRendererRegistry();

  reg.setErrorFallback((_err, ctx) => (
    <KernelBlockDegradedCard
      itemKind={ctx.item.kind}
      itemId={typeof ctx.item.itemId === 'string' ? ctx.item.itemId : String(ctx.item.itemId ?? '')}
    />
  ));

  reg.register({
    kind: 'ownclass.material',
    displayName: '共享材料',
    supportsAnnotations: true,
    render: (ctx) => {
      const props = toSafePublicProps(ctx.item.publicPayload);
      const title =
        typeof props['title'] === 'string' ? props['title'] : undefined;
      const rawContentMd =
        typeof props['contentMd'] === 'string' ? props['contentMd'] : '';
      const contentMd = slotNumberedContentOf(rawContentMd, materialSlotIds(props['slots']));
      const dslVersion = resolveQuestionDslVersion(props, { surface: 'material' });
      return (
        <section
          className="space-y-2.5 text-base leading-[1.75] text-foreground"
          data-block-kind={ctx.item.kind}
        >
          {title ? (
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          ) : null}
          {contentMd ? (
            <QuestionDslContext.Provider value={dslVersion}>
              <RichMarkdown source={contentMd} />
            </QuestionDslContext.Provider>
          ) : null}
          {renderNestedBlocks(props['children'], ctx.renderBlock)}
        </section>
      );
    },
  });

  reg.register({
    kind: 'ownclass.lecture',
    displayName: '讲义内容',
    supportsAnnotations: true,
    render: (ctx) => {
      const props = toSafePublicProps(ctx.item.publicPayload);
      const title =
        typeof props['title'] === 'string' ? props['title'] : undefined;
      const markdown =
        typeof props['markdown'] === 'string' ? props['markdown'] : '';
      const dslVersion = resolveQuestionDslVersion(props, { surface: 'lecture' });
      return (
        <article className="space-y-2.5" data-block-kind={ctx.item.kind}>
          {title ? (
            <h2 className="text-base font-semibold text-foreground">{title}</h2>
          ) : null}
          <QuestionDslContext.Provider value={dslVersion}>
            <RichMarkdown source={markdown} />
          </QuestionDslContext.Provider>
          {renderNestedBlocks(props['children'], ctx.renderBlock)}
        </article>
      );
    },
  });

  reg.register({
    kind: 'ownclass.group',
    displayName: '题组容器',
    supportsAnnotations: false,
    render: (ctx) => {
      const props = toSafePublicProps(ctx.item.publicPayload);
      const label =
        typeof props['label'] === 'string' ? props['label'] : undefined;
      const title =
        typeof props['title'] === 'string' ? props['title'] : undefined;
      const introMd =
        typeof props['introMd'] === 'string' ? props['introMd'] : '';
      const dslVersion = resolveQuestionDslVersion(props, { surface: 'material' });
      return (
        <div
          className="space-y-2.5 rounded-md border-l-2 border-primary/50 pl-3"
          data-block-kind={ctx.item.kind}
        >
          {label || title ? (
            <div className="flex flex-wrap items-center gap-2">
              {label ? (
                <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
                  {label}
                </span>
              ) : null}
              {title ? (
                <div className="text-sm font-medium text-foreground">{title}</div>
              ) : null}
            </div>
          ) : null}
          {introMd ? (
            <QuestionDslContext.Provider value={dslVersion}>
              <RichMarkdown source={introMd} />
            </QuestionDslContext.Provider>
          ) : null}
          {renderNestedBlocks(props['children'], ctx.renderBlock)}
        </div >
      );
    },
  });

  reg.register({
    kind: 'ownclass.question.judge',
    displayName: '判断题题干块（末尾空标记转括号）',
    supportsAnnotations: true,
    render: (ctx) => {
      const props = toSafePublicProps(ctx.item.publicPayload);
      const rawStemMd =
        typeof props['stemMd'] === 'string' ? props['stemMd'] : '';
      const dslVersion = resolveQuestionDslVersion(props, { surface: 'question' });
      return (
        <div className="space-y-2" data-block-kind={ctx.item.kind}>
          <QuestionDslContext.Provider value={dslVersion}>
            <div data-question-ink-anchor={questionInkAnchor(ctx.item, 'stem', rawStemMd)}>
              <RichMarkdown
                source={judgeDisplayStemOf(rawStemMd)}
                className="question-markdown text-base leading-[1.75]"
              />
            </div>
          </QuestionDslContext.Provider>
          {renderNestedBlocks(props['children'], ctx.renderBlock)}
        </div>
      );
    },
  });

  reg.register({
    kind: 'ownclass.question.*',
    displayName: '题目块（RichMarkdown 题干 + 公开选项）',
    supportsAnnotations: true,
    render: (ctx) => {
      const props = toSafePublicProps(ctx.item.publicPayload);
      const rawStemMd =
        typeof props['stemMd'] === 'string' ? props['stemMd'] : '';
      const options = Array.isArray(props['options'])
        ? props['options'].filter((opt): opt is string => typeof opt === 'string')
        : [];
      const slotOptions = Array.isArray(props['slotOptions'])
        ? props['slotOptions'].filter((opt): opt is string => typeof opt === 'string')
        : [];
      const dedupOptions = options.length >= 2 ? options : slotOptions;
      const rawPayloadType = props['type'];
      const isOptionChoiceBlock =
        CHOICE_BLOCK_KINDS.has(ctx.item.kind) ||
        (typeof rawPayloadType === 'string' && OPTION_CARD_TYPES.has(rawPayloadType));
      const displayStem =
        isOptionChoiceBlock && dedupOptions.length >= 2
          ? stripDuplicateTrailingChoiceOptions(rawStemMd, dedupOptions)
          : rawStemMd;
      const dslVersion = resolveQuestionDslVersion(props, { surface: 'question' });
      return (
        <div className="space-y-2" data-block-kind={ctx.item.kind}>
          <QuestionDslContext.Provider value={dslVersion}>
            <div data-question-ink-anchor={questionInkAnchor(ctx.item, 'stem', rawStemMd)}>
              <RichMarkdown
                source={displayStem}
                className="question-markdown text-base leading-[1.75]"
              />
            </div>
            {options.length > 0 ? (
              <ul className="space-y-1 pl-4 text-sm">
                {options.map((opt, idx) => (
                  <li key={idx} data-question-ink-anchor={optionInkAnchor(ctx.item, options, idx)} className="flex gap-2">
                    <span className="font-mono font-semibold">
                      {String.fromCharCode(65 + idx)}.
                    </span>
                    <RichMarkdown source={opt} />
                  </li>
                ))}
              </ul>
            ) : null}
          </QuestionDslContext.Provider>
          {renderNestedBlocks(props['children'], ctx.renderBlock)}
        </div>
      );
    },
  });

  reg.setFallback((ctx) => (
    <div
      className="rounded-lg border border-dashed border-[var(--border-hairline)] p-3 text-xs text-muted-foreground"
      data-block-kind={ctx.item.kind}
    >
      暂不支持的内容块：{ctx.item.kind}
    </div>
  ));

  return reg;
}

/**
 * Real React ToolMountRegistry aligned 1:1 with V2 `AttemptQuestionMeta`:
 * - Order 10: `ownclass.annotation` (`圈画`)
 * - Order 20: Strictly mutually-exclusive `ownclass.scratchpad` (`草稿`) OR `ownclass.ink` (`手写`)
 * - Order 30: `ownclass.ai_companion` (`✨`, `aria-label="AI 伴学"`)
 */
export function createReactToolMountRegistry(): ToolMountRegistry<
  ReactNode,
  KernelToolExtra
> {
  const reg = new ToolMountRegistry<ReactNode, KernelToolExtra>();

  reg.register({
    toolId: 'ownclass.annotation',
    displayName: '圈画',
    iconKey: 'highlighter',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'block-overlay',
    activationMode: 'toggle',
    keepAlive: true,
    eagerMount: true,
    keepSurfaceVisibleWhenInactive: true,
    crossScopeExclusiveGroup: 'cross-scope-pointer',
    defaultOrder: 10,
    isAvailable: (ctx) => Boolean(ctx.nodeId),
    renderTrigger: (ctx) => {
      const strokeCount = ctx.extra?.annotationStrokeCount ?? 0;
      if (ctx.readOnly) {
        if (strokeCount <= 0 && !ctx.isActive) return null;
        return (
          <Button
            type="button"
            variant="ghost"
            title="回看题干圈画"
            aria-pressed={ctx.isActive}
            aria-expanded={ctx.isActive}
            data-annotation-trigger=""
            data-readonly-annotation-trigger=""
            onClick={() => {
              ctx.extra?.onShowAnnotation?.();
              ctx.toggle();
            }}
            className={`h-11 min-w-11 pointer-coarse:min-h-11 gap-1.5 px-2 text-sm font-medium ${
              ctx.isActive ? 'bg-accent text-primary' : ''
            }`}
          >
            <Eye aria-hidden className="size-4 text-primary" />
            <span className="sr-only sm:not-sr-only">查看圈画</span>
            <span aria-hidden className="size-1.5 rounded-full bg-primary" />
          </Button>
        );
      }
      const highlighted = ctx.isActive || strokeCount > 0;
      return (
        <Button
          type="button"
          variant="ghost"
          title="圈画题干"
          aria-pressed={ctx.isActive}
          aria-expanded={ctx.isActive}
          data-annotation-trigger=""
          onClick={() => {
            if (!ctx.isActive) ctx.extra?.onShowAnnotation?.();
            ctx.toggle();
          }}
          className={`h-11 min-w-11 pointer-coarse:min-h-11 gap-1.5 px-2 text-sm font-medium ${
            ctx.isActive ? 'bg-accent text-primary' : ''
          }`}
        >
          <Pencil aria-hidden className={`size-4 ${highlighted ? 'text-primary' : ''}`} />
          <span className="sr-only sm:not-sr-only">圈画</span>
          {strokeCount > 0 ? <span aria-hidden className="size-1.5 rounded-full bg-primary" /> : null}
        </Button>
      );
    },
    renderSurface: (ctx) =>
      ctx.extra?.runId && ctx.extra.client && ctx.nodeId ? (
        <KernelAnnotationPanel
          runId={ctx.extra.runId}
          nodeId={ctx.nodeId}
          client={ctx.extra.client}
          readOnly={ctx.readOnly}
          active={ctx.isActive}
          targetId={ctx.extra.annotationTargetId}
          draftScope={ctx.extra.annotationDraftScope}
          visible={ctx.extra.annotationVisible ?? true}
          onStrokeCountChange={ctx.extra.onAnnotationStrokeCountChange}
          onClose={ctx.deactivate}
        />
      ) : null,
  });

  reg.register({
    toolId: 'ownclass.material_ink',
    displayName: '圈画材料',
    iconKey: 'highlighter',
    allowedMounts: ['block-header'],
    defaultMount: 'block-header',
    surfaceMount: 'block-overlay',
    activationMode: 'toggle',
    keepAlive: true,
    crossScopeExclusiveGroup: 'cross-scope-pointer',
    defaultOrder: 15,
    isAvailable: (ctx) => ctx.scopeKey.startsWith('material:') && !ctx.readOnly,
    renderSurface: () => null,
  });

  reg.register({
    toolId: 'ownclass.ink',
    displayName: '手写',
    iconKey: 'pen',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'slot-inline',
    activationMode: 'toggle',
    keepAlive: true,
    crossScopeExclusiveGroup: 'cross-scope-pointer',
    defaultOrder: 20,
    isAvailable: (ctx) => Boolean(ctx.slotDriverIds?.includes('ownclass.ink')) && !ctx.readOnly,
    renderTrigger: (ctx) => {
      const managedInline = Boolean(ctx.extra?.formalInkManagedInline);
      const isExpanded = managedInline ? Boolean(ctx.extra?.formalInkExpanded) : ctx.isActive;
      const hasStrokes = Boolean(ctx.extra?.formalInkHasStrokes);
      const highlighted = isExpanded || ctx.isActive || hasStrokes;
      return (
        <Button
          type="button"
          variant="ghost"
          title="手写作答"
          aria-pressed={ctx.isActive}
          aria-expanded={isExpanded}
          data-paper-trigger=""
          onClick={() => {
            if (!managedInline) {
              ctx.toggle();
              return;
            }
            if (!isExpanded) {
              ctx.activate();
              ctx.extra?.onExpandFormalInk?.();
              return;
            }
            if (!ctx.isActive && ctx.extra?.hasOtherScopePointerActive) {
              ctx.activate();
              return;
            }
            ctx.deactivate();
            ctx.extra?.onCollapseFormalInk?.();
          }}
          className={`h-11 min-w-11 pointer-coarse:min-h-11 gap-1.5 px-2 text-sm font-medium ${
            isExpanded ? 'bg-accent/60 text-primary' : ''
          }`}
        >
          <NotebookPen aria-hidden className={`size-4 ${highlighted ? 'text-primary' : ''}`} />
          <span className="sr-only sm:not-sr-only">手写</span>
          {hasStrokes ? <span aria-hidden className="size-1.5 rounded-full bg-primary" /> : null}
        </Button>
      );
    },
    renderSurface: (ctx) => {
      if (ctx.extra?.formalInkManagedInline) return null;
      return (
        <div className="mt-2">
          <KernelInkPad
            inputEnabled={!ctx.readOnly && ctx.isActive}
            initial={ctx.extra?.initialInkDoc}
            label="手写演算区"
            onDocChange={(doc) => ctx.extra?.onInkChange?.(doc)}
          />
        </div>
      );
    },
  });

  reg.register({
    toolId: 'ownclass.scratchpad',
    displayName: '草稿',
    iconKey: 'notebook-pen',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'slot-inline',
    activationMode: 'toggle',
    keepAlive: true,
    crossScopeExclusiveGroup: 'cross-scope-pointer',
    defaultOrder: 20,
    isAvailable: (ctx) =>
      (ctx.role === 'student' || ctx.role === 'personal') &&
      Boolean(ctx.nodeId) &&
      !ctx.slotDriverIds?.includes('ownclass.ink') &&
      !ctx.readOnly,
    renderTrigger: (ctx) => {
      const strokeCount = ctx.extra?.scratchStrokeCount ?? 0;
      const highlighted = ctx.isActive || strokeCount > 0;
      return (
        <Button
          type="button"
          variant="ghost"
          title="草稿纸"
          aria-pressed={ctx.isActive}
          aria-expanded={ctx.isActive}
          data-paper-trigger=""
          onClick={ctx.toggle}
          className={`h-11 min-w-11 pointer-coarse:min-h-11 gap-1.5 px-2 text-sm font-medium ${
            ctx.isActive ? 'bg-accent text-primary' : ''
          }`}
        >
          <NotebookPen aria-hidden className={`size-4 ${highlighted ? 'text-primary' : ''}`} />
          <span className="sr-only sm:not-sr-only">草稿</span>
          {strokeCount > 0 ? <span aria-hidden className="size-1.5 rounded-full bg-primary" /> : null}
        </Button>
      );
    },
    renderSurface: (ctx) =>
      ctx.extra && ctx.nodeId ? (
        <KernelScratchpadPanel
          runId={ctx.extra.runId}
          nodeId={ctx.nodeId}
          scope={ctx.extra.scratchScope}
          inputEnabled={ctx.isActive && !ctx.readOnly && !ctx.extra.scratchBusy}
          onSettling={ctx.extra.onScratchSettling}
          layout={ctx.extra.scratchLayout}
          onLayoutChange={ctx.extra.onScratchLayoutChange}
          onStrokeCountChange={ctx.extra.onScratchStrokeCountChange}
          stemPreview={ctx.extra.stemPreviewNode}
        />
      ) : null,
  });

  reg.register({
    toolId: 'ownclass.ai_companion',
    displayName: 'AI 伴学',
    iconKey: 'sparkles',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'floating-panel',
    activationMode: 'toggle',
    defaultOrder: 30,
    isAvailable: () => true,
    renderTrigger: (ctx) => (
      <Button
        type="button"
        variant="ghost"
        onClick={ctx.toggle}
        aria-pressed={ctx.isActive}
        aria-label="AI 伴学"
        title="AI 伴学"
        className={`size-11 pointer-coarse:min-h-11 p-0 ${
          ctx.isActive ? 'bg-accent text-primary' : ''
        }`}
      >
        <Sparkles aria-hidden className={`size-4 ${ctx.isActive ? 'text-primary' : ''}`} />
      </Button>
    ),
    renderSurface: (ctx) =>
      ctx.extra?.runId && ctx.extra.client ? (
        <KernelAiCompanionPanel
          client={ctx.extra.client}
          transcriptId={`run_${ctx.extra.runId}_${ctx.nodeId ?? 'global'}`}
          runId={ctx.extra.runId}
          questionId={ctx.nodeId ?? ctx.extra.nodeId}
          isActive={ctx.isActive}
          readOnly={Boolean(ctx.extra.workspaceReadOnly)}
          externalDraft={ctx.extra.companionDraft}
          onClose={ctx.deactivate}
        />
      ) : null,
  });

  return reg;
}
