import { InkCanvasEngine, type InkKitStroke } from '@ownclass/ink-kit';
import {
  PluginSemVerSchema,
  validateDraftWithApprovedCodec,
  type SlotDeliveryMountContext,
  type WorkspaceToolDescriptor,
} from '@ownclass/workspace-shell/core';

export interface HandwritingDraft {
  readonly strokes: readonly InkKitStroke[];
}

export interface HandwritingMountHandle {
  readonly mode: SlotDeliveryMountContext<HandwritingDraft>['mode'];
  readonly engine: InkCanvasEngine;
  readonly submitCurrent?: () => Promise<
    | { readonly status: 'committed'; readonly artifactId: string }
    | { readonly status: 'stale_lease_dropped' }
    | { readonly status: 'tombstoned' }
    | { readonly status: 'codec_rejected'; readonly reason: string }
    | { readonly status: 'server_rejected'; readonly reason: string }
  >;
}

/**
 * Slot 11 Extension: Handwriting Delivery Tool (`slot_delivery`).
 * Composes `@ownclass/ink-kit` without any horizontal import of sibling extensions.
 */
export function createHandwritingToolDescriptor(
  onMount?: (handle: HandwritingMountHandle) => void
): WorkspaceToolDescriptor<HandwritingDraft> {
  return {
    toolId: 'ext.handwriting',
    version: PluginSemVerSchema.parse('1.0.0'),
    payloadSchemaVersion: 1,
    keepAlive: true,
    exclusiveGroup: 'ink_input',
    draftFormatCodecId: 'codec.ink_strokes.v1',
    persistenceMode: 'slot_delivery',
    pairedArtifactDriverId: 'ownclass.ink',
    renderInstance: (ctx: SlotDeliveryMountContext<HandwritingDraft>) => {
      const engine = new InkCanvasEngine({ initialStrokes: ctx.initialDraft.strokes });
      if (ctx.mode === 'slot_delivery_locked') {
        onMount?.({ mode: 'slot_delivery_locked', engine });
        return () => {};
      }
      const handle: HandwritingMountHandle = {
        mode: 'slot_delivery_writable',
        engine,
        submitCurrent: async () => {
          const draft: HandwritingDraft = { strokes: engine.getStrokes() };
          const check = validateDraftWithApprovedCodec('codec.ink_strokes.v1', draft);
          if (!check.ok) {
            return { status: 'codec_rejected', reason: check.reason };
          }
          const res = await ctx.commitDelivery({ draft, payloadSchemaVersion: 1 });
          if (res.status === 'tombstoned') return { status: 'tombstoned' };
          return res;
        },
      };
      onMount?.(handle);
      return () => {};
    },
  };
}
