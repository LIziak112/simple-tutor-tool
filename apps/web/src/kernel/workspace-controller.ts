/**
 * OwnClass v3 Kernel-Native Workspace Controller (Strict TS, M-3/M-4/L-1 Fixed)
 */
import type {
  ArtifactRef,
  CompiledSpec,
  NodeId,
  ProjectedNodeView,
  ProjectedView,
  PublicContentItem,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type BlockRenderContext,
  type BlockRendererRegistry,
  type SlotToolRegistry,
} from '@ownclass/web-sdk';
import {
  createOwnClassBlockRegistry,
  createOwnClassToolRegistry,
  type RenderedBlockNode,
  type RenderedToolNode,
} from './ownclass-registries.js';

export interface WorkspaceNodeModel {
  readonly nodeId: NodeId;
  readonly materialBlocks: readonly RenderedBlockNode[];
  readonly questionBlocks: readonly RenderedBlockNode[];
  readonly slotTools: readonly RenderedToolNode[];
  readonly completed: boolean;
  readonly hasPendingEval: boolean;
  readonly canSubmit: boolean;
  readonly canAmend: boolean;
  readonly activeAmendTargetsBySlot: Readonly<Partial<Record<SlotId, string>>>;
  readonly canRequestHint: boolean;
  readonly feedback: ProjectedNodeView['feedback'];
}

export interface WorkspaceViewModel {
  readonly runId: RunId;
  readonly runCompleted: boolean;
  readonly deadlinePassed: boolean;
  readonly summary: ProjectedView['summary'];
  readonly progress: ProjectedView['progress'];
  readonly nodes: readonly WorkspaceNodeModel[];
}

export class OwnClassWorkspaceController {
  public readonly client: OwnClassKernelClient;
  public readonly blockRegistry: BlockRendererRegistry<RenderedBlockNode>;
  public readonly toolRegistry: SlotToolRegistry<RenderedToolNode>;

  constructor(options: {
    readonly client: OwnClassKernelClient;
    readonly blockRegistry?: BlockRendererRegistry<RenderedBlockNode>;
    readonly toolRegistry?: SlotToolRegistry<RenderedToolNode>;
  }) {
    this.client = options.client;
    this.blockRegistry = options.blockRegistry ?? createOwnClassBlockRegistry();
    this.toolRegistry = options.toolRegistry ?? createOwnClassToolRegistry();
  }

  buildViewModel(input: {
    readonly view: ProjectedView;
    readonly spec: CompiledSpec;
    readonly publicItems: ReadonlyMap<string, PublicContentItem>;
    readonly readOnly?: boolean;
    readonly mode?: BlockRenderContext['mode'];
  }): WorkspaceViewModel {
    const mode: BlockRenderContext['mode'] = input.mode ?? (input.readOnly ? 'readonly' : 'interactive');
    const isReadOnly = Boolean(input.readOnly) || mode !== 'interactive';
    const nodes: WorkspaceNodeModel[] = [];

    for (const nodeSpec of input.spec.nodes) {
      const nodeView = input.view.nodes?.[nodeSpec.nodeId];
      if (!nodeView) continue;

      const materialBlocks: RenderedBlockNode[] = [];
      for (const mref of nodeSpec.materialRefs) {
        const item = input.publicItems.get(`${mref.itemId}@${mref.version}`);
        if (item) materialBlocks.push(this.blockRegistry.render({ item, mode }));
      }

      const questionBlocks: RenderedBlockNode[] = [];
      const slotTools: RenderedToolNode[] = [];
      const deliveries = nodeView.attempts?.at(-1)?.deliveries ?? [];

      for (const slot of nodeSpec.slots) {
        if (slot.itemRef) {
          const item = input.publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`);
          if (item) questionBlocks.push(this.blockRegistry.render({ item, mode }));
        }

        // M-3 FIX: Reverse scan all deliveries in the latest attempt so partial multi-slot amends keep earlier slots!
        let existingArtifactRef: ArtifactRef | undefined;
        let existingScalarValue: unknown;
        for (let i = deliveries.length - 1; i >= 0; i--) {
          const entry = deliveries[i]?.entries.find((e) => e.slotId === slot.slotId);
          if (!entry) continue;
          const p = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
          if (p?.kind === 'artifact_ref') existingArtifactRef = p.ref;
          else if (p?.kind === 'scalar') existingScalarValue = p.value;
          break;
        }

        slotTools.push(
          this.toolRegistry.renderSlot({
            nodeId: nodeSpec.nodeId,
            slot,
            nodeView,
            readOnly: isReadOnly,
            ...(existingArtifactRef ? { existingArtifactRef } : {}),
            ...(existingScalarValue !== undefined ? { existingScalarValue } : {}),
          })
        );
      }

      nodes.push({
        nodeId: nodeSpec.nodeId,
        materialBlocks,
        questionBlocks,
        slotTools,
        completed: nodeView.completed,
        hasPendingEval: nodeView.hasPendingEval,
        canSubmit: !isReadOnly && nodeView.allowedCommands.includes('submit_delivery'),
        canAmend: !isReadOnly && nodeView.allowedCommands.includes('amend_delivery'),
        activeAmendTargetsBySlot: nodeView.activeAmendTargetsBySlot ?? {},
        canRequestHint: !isReadOnly && nodeView.allowedCommands.includes('request_hint'),
        feedback: nodeView.feedback,
      });
    }

    return {
      runId: input.view.runId,
      runCompleted: input.view.runCompleted,
      deadlinePassed: input.view.deadlinePassed,
      summary: input.view.summary,
      progress: input.view.progress,
      nodes,
    };
  }
}
