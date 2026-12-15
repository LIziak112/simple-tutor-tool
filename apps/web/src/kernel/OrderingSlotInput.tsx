import type { PublicItemDto, SlotInputRenderContext } from '@ownclass/web-sdk';
import { questionPublicSchema, studentAnswerFromScalar } from '@tutor/contract';
import { useState } from 'react';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { useExtendedPracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  normalizeStorageScopePart,
} from '@/lib/scoped-web-storage';
import { questionInkAnchor } from './question-ink-anchors.js';

const orderingSchema = questionPublicSchema.pick({ orderingItems: true, sortableCount: true });
export const ORDERING_LAYOUT_STORAGE_PREFIX = 'ownclass:ordering-slot-layout:v1:';

export type OrderingInputData = NonNullable<ReturnType<typeof readOrderingInput>>;
export type OrderingCandidateItem = NonNullable<OrderingInputData['orderingItems']>[number];

export interface PersistedOrderingLayout {
  readonly seq: string;
  readonly entries: readonly (readonly [number, string])[];
  readonly targetSlotPos: number | null;
}

export interface OrderingLayoutStorageScope {
  readonly localScope?: string | null | undefined;
  readonly accountId?: string | null | undefined;
  readonly runId?: string | null | undefined;
}

export interface OrderingSlotInputProps extends SlotInputRenderContext {
  readonly runId?: string | undefined;
  readonly localScope?: string | undefined;
  readonly accountId?: string | null | undefined;
}

function parsePersistedLayoutCandidate(raw: unknown): PersistedOrderingLayout | null {
  if (typeof raw !== 'object' || raw === null || !('seq' in raw) || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec['seq'] !== 'string' || !Array.isArray(rec['entries'])) return null;
  const entries: Array<readonly [number, string]> = [];
  for (const pair of rec['entries']) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== 'number' ||
      !Number.isInteger(pair[0]) ||
      typeof pair[1] !== 'string' ||
      pair[1].length === 0
    ) {
      return null;
    }
    entries.push([pair[0], pair[1]] as const);
  }
  const target = rec['targetSlotPos'];
  const targetSlotPos =
    typeof target === 'number' && Number.isInteger(target) ? target : null;
  return { seq: rec['seq'], entries, targetSlotPos };
}

const orderingLayoutKV = createScopedWebStorageKV<PersistedOrderingLayout>({
  area: 'session',
  validate: parsePersistedLayoutCandidate,
});

export function buildOrderingLayoutKey(
  nodeId: string,
  slotId: string,
  itemId: string | undefined,
  scope?: OrderingLayoutStorageScope,
): string {
  let accountToken = normalizeStorageScopePart(scope?.accountId);
  let runToken = normalizeStorageScopePart(scope?.runId);
  const rawLocalScope = normalizeStorageScopePart(scope?.localScope);
  if (rawLocalScope && rawLocalScope.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rawLocalScope);
      if (Array.isArray(parsed)) {
        const ns = typeof parsed[0] === 'string' ? parsed[0].trim() : '';
        const principal = typeof parsed[1] === 'string' ? parsed[1].trim() : '';
        const scopedRun = typeof parsed[3] === 'string' ? parsed[3].trim() : '';
        if (!accountToken && ns && principal) {
          accountToken = `${ns}:${principal}`;
        } else if (!accountToken && principal) {
          accountToken = principal;
        }
        if (!runToken && scopedRun) {
          runToken = scopedRun;
        }
      }
    } catch {
      // Fall back to rawLocalScope as opaque scope token
    }
  }
  const effectiveAccountScope = accountToken ?? rawLocalScope ?? 'anonymous';
  const effectiveRunScope = runToken ?? 'standalone';
  return formatScopedStorageKey(ORDERING_LAYOUT_STORAGE_PREFIX, [
    effectiveAccountScope,
    effectiveRunScope,
    nodeId,
    slotId,
    itemId ?? '',
  ]);
}

function writePersistedOrderingLayout(
  key: string,
  layout: PersistedOrderingLayout | null,
): void {
  if (layout === null) {
    orderingLayoutKV.remove(key);
    return;
  }
  orderingLayoutKV.set(key, layout);
}

function serializeOrderingAssignment(
  positions: readonly number[],
  fixed: ReadonlyMap<number, { readonly id: string }>,
  movableByPos: ReadonlyMap<number, string>,
): string {
  if (movableByPos.size === 0) return '';
  const sequence: string[] = [];
  for (const position of positions) {
    const fixedItem = fixed.get(position);
    if (fixedItem) {
      sequence.push(fixedItem.id);
      continue;
    }
    const movId = movableByPos.get(position);
    if (movId !== undefined) {
      sequence.push(movId);
    }
  }
  return JSON.stringify({ kind: 'ordering', sequence });
}

function readValidatedPersistedOrderingLayout(
  key: string,
  rawValue: string,
  positions: readonly number[],
  movablePositions: readonly number[],
  fixed: ReadonlyMap<number, { readonly id: string }>,
  movableIds: ReadonlySet<string>,
  limit: number,
): { readonly slots: Map<number, string>; readonly targetSlotPos: number | null } | null {
  if (!rawValue) return null;
  const saved = orderingLayoutKV.get(key);
  if (!saved || saved.seq !== rawValue) return null;
  const movablePosSet = new Set(movablePositions);
  const restored = new Map<number, string>();
  const seenIds = new Set<string>();
  for (const [pos, id] of saved.entries) {
    if (
      !movablePosSet.has(pos) ||
      restored.has(pos) ||
      !movableIds.has(id) ||
      seenIds.has(id) ||
      restored.size >= limit
    ) {
      return null;
    }
    restored.set(pos, id);
    seenIds.add(id);
  }
  if (serializeOrderingAssignment(positions, fixed, restored) !== rawValue) {
    return null;
  }
  return { slots: restored, targetSlotPos: saved.targetSlotPos };
}

export function readOrderingInput(item: PublicItemDto | undefined) {
  if (item?.kind !== 'ownclass.question.ordering') return undefined;
  const parsed = orderingSchema.safeParse(item.publicPayload);
  return parsed.success && parsed.data.orderingItems?.length ? parsed.data : undefined;
}

export function fixedOrderingScalar(item: PublicItemDto | undefined): string | undefined {
  const data = readOrderingInput(item);
  if (data?.sortableCount !== 0 || !data.orderingItems) return undefined;
  const fixed = data.orderingItems.flatMap((candidate) =>
    candidate.fixedPosition === null ? [] : [{ id: candidate.id, position: candidate.fixedPosition }],
  );
  fixed.sort((a, b) => a.position - b.position);
  if (!fixed.length || fixed.some((candidate, index) => candidate.position !== index + 1)) return undefined;
  return JSON.stringify({ kind: 'ordering', sequence: fixed.map((candidate) => candidate.id) });
}

/**
 * Reconstructs movable slot assignments relative to fixed anchor positions
 * so items placed after a fixed anchor remain after that fixed anchor.
 */
export function parseOrderingSlotAssignment(
  rawValue: string,
  movablePositions: readonly number[],
  fixedByPosition: ReadonlyMap<number, { readonly id: string }>,
  movableIds: ReadonlySet<string>,
  limit: number,
): Map<number, string> {
  const assignment = new Map<number, string>();
  if (limit <= 0 || movablePositions.length === 0) return assignment;
  const draft = studentAnswerFromScalar('ordering', rawValue);
  if (!draft) return assignment;

  const fixedIdToPos = new Map<string, number>();
  for (const [pos, item] of fixedByPosition) {
    fixedIdToPos.set(item.id, pos);
  }

  const seq = draft.sequence;
  const usedPositions = new Set<number>();
  const seenMovable = new Set<string>();
  const overflow: string[] = [];
  let minPos = 1;

  for (let i = 0; i < seq.length; i += 1) {
    const token = seq[i];
    if (!token) continue;
    const fixedPos = fixedIdToPos.get(token);
    if (fixedPos !== undefined) {
      if (fixedPos >= minPos) minPos = fixedPos + 1;
      continue;
    }
    if (!movableIds.has(token) || seenMovable.has(token) || seenMovable.size >= limit) {
      continue;
    }
    seenMovable.add(token);

    let nextFixedPos: number | undefined;
    for (let j = i + 1; j < seq.length; j += 1) {
      const ahead = seq[j];
      const fAhead = ahead ? fixedIdToPos.get(ahead) : undefined;
      if (fAhead !== undefined && fAhead >= minPos) {
        nextFixedPos = fAhead;
        break;
      }
    }

    const slotPos = movablePositions.find(
      (pos) =>
        !usedPositions.has(pos) &&
        pos >= minPos &&
        (nextFixedPos === undefined || pos < nextFixedPos),
    );
    if (slotPos !== undefined) {
      assignment.set(slotPos, token);
      usedPositions.add(slotPos);
    } else {
      overflow.push(token);
    }
  }

  for (const token of overflow) {
    const fallbackPos = movablePositions.find((pos) => !usedPositions.has(pos));
    if (fallbackPos === undefined) break;
    assignment.set(fallbackPos, token);
    usedPositions.add(fallbackPos);
  }

  return assignment;
}

export interface OrderingSlotModel {
  readonly candidates: readonly OrderingCandidateItem[];
  readonly movable: readonly OrderingCandidateItem[];
  readonly knownCount: number | undefined;
  readonly limit: number;
  readonly fixed: ReadonlyMap<number, OrderingCandidateItem>;
  readonly positions: readonly number[];
  readonly invalidFixedPosition: boolean;
  readonly byId: ReadonlyMap<string, OrderingCandidateItem>;
  readonly movableIdSet: ReadonlySet<string>;
  readonly movablePositions: readonly number[];
  readonly parsedAssignment: Map<number, string>;
}

/** Shared single-source layout & assignment model for student `OrderingSlotInput` and teacher `TeacherOrderingComparisonFace`. */
export function buildOrderingSlotModel(
  data: OrderingInputData,
  rawValue: string,
): OrderingSlotModel | null {
  const candidates = data.orderingItems;
  if (!candidates || candidates.length === 0) return null;
  const movable = candidates.filter((candidate) => candidate.fixedPosition === null);
  const knownCount = data.sortableCount;
  const limit = Math.min(knownCount ?? movable.length, movable.length);
  const fixed = new Map(
    candidates.flatMap((candidate) =>
      candidate.fixedPosition === null ? [] : [[candidate.fixedPosition, candidate] as const],
    ),
  );
  const positions = Array.from({ length: limit + fixed.size }, (_, index) => index + 1);
  const invalidFixedPosition = [...fixed.keys()].some((position) => position > positions.length);
  const byId = new Map(movable.map((candidate) => [candidate.id, candidate]));
  const movableIdSet = new Set(byId.keys());
  const movablePositions = positions.filter((position) => !fixed.has(position));
  const parsedAssignment = invalidFixedPosition
    ? new Map<number, string>()
    : parseOrderingSlotAssignment(rawValue, movablePositions, fixed, movableIdSet, limit);
  return {
    candidates,
    movable,
    knownCount,
    limit,
    fixed,
    positions,
    invalidFixedPosition,
    byId,
    movableIdSet,
    movablePositions,
    parsedAssignment,
  };
}

const buttonClass =
  'min-h-11 rounded-lg border border-[var(--border-control)] px-3 text-sm focus-visible:outline-2 disabled:opacity-50';

export function OrderingSlotInput({
  nodeId,
  slot,
  item,
  value,
  onChange,
  disabled,
  runId,
  localScope,
  accountId,
}: OrderingSlotInputProps) {
  const runtime = useOptionalPortalRuntime();
  const practicePref = useExtendedPracticePreference();
  const runtimeAccount = runtime?.subject ? `${runtime.subject.type}:${runtime.subject.id}` : null;
  const layoutKey = buildOrderingLayoutKey(nodeId, slot.slotId, item?.itemId, {
    localScope,
    accountId: accountId ?? runtimeAccount ?? practicePref.accountId,
    runId,
  });

  const [localOverride, setLocalOverride] = useState<{
    readonly layoutKey: string;
    readonly seq: string;
    readonly slots: ReadonlyMap<number, string>;
  } | null>(null);
  const [targetState, setTargetState] = useState<{
    readonly layoutKey: string;
    readonly pos: number | null;
  } | null>(null);

  const data = readOrderingInput(item);
  const model = data ? buildOrderingSlotModel(data, value) : null;
  if (!model) return <p role="status">当前题目的排序候选项不可用。</p>;
  if (model.invalidFixedPosition) return <p role="status">当前题目的固定位置不可用。</p>;

  const {
    movable,
    knownCount,
    limit,
    fixed,
    positions,
    byId,
    movableIdSet,
    movablePositions,
    parsedAssignment,
  } = model;

  const persistedLayout = readValidatedPersistedOrderingLayout(
    layoutKey,
    value,
    positions,
    movablePositions,
    fixed,
    movableIdSet,
    limit,
  );
  const scopedOverride = localOverride?.layoutKey === layoutKey ? localOverride : null;
  const targetSlotPos = targetState?.layoutKey === layoutKey ? targetState.pos : null;
  const selectedByPosition: ReadonlyMap<number, string> =
    scopedOverride && scopedOverride.seq === value
      ? scopedOverride.slots
      : (persistedLayout?.slots ?? parsedAssignment);

  const selectedIds = new Set(selectedByPosition.values());
  const emptyMovablePositions = movablePositions.filter((pos) => !selectedByPosition.has(pos));
  const preferredTargetPos = targetSlotPos ?? persistedLayout?.targetSlotPos ?? null;
  const activeTargetPos =
    preferredTargetPos !== null && emptyMovablePositions.includes(preferredTargetPos)
      ? preferredTargetPos
      : (emptyMovablePositions[0] ?? null);

  const anchor = (id: string) => (item ? questionInkAnchor(item, 'option', id) : undefined);
  const slotAnchor = (position: number) =>
    item ? questionInkAnchor(item, 'slot', String(position)) : undefined;
  const unplacedMovable = movable.filter((c) => !selectedIds.has(c.id));

  function setScopedTargetPos(pos: number | null) {
    setTargetState(pos === null ? null : { layoutKey, pos });
  }

  function commitAssignment(
    nextMap: ReadonlyMap<number, string>,
    nextTargetSlotPos: number | null,
  ) {
    if (nextMap.size === 0) {
      writePersistedOrderingLayout(layoutKey, null);
      setLocalOverride(null);
      onChange('');
      return;
    }
    const serialized = serializeOrderingAssignment(positions, fixed, nextMap);
    writePersistedOrderingLayout(layoutKey, {
      seq: serialized,
      entries: [...nextMap.entries()],
      targetSlotPos: nextTargetSlotPos,
    });
    setLocalOverride({ layoutKey, seq: serialized, slots: new Map(nextMap) });
    onChange(serialized);
  }

  function moveAtPosition(position: number, offset: -1 | 1) {
    const slotIdx = movablePositions.indexOf(position);
    if (slotIdx < 0) return;
    const neighborPos = movablePositions[slotIdx + offset];
    if (neighborPos === undefined) return;
    const currentId = selectedByPosition.get(position);
    if (currentId === undefined) return;
    const neighborId = selectedByPosition.get(neighborPos);
    const next = new Map(selectedByPosition);
    next.set(neighborPos, currentId);
    if (neighborId !== undefined) {
      next.set(position, neighborId);
    } else {
      next.delete(position);
    }
    commitAssignment(next, targetSlotPos);
  }

  function addCandidate(candidateId: string) {
    if (selectedIds.has(candidateId) || selectedIds.size >= limit || activeTargetPos === null) return;
    const next = new Map(selectedByPosition);
    next.set(activeTargetPos, candidateId);
    setScopedTargetPos(null);
    commitAssignment(next, null);
  }

  function removeAtPosition(position: number) {
    const next = new Map(selectedByPosition);
    next.delete(position);
    setScopedTargetPos(position);
    commitAssignment(next, position);
  }

  function clearMovableSelection() {
    setScopedTargetPos(null);
    commitAssignment(new Map(), null);
  }

  return (
    <div className="space-y-4" data-slot-renderer="ownclass.input.ordering">
      <section aria-label="目标排序序列" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm text-muted-foreground">
            {limit === 0 && fixed.size > 0
              ? `已填入 ${fixed.size} 个固定项`
              : `已选 ${selectedIds.size}${knownCount !== undefined ? ' / ' + limit : ''} 项`}
          </p>
          {!disabled && selectedIds.size > 0 ? (
            <button
              type="button"
              onClick={clearMovableSelection}
              className="min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              清空已排项
            </button>
          ) : null}
        </div>
        <ol className="list-decimal space-y-2 pl-6">
          {positions.map((position) => {
            const fixedItem = fixed.get(position);
            if (fixedItem) {
              return (
                <li
                  key={fixedItem.id}
                  data-item-id={fixedItem.id}
                  data-question-ink-anchor={anchor(fixedItem.id)}
                  data-question-ink-fallback-anchor={slotAnchor(position)}
                >
                  <span className="text-sm font-semibold">固定项</span>
                  <RichMarkdown source={fixedItem.text} />
                </li>
              );
            }
            const id = selectedByPosition.get(position);
            const candidate = id === undefined ? undefined : byId.get(id);
            if (!candidate) {
              const isTarget = !disabled && activeTargetPos === position && emptyMovablePositions.length > 1;
              return (
                <li
                  key={position}
                  data-question-ink-anchor={slotAnchor(position)}
                  className="text-sm text-muted-foreground"
                >
                  {!disabled && emptyMovablePositions.length > 1 ? (
                    <button
                      type="button"
                      aria-pressed={isTarget}
                      aria-label={`选择第 ${position} 位作为填入位置`}
                      onClick={() => setScopedTargetPos(position)}
                      className={`min-h-11 rounded-lg border border-dashed px-3 text-left text-xs transition-colors ${
                        isTarget
                          ? 'border-primary bg-primary/5 font-medium text-primary'
                          : 'border-[var(--border-control)] text-muted-foreground hover:border-primary/40 hover:text-foreground'
                      }`}
                    >
                      {isTarget ? `待选择（当前填入第 ${position} 位）` : `待选择（点击填入第 ${position} 位）`}
                    </button>
                  ) : (
                    '待选择'
                  )}
                </li>
              );
            }
            const slotIdx = movablePositions.indexOf(position);
            return (
              <li
                key={candidate.id}
                data-item-id={candidate.id}
                data-question-ink-anchor={anchor(candidate.id)}
                data-question-ink-fallback-anchor={slotAnchor(position)}
              >
                <RichMarkdown source={candidate.text} />
                {!disabled ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={buttonClass}
                      disabled={slotIdx <= 0}
                      aria-label={`上移第 ${position} 项`}
                      onClick={() => moveAtPosition(position, -1)}
                    >
                      上移
                    </button>
                    <button
                      type="button"
                      className={buttonClass}
                      disabled={slotIdx >= movablePositions.length - 1}
                      aria-label={`下移第 ${position} 项`}
                      onClick={() => moveAtPosition(position, 1)}
                    >
                      下移
                    </button>
                    <button
                      type="button"
                      className={buttonClass}
                      aria-label={`移除第 ${position} 项`}
                      onClick={() => removeAtPosition(position)}
                    >
                      移除
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      </section>
      {!disabled ? (
        <section aria-label="候选段落">
          <ul className="space-y-2">
            {movable.map((candidate, index) => (
              <li
                key={candidate.id}
                data-question-ink-anchor={selectedIds.has(candidate.id) ? undefined : anchor(candidate.id)}
                className="flex items-start gap-2"
              >
                <button
                  type="button"
                  className={buttonClass}
                  data-candidate-id={candidate.id}
                  aria-label={`选择候选项 ${index + 1}`}
                  disabled={selectedIds.has(candidate.id) || selectedIds.size >= limit}
                  onClick={() => addCandidate(candidate.id)}
                >
                  {selectedIds.has(candidate.id) ? '已选' : '加入'}
                </button>
                <RichMarkdown source={candidate.text} />
              </li>
            ))}
          </ul>
        </section>
      ) : unplacedMovable.length > 0 ? (
        <section aria-label="未选候选段落" className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">未选候选项</p>
          <ul className="space-y-1.5">
            {unplacedMovable.map((candidate) => (
              <li
                key={candidate.id}
                data-question-ink-anchor={anchor(candidate.id)}
                className="rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2 text-sm text-muted-foreground"
              >
                <RichMarkdown source={candidate.text} className="[&_p]:my-0" />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
