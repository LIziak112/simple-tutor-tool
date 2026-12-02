/**
 * Stage 3B: Frontend Interactive Tool / Slot Renderer Registry (`SlotToolRegistry`)
 *
 * Decouples answering & handwriting tools (scalar inputs, OwnClass `ownclass.ink`
 * canvas, `ownclass.annotation` overlay, future Excalidraw/MathField/Code/Audio tools)
 * from the attempt workspace shell.
 * - Routes by `SlotSpec.artifactDriverId` or scalar input kind.
 * - Enforces kernel `ProjectedNodeView.allowedCommands` so UI never offers disabled actions.
 */
import type { ArtifactRef, ProjectedNodeView, SlotSpec } from '@learning-kernel/core';

export interface SlotToolContext {
  readonly nodeId: string;
  readonly slot: SlotSpec;
  readonly nodeView: ProjectedNodeView;
  readonly readOnly: boolean;
  readonly existingArtifactRef?: ArtifactRef;
  readonly existingScalarValue?: unknown;
}

export interface SlotToolDescriptor<TOutput = unknown> {
  readonly toolId: string;
  readonly displayName: string;
  /** Matches `slot.artifactDriverId` (e.g. `ownclass.ink`, `ownclass.annotation`) or `'scalar'` */
  readonly handlesDriverId: string;
  readonly supportsReadOnly: boolean;
  renderTool(ctx: SlotToolContext): TOutput;
}

export class SlotToolRegistry<TOutput = unknown> {
  private readonly byDriver = new Map<string, SlotToolDescriptor<TOutput>>();
  private fallbackTool: SlotToolDescriptor<TOutput> | undefined;

  register(descriptor: SlotToolDescriptor<TOutput>): void {
    this.byDriver.set(descriptor.handlesDriverId, descriptor);
  }

  setFallback(descriptor: SlotToolDescriptor<TOutput>): void {
    this.fallbackTool = descriptor;
  }

  resolveForSlot(slot: SlotSpec): SlotToolDescriptor<TOutput> | undefined {
    if (slot.artifactDriverId) {
      const driverTool = this.byDriver.get(slot.artifactDriverId);
      if (driverTool) return driverTool;
    }
    if (slot.acceptKinds.includes('scalar')) {
      return this.byDriver.get('scalar');
    }
    return undefined;
  }

  renderSlot(ctx: SlotToolContext): TOutput {
    const desc = this.resolveForSlot(ctx.slot) ?? this.fallbackTool;
    if (!desc) {
      throw new Error(
        `No SlotTool registered for slot "${ctx.slot.slotId}" (artifactDriverId=${ctx.slot.artifactDriverId ?? 'scalar'}).`
      );
    }
    const canWrite =
      ctx.nodeView.allowedCommands.includes('submit_delivery') ||
      ctx.nodeView.allowedCommands.includes('amend_delivery');
    const effectiveReadOnly = ctx.readOnly || !canWrite;
    if (effectiveReadOnly && !desc.supportsReadOnly) {
      throw new Error(`SlotTool "${desc.toolId}" does not support read-only rendering.`);
    }
    return desc.renderTool({ ...ctx, readOnly: effectiveReadOnly });
  }

  listRegisteredDrivers(): readonly string[] {
    return Array.from(this.byDriver.keys());
  }
}
