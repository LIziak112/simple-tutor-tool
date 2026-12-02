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
  type OwnClassKernelClient,
  ToolMountRegistry,
} from '@ownclass/web-sdk';
import { Highlighter, PenLine, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel.js';
import { KernelAnnotationPanel } from './KernelAnnotationPanel.js';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad.js';
import { toSafePublicProps } from './ownclass-registries.js';

export interface KernelToolExtra {
  readonly runId: RunId;
  readonly client?: OwnClassKernelClient;
  readonly workspaceReadOnly?: boolean | undefined;
  readonly nodeId?: string;
  readonly scalarValue?: unknown;
  readonly onScalarChange?: (val: unknown) => void;
  readonly onInkChange?: (doc: KernelInkDoc) => void;
  readonly initialInkDoc?: KernelInkDoc | undefined;
  readonly companionDraft?:
    | { readonly text: string; readonly seq: number }
    | undefined;
}

const TOOL_TRIGGER_BASE =
  'inline-flex min-h-8 max-md:min-h-11 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors';
const TOOL_TRIGGER_IDLE =
  'border-[var(--border-control)] bg-card text-foreground hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]';
const TOOL_TRIGGER_ACTIVE =
  'border-primary bg-[var(--surface-selected)] text-primary shadow-2xs';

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
      const contentMd =
        typeof props['contentMd'] === 'string' ? props['contentMd'] : '';
      return (
        <section
          className="space-y-2.5 text-[15px] leading-[1.75] text-foreground"
          data-block-kind={ctx.item.kind}
        >
          {title ? (
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          ) : null}
          <RichMarkdown source={contentMd} />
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
      const title =
        typeof props['title'] === 'string' ? props['title'] : undefined;
      const introMd =
        typeof props['introMd'] === 'string' ? props['introMd'] : '';
      return (
        <div
          className="rounded-md border-l-2 border-primary/50 pl-3"
          data-block-kind={ctx.item.kind}
        >
          {title ? (
            <div className="text-sm font-medium text-foreground">{title}</div>
          ) : null}
          {introMd ? <RichMarkdown source={introMd} /> : null}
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
        : undefined;
      return (
        <div className="space-y-2" data-block-kind={ctx.item.kind}>
          <RichMarkdown source={stemMd} />
          {options && options.length > 0 ? (
            <ul className="space-y-1 pl-4 text-sm">
              {options.map((opt, idx) => (
                <li key={idx} className="flex gap-2">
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
        <span>{ctx.isActive ? '完成圈画' : '圈画题干'}</span>
      </button>
    ),
    renderSurface: (ctx) =>
      ctx.extra?.runId && ctx.extra.client && ctx.nodeId ? (
        <KernelAnnotationPanel
          runId={ctx.extra.runId}
          nodeId={ctx.nodeId}
          client={ctx.extra.client}
          readOnly={ctx.readOnly}
          onClose={ctx.deactivate}
        />
      ) : null,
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
          readOnly={Boolean(ctx.extra.workspaceReadOnly)}
          externalDraft={ctx.extra.companionDraft}
          onClose={ctx.deactivate}
        />
      ) : null,
  });

  return reg;
}
