import { InkCanvasEngine, type InkKitStroke } from '@ownclass/ink-kit';
import {
  MutationIdSchema,
  PluginSemVerSchema,
  validateDraftWithApprovedCodec,
  type NodeAnnotationMountContext,
  type WorkspaceToolDescriptor,
} from '@ownclass/workspace-shell/core';

export interface AnnotationOverlayDraft {
  readonly anchorTargetId: string;
  readonly marks: readonly InkKitStroke[];
}

export interface AnnotationMountHandle {
  readonly mode: NodeAnnotationMountContext<AnnotationOverlayDraft>['mode'];
  readonly engine: InkCanvasEngine;
  readonly saveCurrent?: (mutationId: string, expectedRevision: number) => Promise<unknown>;
}

/**
 * Slot 11 Extension: Node Annotation Overlay (`node_annotation`).
 * Bound to BlockHostSurface; seals active strokes cleanly on layoutRevision changes (W-6).
 * Physically isolated from kernel grading deliveries.
 */
export function createAnnotationToolDescriptor(
  onMount?: (handle: AnnotationMountHandle) => void
): WorkspaceToolDescriptor<AnnotationOverlayDraft> {
  return {
    toolId: 'ext.annotation',
    version: PluginSemVerSchema.parse('1.0.0'),
    payloadSchemaVersion: 1,
    keepAlive: true,
    exclusiveGroup: 'ink_input',
    draftFormatCodecId: 'codec.annotation_marks.v1',
    persistenceMode: 'node_annotation',
    pairedArtifactDriverId: 'ownclass.annotation',
    renderInstance: (ctx: NodeAnnotationMountContext<AnnotationOverlayDraft>) => {
      const engine = new InkCanvasEngine({ initialStrokes: ctx.initialDraft.marks });
      // Subscribe to BlockHostSurface layout shifts for zero-tear dual-segment stroke closure
      const unsubscribe = ctx.hostSurface.onLayoutRevisionChange((nextRev) => {
        if (engine.isDrawing()) {
          engine.splitActiveStrokeOnLayoutShift(nextRev);
        }
      });

      if (ctx.mode === 'node_annotation_readonly') {
        onMount?.({ mode: 'node_annotation_readonly', engine });
        return () => unsubscribe();
      }

      onMount?.({
        mode: 'node_annotation_writable',
        engine,
        saveCurrent: async (mutationId: string, expectedRevision: number) => {
          const draft = { anchorTargetId: ctx.initialDraft.anchorTargetId, marks: engine.getStrokes() };
          const check = validateDraftWithApprovedCodec('codec.annotation_marks.v1', draft);
          if (!check.ok) return { status: 'codec_rejected', reason: check.reason };
          return ctx.saveAnnotation({
            draft,
            expectedRevision,
            mutationId: MutationIdSchema.parse(mutationId),
            payloadSchemaVersion: 1,
          });
        },
      });
      return () => unsubscribe();
    },
  };
}
