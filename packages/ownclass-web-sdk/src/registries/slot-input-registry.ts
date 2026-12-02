import type { NodeId, SlotId } from '@learning-kernel/core';
import type { PublicSlotSpec, RunBootstrapData } from '../client/kernel-client.js';

export type PublicItemDto = RunBootstrapData['publicItems'][number];

export interface ParsedMatchingSlot {
  readonly id: string;
  readonly ordinal: number;
}

export interface ParsedMatchingOption {
  readonly id: string;
  readonly text: string;
}

export interface ParsedOrderingItem {
  readonly id: string;
  readonly text: string;
  readonly fixedPosition: number | null;
}

export interface OrderingBoardRow {
  readonly position: number;
  readonly item: ParsedOrderingItem | null;
  readonly isFixed: boolean;
  readonly movableIndex: number | null;
}

export interface ParsedQuestionMeta {
  readonly questionType: string;
  readonly options: readonly string[];
  readonly matchingSlots: readonly ParsedMatchingSlot[];
  readonly matchingOptions: readonly ParsedMatchingOption[];
  readonly matchingAllowRepeat: boolean;
  readonly orderingItems: readonly ParsedOrderingItem[];
  readonly sortableCount?: number | undefined;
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

  const matchingSlots: ParsedMatchingSlot[] = [];
  if (Array.isArray(payload?.['matchingSlots'])) {
    for (const rawSlot of payload['matchingSlots']) {
      if (
        isPlainRecord(rawSlot) &&
        typeof rawSlot['id'] === 'string' &&
        rawSlot['id'].trim().length > 0 &&
        typeof rawSlot['ordinal'] === 'number' &&
        Number.isInteger(rawSlot['ordinal']) &&
        rawSlot['ordinal'] >= 1
      ) {
        matchingSlots.push({ id: rawSlot['id'].trim(), ordinal: rawSlot['ordinal'] });
      }
    }
  }

  const matchingOptions: ParsedMatchingOption[] = [];
  let matchingAllowRepeat = false;
  if (isPlainRecord(payload?.['matchingOptions'])) {
    const rawPool = payload['matchingOptions'];
    matchingAllowRepeat = rawPool['allowRepeat'] === true;
    if (Array.isArray(rawPool['options'])) {
      for (const rawOpt of rawPool['options']) {
        if (
          isPlainRecord(rawOpt) &&
          typeof rawOpt['id'] === 'string' &&
          rawOpt['id'].trim().length > 0 &&
          typeof rawOpt['text'] === 'string'
        ) {
          matchingOptions.push({ id: rawOpt['id'].trim(), text: rawOpt['text'] });
        }
      }
    }
  }

  const orderingItems: ParsedOrderingItem[] = [];
  if (Array.isArray(payload?.['orderingItems'])) {
    for (const rawItem of payload['orderingItems']) {
      if (
        isPlainRecord(rawItem) &&
        typeof rawItem['id'] === 'string' &&
        rawItem['id'].trim().length > 0 &&
        typeof rawItem['text'] === 'string'
      ) {
        const fp = rawItem['fixedPosition'];
        const fixedPosition =
          typeof fp === 'number' && Number.isInteger(fp) && fp >= 1 ? fp : null;
        orderingItems.push({
          id: rawItem['id'].trim(),
          text: rawItem['text'],
          fixedPosition,
        });
      }
    }
  }

  const sortableCount =
    typeof payload?.['sortableCount'] === 'number' &&
    Number.isInteger(payload['sortableCount']) &&
    payload['sortableCount'] >= 0
      ? payload['sortableCount']
      : undefined;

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
    matchingSlots,
    matchingOptions,
    matchingAllowRepeat,
    orderingItems,
    ...(sortableCount !== undefined ? { sortableCount } : {}),
    ...(difficulty !== undefined ? { difficulty } : {}),
    knowledge,
    hintCount,
    ...(wordMin !== undefined ? { wordMin } : {}),
    ...(wordMax !== undefined ? { wordMax } : {}),
  };
}

export function decodeMatchingAnswerScalar(raw: string): Readonly<Record<string, string>> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed) || parsed['kind'] !== 'matching' || !isPlainRecord(parsed['pairs'])) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [slotId, optionId] of Object.entries(parsed['pairs'])) {
      const cleanSlot = slotId.trim();
      const cleanOpt = typeof optionId === 'string' ? optionId.trim() : '';
      if (cleanSlot.length > 0 && cleanOpt.length > 0) {
        out[cleanSlot] = cleanOpt;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function encodeMatchingAnswerScalar(pairs: Readonly<Record<string, string>>): string {
  const sortedEntries = Object.entries(pairs)
    .map(([slotId, optionId]) => [slotId.trim(), optionId.trim()] as const)
    .filter(([slotId, optionId]) => slotId.length > 0 && optionId.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  if (sortedEntries.length === 0) return '';
  const canonicalPairs: Record<string, string> = {};
  for (const [slotId, optionId] of sortedEntries) {
    canonicalPairs[slotId] = optionId;
  }
  return JSON.stringify({ kind: 'matching', pairs: canonicalPairs });
}

export function decodeOrderingAnswerScalar(raw: string): readonly string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed) || parsed['kind'] !== 'ordering' || !Array.isArray(parsed['sequence'])) {
      return [];
    }
    return parsed['sequence']
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
  } catch {
    return [];
  }
}

export function encodeOrderingAnswerScalar(sequence: readonly string[]): string {
  const cleaned = sequence.map((s) => s.trim()).filter((s) => s.length > 0);
  if (cleaned.length === 0) return '';
  return JSON.stringify({ kind: 'ordering', sequence: cleaned });
}

export function resolveOrderingSortableCount(
  orderingItems: readonly ParsedOrderingItem[],
  sortableCount?: number | undefined
): number {
  const movableTotal = orderingItems.filter((it) => it.fixedPosition === null).length;
  if (sortableCount === undefined) return movableTotal;
  return Math.max(0, Math.min(sortableCount, movableTotal));
}

export function extractOrderingMovableIds(
  rawScalar: string,
  orderingItems: readonly ParsedOrderingItem[],
  sortableCount?: number | undefined
): readonly string[] {
  const rawSeq = decodeOrderingAnswerScalar(rawScalar);
  if (rawSeq.length === 0) return [];
  const expectedMovable = resolveOrderingSortableCount(orderingItems, sortableCount);
  const movableIdSet = new Set(
    orderingItems.filter((it) => it.fixedPosition === null).map((it) => it.id)
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of rawSeq) {
    if (!movableIdSet.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= expectedMovable) break;
  }
  return out;
}

export function buildOrderingBoardRows(
  movableIds: readonly string[],
  orderingItems: readonly ParsedOrderingItem[],
  sortableCount?: number | undefined
): readonly OrderingBoardRow[] {
  const expectedMovable = resolveOrderingSortableCount(orderingItems, sortableCount);
  const fixedItems = orderingItems.filter((it) => it.fixedPosition !== null);
  const totalRows = expectedMovable + fixedItems.length;

  const fixedByPosition = new Map<number, ParsedOrderingItem>();
  for (const fixed of fixedItems) {
    if (fixed.fixedPosition !== null && fixed.fixedPosition >= 1 && fixed.fixedPosition <= totalRows) {
      fixedByPosition.set(fixed.fixedPosition, fixed);
    }
  }

  const movableById = new Map<string, ParsedOrderingItem>();
  for (const it of orderingItems) {
    if (it.fixedPosition === null) {
      movableById.set(it.id, it);
    }
  }

  const validMovable: ParsedOrderingItem[] = [];
  const seen = new Set<string>();
  for (const id of movableIds) {
    const clean = id.trim();
    const matched = movableById.get(clean);
    if (!matched || seen.has(clean)) continue;
    seen.add(clean);
    validMovable.push(matched);
    if (validMovable.length >= expectedMovable) break;
  }

  const rows: OrderingBoardRow[] = [];
  let cursor = 0;
  for (let pos = 1; pos <= totalRows; pos += 1) {
    const fixed = fixedByPosition.get(pos);
    if (fixed !== undefined) {
      rows.push({
        position: pos,
        item: fixed,
        isFixed: true,
        movableIndex: null,
      });
    } else if (cursor < validMovable.length) {
      rows.push({
        position: pos,
        item: validMovable[cursor] ?? null,
        isFixed: false,
        movableIndex: cursor,
      });
      cursor += 1;
    } else {
      rows.push({
        position: pos,
        item: null,
        isFixed: false,
        movableIndex: null,
      });
    }
  }

  return rows;
}

export function encodeOrderingFromMovableIds(
  movableIds: readonly string[],
  orderingItems: readonly ParsedOrderingItem[],
  sortableCount?: number | undefined
): string {
  const rows = buildOrderingBoardRows(movableIds, orderingItems, sortableCount);
  const placedMovableCount = rows.filter((r) => !r.isFixed && r.item !== null).length;
  if (placedMovableCount === 0) return '';

  const sequence: string[] = [];
  let anchored = true;
  for (const row of rows) {
    if (row.item === null) {
      anchored = false;
      continue;
    }
    if (row.isFixed && !anchored) {
      continue;
    }
    sequence.push(row.item.id);
  }

  return encodeOrderingAnswerScalar(sequence);
}

export function optionIndexToLetter(index: number): string {
  if (index >= 0 && index < 26) {
    return String.fromCharCode(65 + index);
  }
  return String(index + 1);
}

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
