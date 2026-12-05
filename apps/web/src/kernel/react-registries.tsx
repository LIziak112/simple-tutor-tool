/**
 * OwnClass v3 Real React TSX Registries
 *
 * Truly imports and mounts OwnClass's real production components:
 * - `RichMarkdown` (`@/features/markdown/RichMarkdown`) -> BlockRendererRegistry
 * - `InkPad` (`./KernelInkPad` (`@ownclass/ink-kit`)) -> ToolMountRegistry (`ownclass.ink`, exclusiveGroup='pointer-capture')
 * - `AnnotationLayer` (`./KernelAnnotationPanel` (`annotation.db`)) -> ToolMountRegistry (`ownclass.annotation`, exclusiveGroup='pointer-capture')
 * - Scalar Input (`choice` / `multi` / `judge` / `fill` / `final`) -> ToolMountRegistry (`ownclass.scalar`)
 */
import type { RunId } from '@learning-kernel/core';
import {
  BlockRendererRegistry,
  type BlockRenderContext,
  type OwnClassKernelClient,
  ToolMountRegistry,
} from '@ownclass/web-sdk';
import { slotNumberedContentOf } from '@tutor/md-dsl';
import { Highlighter, NotebookPen, PenLine, Sparkles } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel.js';
import { KernelAnnotationPanel } from './KernelAnnotationPanel.js';
import { optionInkAnchor, questionInkAnchor } from './question-ink-anchors.js';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad.js';
import { KernelScratchpadPanel } from './KernelScratchpadPanel.js';
import { extractNestedBlockItems, toSafePublicProps } from './ownclass-registries.js';

export interface KernelToolExtra {
  readonly runId: RunId;
  readonly client?: OwnClassKernelClient;
  readonly workspaceReadOnly?: boolean | undefined;
  readonly nodeId?: string;
  readonly annotationTargetId?: string | undefined;
  readonly annotationDraftScope?: string | undefined;
  readonly scratchScope?: string | undefined;
  readonly scratchBusy?: boolean | undefined;
  readonly onScratchSettling?: ((flush: (() => Promise<boolean>) | undefined) => void) | undefined;
  readonly scalarValue?: unknown;
  readonly onScalarChange?: (val: unknown) => void;
  readonly onInkChange?: (doc: KernelInkDoc) => void;
  readonly initialInkDoc?: KernelInkDoc | undefined;
  readonly companionDraft?:
    | { readonly text: string; readonly seq: number }
    | undefined;
}

const TOOL_TRIGGER_BASE =
  'inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 pointer-coarse:px-3 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors';
const TOOL_TRIGGER_IDLE =
  'border-[var(--border-control)] bg-card text-foreground hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]';
const TOOL_TRIGGER_ACTIVE =
  'border-primary bg-[var(--surface-selected)] text-primary shadow-2xs';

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

/** Real React BlockRendererRegistry backed by OwnClass's `RichMarkdown` pipeline. */
export function createReactBlockRegistry(): BlockRendererRegistry<ReactNode> {
  const reg = new BlockRendererRegistry<ReactNode>();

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
      return (
        <section
          className="space-y-2.5 text-[15px] leading-[1.75] text-foreground"
          data-block-kind={ctx.item.kind}
        >
          {title ? (
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          ) : null}
          {contentMd ? <RichMarkdown source={contentMd} /> : null}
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
      return (
        <article className="space-y-2.5" data-block-kind={ctx.item.kind}>
          {title ? (
            <h2 className="text-base font-semibold text-foreground">{title}</h2>
          ) : null}
          <RichMarkdown source={markdown} />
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
          {introMd ? <RichMarkdown source={introMd} /> : null}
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
      const stemMd =
        typeof props['stemMd'] === 'string' ? props['stemMd'] : '';
      const options = Array.isArray(props['options'])
        ? (props['options'] as string[])
        : [];
      return (
        <div className="space-y-2" data-block-kind={ctx.item.kind}>
          <div data-question-ink-anchor={questionInkAnchor(ctx.item, 'stem', stemMd)}>
            <RichMarkdown source={stemMd} />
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
 * Real React ToolMountRegistry wiring `InkPad` & `AnnotationLayer` with:
 * - Configurable trigger placement (`page-header` OR `block-header`)
 * - Lazy surface mounting (`activationMode: 'toggle'`)
 * - Shared `exclusiveGroup: 'pointer-capture'` so InkPad & AnnotationLayer never fight over touch/pen events
 */
export function createReactToolMountRegistry(): ToolMountRegistry<
  ReactNode,
  KernelToolExtra
> {
  const reg = new ToolMountRegistry<ReactNode, KernelToolExtra>();

  // 1. Hand-writing InkPad tool (supports page-header OR block-header trigger, renders in slot-inline)
  reg.register({
    toolId: 'ownclass.ink',
    displayName: '手写作答',
    iconKey: 'pen',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'slot-inline',
    activationMode: 'toggle',
    keepAlive: true,
    exclusiveGroup: 'pointer-capture',
    defaultOrder: 10,
    isAvailable: (ctx) => Boolean(ctx.slotDriverIds?.includes('ownclass.ink')),
    renderTrigger: (ctx) => (
      <button
        type="button"
        onClick={ctx.toggle}
        aria-pressed={ctx.isActive}
        className={`${TOOL_TRIGGER_BASE} ${
          ctx.isActive ? TOOL_TRIGGER_ACTIVE : TOOL_TRIGGER_IDLE
        }`}
      >
        <PenLine aria-hidden className="size-3.5" />
        <span>{ctx.isActive ? '收起手写' : '手写作答'}</span>
      </button>
    ),
    renderSurface: (ctx) => (
      <div className="mt-2">
        <KernelInkPad
          inputEnabled={!ctx.readOnly && ctx.isActive}
          initial={ctx.extra?.initialInkDoc}
          label="手写演算区"
          onDocChange={(doc) => ctx.extra?.onInkChange?.(doc)}
        />
      </div>
    ),
  });

  // 2. Question Stem AnnotationLayer tool (supports page-header OR block-header trigger, renders in block-overlay)
  reg.register({
    toolId: 'ownclass.annotation',
    displayName: '圈画题干',
    iconKey: 'highlighter',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'block-overlay',
    activationMode: 'toggle',
    exclusiveGroup: 'pointer-capture',
    keepAlive: true,
    defaultOrder: 20,
    isAvailable: (ctx) => Boolean(ctx.nodeId),
    renderTrigger: (ctx) => (
      <button
        type="button"
        onClick={ctx.toggle}
        aria-pressed={ctx.isActive}
        className={`${TOOL_TRIGGER_BASE} ${
          ctx.isActive ? TOOL_TRIGGER_ACTIVE : TOOL_TRIGGER_IDLE
        }`}
      >
        <Highlighter aria-hidden className="size-3.5" />
        <span>{ctx.isActive ? (ctx.readOnly ? '收起圈画' : '完成圈画') : (ctx.readOnly ? '查看题干圈画' : '圈画题干')}</span>
      </button>
    ),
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
          onClose={ctx.deactivate}
        />
      ) : null,
  });

  reg.register({
    toolId: 'ownclass.scratchpad',
    displayName: '演算纸',
    iconKey: 'notebook-pen',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'slot-inline',
    activationMode: 'toggle',
    exclusiveGroup: 'pointer-capture',
    keepAlive: true,
    defaultOrder: 25,
    isAvailable: (ctx) => ctx.role === 'student' && Boolean(ctx.nodeId) && !ctx.readOnly,
    renderTrigger: (ctx) => (
      <button
        type="button"
        onClick={ctx.toggle}
        aria-pressed={ctx.isActive}
        className={TOOL_TRIGGER_BASE + ' ' + (ctx.isActive ? TOOL_TRIGGER_ACTIVE : TOOL_TRIGGER_IDLE)}
      >
        <NotebookPen aria-hidden className="size-3.5" />
        <span>{ctx.isActive ? '收起演算纸' : '演算纸'}</span>
      </button>
    ),
    renderSurface: (ctx) => ctx.extra && ctx.nodeId ? (
      <KernelScratchpadPanel
        runId={ctx.extra.runId}
        nodeId={ctx.nodeId}
        scope={ctx.extra.scratchScope}
        inputEnabled={ctx.isActive && !ctx.readOnly && !ctx.extra.scratchBusy}
        onSettling={ctx.extra.onScratchSettling}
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
    exclusiveGroup: 'pointer-capture',
    keepAlive: true,
    defaultOrder: 15,
    isAvailable: (ctx) => ctx.scopeKey.startsWith('material:') && !ctx.readOnly,
    renderSurface: () => null,
  });

  // 3. Plane 2 Cognitive AI Companion & Memory Panel (backed by cognitive.db)
  reg.register({
    toolId: 'ownclass.ai_companion',
    displayName: 'AI 伴学与记忆',
    iconKey: 'sparkles',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'floating-panel',
    activationMode: 'toggle',
    defaultOrder: 30,
    isAvailable: () => true,
    renderTrigger: (ctx) => (
      <button
        type="button"
        onClick={ctx.toggle}
        aria-pressed={ctx.isActive}
        className={`${TOOL_TRIGGER_BASE} ${
          ctx.isActive ? TOOL_TRIGGER_ACTIVE : TOOL_TRIGGER_IDLE
        }`}
      >
        <Sparkles aria-hidden className="size-3.5" />
        <span>{ctx.isActive ? '收起伴学' : 'AI 伴学'}</span>
      </button>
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
