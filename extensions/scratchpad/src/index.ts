import { InkCanvasEngine, type InkKitStroke } from '@ownclass/ink-kit';
import {
  PluginSemVerSchema,
  type LocalOnlyMountContext,
  type WorkspaceToolDescriptor,
} from '@ownclass/workspace-shell/core';

export interface ScratchpadDraft {
  readonly strokes: readonly InkKitStroke[];
}

export interface ScratchpadMountHandle {
  readonly mode: 'local_only';
  readonly engine: InkCanvasEngine;
  readonly saveLocal: () => Promise<void>;
}

/**
 * Slot 11 Extension: Scratchpad (`local_only`).
 * Physically has NO remote commit or annotation save method — never touches Plane 1 or server.
 */
export function createScratchpadToolDescriptor(
  onMount?: (handle: ScratchpadMountHandle) => void
): WorkspaceToolDescriptor<ScratchpadDraft> {
  return {
    toolId: 'ext.scratchpad',
    version: PluginSemVerSchema.parse('1.0.0'),
    payloadSchemaVersion: 1,
    keepAlive: true,
    exclusiveGroup: 'ink_input',
    draftFormatCodecId: 'codec.scratchpad_local.v1',
    persistenceMode: 'local_only',
    renderInstance: (ctx: LocalOnlyMountContext<ScratchpadDraft>) => {
      const engine = new InkCanvasEngine({ initialStrokes: ctx.initialDraft.strokes });
      onMount?.({
        mode: 'local_only',
        engine,
        saveLocal: () => ctx.saveLocalDraft({ draft: { strokes: engine.getStrokes() } }),
      });
      return () => {};
    },
  };
}
