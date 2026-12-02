/**
 * Pluggable Slot Input Registry (`SlotInputRegistry<TElement>`)
 *
 * Hardened (Subagent #7 Remediation):
 * - Case-insensitive uppercase normalization in `toggleMultiChoiceValue`.
 * - Maintains pre-sorted plugin list updated only on `register()` (zero per-render sorting).
 */
import type { NodeId, SlotId } from '@learning-kernel/core';
import type { PublicSlotSpec, RunBootstrapData } from '../client/kernel-client.js';

export type PublicItemDto = RunBootstrapData['publicItems'][number];

export interface ParsedQuestionMeta {
  readonly questionType: string;
  readonly options: readonly string[];
  readonly difficulty?: number | undefined;
  readonly knowledge: readonly string[];
  readonly hintCount: number;
  readonly wordMin?: number | undefined;
  readonly wordMax?: number | undefined;
}

export interface SlotInputRenderContext {
  readonly nodeId: NodeId;
  readonly slot: PublicSlotSpec;
  readonly item?: PublicItemDto | undefined;
  readonly meta: ParsedQuestionMeta;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (nextValue: string) => void;
}

export interface SlotInputPlugin<TElement = unknown> {
  readonly id: string;
  readonly priority: number;
  readonly matches: (ctx: SlotInputRenderContext) => boolean;
  readonly render: (ctx: SlotInputRenderContext) => TElement;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Safely extracts typed question metadata from a PublicContentItem without blind `as` casts. */
export function parseQuestionSlotMeta(item?: PublicItemDto): ParsedQuestionMeta {
  const payload = item && isPlainRecord(item.publicPayload) ? item.publicPayload : null;
  const rawType =
    typeof payload?.['type'] === 'string'
      ? payload['type']
      : item?.kind.startsWith('ownclass.question.')
        ? item.kind.slice('ownclass.question.'.length)
        : 'scalar';

  const options: string[] = [];
  if (Array.isArray(payload?.['options'])) {
    for (const opt of payload['options']) {
      if (typeof opt === 'string') options.push(opt);
    }
  }

  const knowledge: string[] = [];
  if (Array.isArray(payload?.['knowledge'])) {
    for (const k of payload['knowledge']) {
      if (typeof k === 'string' && k.trim().length > 0) knowledge.push(k);
    }
  }

  const difficulty =
    typeof payload?.['difficulty'] === 'number' && Number.isFinite(payload['difficulty'])
      ? payload['difficulty']
      : undefined;
  const hintCount =
    typeof payload?.['hintCount'] === 'number' && Number.isInteger(payload['hintCount']) && payload['hintCount'] >= 0
      ? payload['hintCount']
      : 0;
  const wordMin =
    typeof payload?.['wordMin'] === 'number' && Number.isInteger(payload['wordMin']) && payload['wordMin'] >= 0
      ? payload['wordMin']
      : undefined;
  const wordMax =
    typeof payload?.['wordMax'] === 'number' && Number.isInteger(payload['wordMax']) && payload['wordMax'] > 0
      ? payload['wordMax']
      : undefined;

  return {
    questionType: rawType,
    options,
    ...(difficulty !== undefined ? { difficulty } : {}),
    knowledge,
    hintCount,
    ...(wordMin !== undefined ? { wordMin } : {}),
    ...(wordMax !== undefined ? { wordMax } : {}),
  };
}

/** Converts 0-based option index to canonical option letter (`A`, `B`, ...). */
export function optionIndexToLetter(index: number): string {
  if (index >= 0 && index < 26) {
    return String.fromCharCode(65 + index);
  }
  return String(index + 1);
}

/** Toggles a letter inside a canonical uppercase comma-separated multi-choice selection (e.g. "A,C"). */
export function toggleMultiChoiceValue(current: string, letter: string): string {
  const normalizedLetter = letter.trim().toUpperCase();
  if (!normalizedLetter) return current;
  const selected = new Set(
    current
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length > 0)
  );
  if (selected.has(normalizedLetter)) {
    selected.delete(normalizedLetter);
  } else {
    selected.add(normalizedLetter);
  }
  return Array.from(selected).sort().join(',');
}

export class SlotInputRegistry<TElement = unknown> {
  private readonly plugins = new Map<string, SlotInputPlugin<TElement>>();
  private sortedPlugins: readonly SlotInputPlugin<TElement>[] = [];

  register(plugin: SlotInputPlugin<TElement>): void {
    this.plugins.set(plugin.id, plugin);
    this.sortedPlugins = Array.from(this.plugins.values()).sort((a, b) => b.priority - a.priority);
  }

  resolve(ctx: SlotInputRenderContext): SlotInputPlugin<TElement> | null {
    for (const plugin of this.sortedPlugins) {
      if (plugin.matches(ctx)) return plugin;
    }
    return null;
  }

  render(ctx: SlotInputRenderContext): TElement | null {
    const matched = this.resolve(ctx);
    return matched ? matched.render(ctx) : null;
  }

  listPluginIds(): readonly string[] {
    return Array.from(this.plugins.keys());
  }
}

export type SlotDraftKey = `${NodeId}:${SlotId}`;
