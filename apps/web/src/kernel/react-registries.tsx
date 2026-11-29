/**
 * OwnClass v3 Real React TSX Registries
 *
 * Truly imports and mounts OwnClass's real production components:
 * - `RichMarkdown` (`@/features/markdown/RichMarkdown`) -> BlockRendererRegistry
 * - `InkPad` (`./KernelInkPad` (`@ownclass/ink-kit`)) -> ToolMountRegistry (`ownclass.ink`, exclusiveGroup='pointer-capture')
 * - `AnnotationLayer` (`./KernelAnnotationPanel` (`annotation.db`)) -> ToolMountRegistry (`ownclass.annotation`, exclusiveGroup='pointer-capture')
 * - Scalar Input (`choice` / `multi` / `judge` / `fill` / `final`) -> ToolMountRegistry (`ownclass.scalar`)
 */
import type { ReactNode } from 'react';
import { Highlighter, PenLine, Sparkles } from 'lucide-react';
import { BlockRendererRegistry, ToolMountRegistry } from '@ownclass/web-sdk';
import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { KernelAnnotationPanel } from './KernelAnnotationPanel.js';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel.js';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad.js';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { toSafePublicProps } from './ownclass-registries.js';

export interface KernelToolExtra {
  readonly runId: RunId;
  readonly client?: OwnClassKernelClient;
  readonly nodeId?: string;
  readonly scalarValue?: unknown;
  readonly onScalarChange?: (val: unknown) => void;
  readonly onInkChange?: (doc: KernelInkDoc) => void;
  readonly initialInkDoc?: KernelInkDoc | undefined;
  readonly companionDraft?: { readonly text: string; readonly seq: number } | undefined;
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
      const title = typeof props['title'] === 'string' ? props['title'] : undefined;
      const contentMd = typeof props['contentMd'] === 'string' ? props['contentMd'] : '';
      return (
        <section className="rounded-lg border bg-muted/20 p-4" data-block-kind={ctx.item.kind}>
          {title ? <h3 className="mb-2 text-sm font-semibold">{title}</h3> : null}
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
      const title = typeof props['title'] === 'string' ? props['title'] : undefined;
      const markdown = typeof props['markdown'] === 'string' ? props['markdown'] : '';
      return (
        <article className="space-y-2" data-block-kind={ctx.item.kind}>
          {title ? <h2 className="text-lg font-bold">{title}</h2> : null}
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
      const title = typeof props['title'] === 'string' ? props['title'] : undefined;
      const introMd = typeof props['introMd'] === 'string' ? props['introMd'] : '';
      return (
        <div className="rounded-md border-l-2 border-primary/50 pl-3" data-block-kind={ctx.item.kind}>
          {title ? <div className="text-sm font-medium">{title}</div> : null}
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
      const stemMd = typeof props['stemMd'] === 'string' ? props['stemMd'] : '';
      const options = Array.isArray(props['options']) ? (props['options'] as string[]) : undefined;
      return (
        <div className="space-y-2" data-block-kind={ctx.item.kind}>
          <RichMarkdown source={stemMd} />
          {options && options.length > 0 ? (
            <ul className="space-y-1 pl-4 text-sm">
              {options.map((opt, idx) => (
                <li key={idx} className="flex gap-2">
                  <span className="font-mono font-semibold">{String.fromCharCode(65 + idx)}.</span>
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
    <div className="rounded border border-dashed p-3 text-xs text-muted-foreground" data-block-kind={ctx.item.kind}>
      未注册文档块类型：{ctx.item.kind}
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
export function createReactToolMountRegistry(): ToolMountRegistry<ReactNode, KernelToolExtra> {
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
        className={`inline-flex min-h-[44px] items-center gap-1 rounded-md border px-2.5 text-xs font-medium ${
          ctx.isActive ? 'border-primary bg-primary text-primary-foreground' : 'bg-background hover:bg-muted'
        }`}
      >
        <PenLine className="h-3.5 w-3.5" />
        <span>{ctx.isActive ? '收起手写' : '手写作答'}</span>
      </button>
    ),
    renderSurface: (ctx) => (
      <div className="mt-2 rounded-lg border p-2">
        <KernelInkPad
          inputEnabled={!ctx.readOnly && ctx.isActive}
          initial={ctx.extra?.initialInkDoc}
          label={`${ctx.nodeId ?? '本题'}手写作答区`}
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
        className={`inline-flex min-h-[44px] items-center gap-1 rounded-md border px-2.5 text-xs font-medium ${
          ctx.isActive ? 'border-amber-500 bg-amber-500 text-white' : 'bg-background hover:bg-muted'
        }`}
      >
        <Highlighter className="h-3.5 w-3.5" />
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
    surfaceMount: 'block-overlay',
    activationMode: 'toggle',
    defaultOrder: 30,
    isAvailable: () => true,
    renderTrigger: (ctx) => (
      <button
        type="button"
        onClick={ctx.toggle}
        aria-pressed={ctx.isActive}
        className={`inline-flex min-h-[44px] items-center gap-1 rounded-md border px-2.5 text-xs font-medium ${
          ctx.isActive ? 'border-indigo-500 bg-indigo-500 text-white' : 'bg-background hover:bg-muted'
        }`}
      >
        <Sparkles className="h-3.5 w-3.5" />
        <span>{ctx.isActive ? '收起伴学' : 'AI 伴学'}</span>
      </button>
    ),
    renderSurface: (ctx) =>
      ctx.extra?.runId && ctx.extra.client ? (
        <KernelAiCompanionPanel
          client={ctx.extra.client}
          transcriptId={`run_${ctx.extra.runId}_${ctx.nodeId ?? 'global'}`}
          readOnly={ctx.readOnly}
          externalDraft={ctx.extra.companionDraft}
          onClose={ctx.deactivate}
        />
      ) : null,
  });

  return reg;
}
