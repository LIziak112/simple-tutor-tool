/**
 * Stage 3A + PR-9 Hardening: Frontend Content Block Renderer Registry (`BlockRendererRegistry`)
 *
 * Decouples document-structure rendering from the workspace shell:
 * - Maps `ContentItem.kind` (e.g. `ownclass.material`, `ownclass.lecture`,
 *   `ownclass.group`, `ownclass.question.choice`, `ownclass.flashcard`, etc.)
 *   to a pluggable renderer function/component.
 * - Supports prefix fallbacks (e.g. `ownclass.question.*`) and safe unknown-block fallback.
 * - Host-injected `ctx.renderBlock(childItem)` enables arbitrary nested block composition
 *   with zero plugin-to-plugin cross-imports and built-in ancestor `itemId` cycle detection
 *   plus `maxDepth` nesting protection.
 */
import type { PublicContentItem } from '@learning-kernel/core';

export const DEFAULT_MAX_BLOCK_RENDER_DEPTH = 8;

export type BlockRenderItem = Pick<PublicContentItem, 'itemId' | 'kind' | 'publicPayload'>;

export interface BlockRenderContext<TOutput = unknown> {
  readonly item: BlockRenderItem;
  readonly mode: 'interactive' | 'readonly' | 'print';
  readonly slotValues?: Readonly<Record<string, unknown>> | undefined;
  /** Current nesting depth (0 for top-level blocks). Managed automatically by the registry. */
  readonly depth?: number | undefined;
  /** Maximum allowed nesting depth before throwing a depth-guard error (default: 8). */
  readonly maxDepth?: number | undefined;
  /** Ancestor block `itemId` chain for cycle detection across nested `renderBlock` calls. */
  readonly ancestorItemIds?: ReadonlySet<string> | undefined;
  /**
   * Host-injected recursive renderer for nested child blocks.
   * Plugins MUST call `ctx.renderBlock?.(childItem)` instead of importing sibling block plugins.
   */
  readonly renderBlock?: ((childItem: BlockRenderItem) => TOutput) | undefined;
}

export interface BlockRendererDescriptor<TOutput = unknown> {
  readonly kind: string;
  readonly displayName: string;
  readonly supportsAnnotations?: boolean;
  render(ctx: BlockRenderContext<TOutput>): TOutput;
}

export class BlockRendererRegistry<TOutput = unknown> {
  private readonly exact = new Map<string, BlockRendererDescriptor<TOutput>>();
  private readonly prefixes: { readonly prefix: string; readonly descriptor: BlockRendererDescriptor<TOutput> }[] = [];
  private fallbackRenderer: ((ctx: BlockRenderContext<TOutput>) => TOutput) | undefined;
  private errorFallbackRenderer:
    | ((error: unknown, ctx: BlockRenderContext<TOutput>) => TOutput)
    | undefined;

  register(descriptor: BlockRendererDescriptor<TOutput>): void {
    if (descriptor.kind.endsWith('*')) {
      const prefix = descriptor.kind.slice(0, -1);
      if (prefix.length === 0) {
        throw new Error('Wildcard "*" is not allowed in register(); use setFallback() instead.');
      }
      const existingIdx = this.prefixes.findIndex((p) => p.prefix === prefix);
      if (existingIdx >= 0) this.prefixes.splice(existingIdx, 1, { prefix, descriptor });
      else this.prefixes.push({ prefix, descriptor });
      this.prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
    } else {
      this.exact.set(descriptor.kind, descriptor);
    }
  }

  setFallback(fn: (ctx: BlockRenderContext<TOutput>) => TOutput): void {
    this.fallbackRenderer = fn;
  }

  setErrorFallback(fn: ((error: unknown, ctx: BlockRenderContext<TOutput>) => TOutput) | undefined): void {
    this.errorFallbackRenderer = fn;
  }

  resolve(kind: string): BlockRendererDescriptor<TOutput> | undefined {
    const direct = this.exact.get(kind);
    if (direct) return direct;
    for (const entry of this.prefixes) {
      if (kind.startsWith(entry.prefix)) return entry.descriptor;
    }
    return undefined;
  }

  render(ctx: BlockRenderContext<TOutput>): TOutput {
    try {
      return this.renderUnsafe(ctx);
    } catch (err) {
      if (this.errorFallbackRenderer) {
        return this.errorFallbackRenderer(err, ctx);
      }
      throw err;
    }
  }

  renderUnsafe(ctx: BlockRenderContext<TOutput>): TOutput {
    const depth = ctx.depth ?? 0;
    const maxDepth = ctx.maxDepth ?? DEFAULT_MAX_BLOCK_RENDER_DEPTH;
    const itemIdKey = typeof ctx.item.itemId === 'string' ? ctx.item.itemId.trim() : '';
    const ancestors = ctx.ancestorItemIds ?? new Set<string>();

    if (itemIdKey.length > 0 && ancestors.has(itemIdKey)) {
      throw new Error(
        `BlockRendererRegistry cycle detected (max nesting depth (${maxDepth}) exceeded) while rendering "${ctx.item.kind}" (${itemIdKey}).`,
      );
    }
    if (depth > maxDepth) {
      throw new Error(
        `BlockRendererRegistry max nesting depth (${maxDepth}) exceeded while rendering "${ctx.item.kind}" (${ctx.item.itemId}).`,
      );
    }

    const nextAncestors =
      itemIdKey.length > 0 ? new Set<string>([...ancestors, itemIdKey]) : ancestors;

    const enrichedCtx: BlockRenderContext<TOutput> = {
      ...ctx,
      depth,
      maxDepth,
      ancestorItemIds: ancestors,
      renderBlock: (childItem: BlockRenderItem) =>
        this.render({
          item: childItem,
          mode: ctx.mode,
          ...(ctx.slotValues !== undefined ? { slotValues: ctx.slotValues } : {}),
          depth: depth + 1,
          maxDepth,
          ancestorItemIds: nextAncestors,
        }),
    };

    const desc = this.resolve(ctx.item.kind);
    if (desc) return desc.render(enrichedCtx);
    if (this.fallbackRenderer) return this.fallbackRenderer(enrichedCtx);
    throw new Error(`No BlockRenderer registered for ContentItem kind "${ctx.item.kind}".`);
  }

  listRegisteredKinds(): readonly string[] {
    return [...this.exact.keys(), ...this.prefixes.map((p) => `${p.prefix}*`)];
  }
}
