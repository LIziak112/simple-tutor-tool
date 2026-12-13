import type { PublicItemDto, SlotInputRenderContext } from '@ownclass/web-sdk';
import { questionPublicSchema, studentAnswerFromScalar } from '@tutor/contract';
import { useState } from 'react';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { questionInkAnchor } from './question-ink-anchors.js';

const orderingSchema = questionPublicSchema.pick({ orderingItems: true, sortableCount: true });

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

const buttonClass =
  'min-h-11 rounded-lg border border-[var(--border-control)] px-3 text-sm focus-visible:outline-2 disabled:opacity-50';

export function OrderingSlotInput({ item, value, onChange, disabled }: SlotInputRenderContext) {
  const [localOverride, setLocalOverride] = useState<{
    readonly seq: string;
    readonly slots: ReadonlyMap<number, string>;
  } | null>(null);
  const [targetSlotPos, setTargetSlotPos] = useState<number | null>(null);

  const data = readOrderingInput(item);
  const candidates = data?.orderingItems;
  if (!candidates) return <p role="status">当前题目的排序候选项不可用。</p>;

  const movable = candidates.filter((candidate) => candidate.fixedPosition === null);
  const knownCount = data.sortableCount;
  const limit = Math.min(knownCount ?? movable.length, movable.length);
  const fixed = new Map(
    candidates.flatMap((candidate) =>
      candidate.fixedPosition === null ? [] : [[candidate.fixedPosition, candidate] as const],
    ),
  );
  const positions = Array.from({ length: limit + fixed.size }, (_, index) => index + 1);
  if ([...fixed.keys()].some((position) => position > positions.length)) {
    return <p role="status">当前题目的固定位置不可用。</p>;
  }

  const byId = new Map(movable.map((candidate) => [candidate.id, candidate]));
  const movableIdSet = new Set(byId.keys());
  const movablePositions = positions.filter((position) => !fixed.has(position));

  const parsedAssignment = parseOrderingSlotAssignment(
    value,
    movablePositions,
    fixed,
    movableIdSet,
    limit,
  );
  const selectedByPosition: ReadonlyMap<number, string> =
    localOverride && localOverride.seq === value ? localOverride.slots : parsedAssignment;

  const selectedIds = new Set(selectedByPosition.values());
  const emptyMovablePositions = movablePositions.filter((pos) => !selectedByPosition.has(pos));
  const activeTargetPos =
    targetSlotPos !== null && emptyMovablePositions.includes(targetSlotPos)
      ? targetSlotPos
      : (emptyMovablePositions[0] ?? null);

  const anchor = (id: string) => (item ? questionInkAnchor(item, 'option', id) : undefined);

  function commitAssignment(nextMap: ReadonlyMap<number, string>) {
    if (nextMap.size === 0) {
      setLocalOverride(null);
      onChange('');
      return;
    }
    const sequence: string[] = [];
    for (const position of positions) {
      const fixedItem = fixed.get(position);
      if (fixedItem) {
        sequence.push(fixedItem.id);
        continue;
      }
      const movId = nextMap.get(position);
      if (movId !== undefined) {
        sequence.push(movId);
      }
    }
    const serialized = JSON.stringify({ kind: 'ordering', sequence });
    setLocalOverride({ seq: serialized, slots: new Map(nextMap) });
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
    commitAssignment(next);
  }

  function addCandidate(candidateId: string) {
    if (selectedIds.has(candidateId) || selectedIds.size >= limit || activeTargetPos === null) return;
    const next = new Map(selectedByPosition);
    next.set(activeTargetPos, candidateId);
    setTargetSlotPos(null);
    commitAssignment(next);
  }

  function removeAtPosition(position: number) {
    const next = new Map(selectedByPosition);
    next.delete(position);
    setTargetSlotPos(position);
    commitAssignment(next);
  }

  function clearMovableSelection() {
    setTargetSlotPos(null);
    commitAssignment(new Map());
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
                  data-question-ink-anchor={item ? questionInkAnchor(item, 'slot', String(position)) : undefined}
                  className="text-sm text-muted-foreground"
                >
                  {!disabled && emptyMovablePositions.length > 1 ? (
                    <button
                      type="button"
                      aria-pressed={isTarget}
                      aria-label={`选择第 ${position} 位作为填入位置`}
                      onClick={() => setTargetSlotPos(position)}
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
      ) : null}
    </div>
  );
}
