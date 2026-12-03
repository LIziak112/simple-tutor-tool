import { questionPublicSchema, studentAnswerFromScalar } from '@tutor/contract';
import type { PublicItemDto, SlotInputRenderContext } from '@ownclass/web-sdk';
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
  const fixed = data.orderingItems.flatMap(candidate => candidate.fixedPosition === null
    ? [] : [{ id: candidate.id, position: candidate.fixedPosition }]);
  fixed.sort((a, b) => a.position - b.position);
  if (!fixed.length || fixed.some((candidate, index) => candidate.position !== index + 1)) return undefined;
  return JSON.stringify({ kind: 'ordering', sequence: fixed.map(candidate => candidate.id) });
}

const buttonClass = 'min-h-11 rounded-lg border border-[var(--border-control)] px-3 text-sm focus-visible:outline-2 disabled:opacity-50';

export function OrderingSlotInput({ item, value, onChange, disabled }: SlotInputRenderContext) {
  const data = readOrderingInput(item);
  const candidates = data?.orderingItems;
  if (!candidates) return <p role="status">当前题目的排序候选项不可用。</p>;

  const movable = candidates.filter((candidate) => candidate.fixedPosition === null);
  const knownCount = data.sortableCount;
  const limit = Math.min(knownCount ?? movable.length, movable.length);
  const fixed = new Map(candidates.flatMap((candidate) =>
    candidate.fixedPosition === null ? [] : [[candidate.fixedPosition, candidate] as const]
  ));
  const positions = Array.from({ length: limit + fixed.size }, (_, index) => index + 1);
  if ([...fixed.keys()].some((position) => position > positions.length)) {
    return <p role="status">当前题目的固定位置不可用。</p>;
  }

  const byId = new Map(movable.map((candidate) => [candidate.id, candidate]));
  const draft = studentAnswerFromScalar('ordering', value);
  const selected = draft
    ? [...new Set(draft.sequence.filter((id) => byId.has(id)))].slice(0, limit)
    : [];
  const movablePositions = positions.filter((position) => !fixed.has(position));
  const selectedByPosition = new Map(movablePositions.map((position, index) => [position, selected[index]]));
  const anchor = (id: string) => item ? questionInkAnchor(item, 'option', id) : undefined;

  function save(next: readonly string[]) {
    if (!next.length) {
      onChange('');
      return;
    }
    const sequence: string[] = [];
    let movableIndex = 0;
    for (const position of positions) {
      const id = fixed.get(position)?.id ?? next[movableIndex++];
      if (id === undefined) break;
      sequence.push(id);
    }
    onChange(JSON.stringify({ kind: 'ordering', sequence }));
  }

  function move(index: number, offset: number) {
    const next = [...selected];
    const id = next[index];
    const replacement = next[index + offset];
    if (id === undefined || replacement === undefined) return;
    next[index + offset] = id;
    next[index] = replacement;
    save(next);
  }

  return (
    <div className="space-y-4" data-slot-renderer="ownclass.input.ordering">
      <section aria-label="目标排序序列" className="space-y-2">
        <p role="status" className="text-sm text-muted-foreground">
          {limit === 0 && fixed.size > 0 ? `已填入 ${fixed.size} 个固定项`
            : `已选 ${selected.length}${knownCount !== undefined ? ' / ' + limit : ''} 项`}
        </p>
        <ol className="list-decimal space-y-2 pl-6">
          {positions.map((position) => {
            const fixedItem = fixed.get(position);
            if (fixedItem) {
              return <li key={fixedItem.id} data-item-id={fixedItem.id} data-question-ink-anchor={anchor(fixedItem.id)}>
                <span className="text-sm font-semibold">固定项</span>
                <RichMarkdown source={fixedItem.text} />
              </li>;
            }
            const id = selectedByPosition.get(position);
            const candidate = id === undefined ? undefined : byId.get(id);
            if (!candidate) return <li key={position} data-question-ink-anchor={item ? questionInkAnchor(item, 'slot', String(position)) : undefined} className="text-sm text-muted-foreground">待选择</li>;
            const index = selected.indexOf(candidate.id);
            return <li key={candidate.id} data-item-id={candidate.id} data-question-ink-anchor={anchor(candidate.id)}>
              <RichMarkdown source={candidate.text} />
              {!disabled ? <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass} disabled={index === 0}
                  aria-label={`上移第 ${position} 项`} onClick={() => move(index, -1)}>上移</button>
                <button type="button" className={buttonClass} disabled={index === selected.length - 1}
                  aria-label={`下移第 ${position} 项`} onClick={() => move(index, 1)}>下移</button>
                <button type="button" className={buttonClass} aria-label={`移除第 ${position} 项`}
                  onClick={() => save(selected.filter((selectedId) => selectedId !== candidate.id))}>移除</button>
              </div> : null}
            </li>;
          })}
        </ol>
      </section>
      {!disabled ? <section aria-label="候选段落">
        <ul className="space-y-2">
          {movable.map((candidate, index) => (
            <li key={candidate.id} data-question-ink-anchor={selected.includes(candidate.id) ? undefined : anchor(candidate.id)} className="flex items-start gap-2">
              <button type="button" className={buttonClass} data-candidate-id={candidate.id}
                aria-label={`选择候选项 ${index + 1}`}
                disabled={selected.includes(candidate.id) || selected.length >= limit}
                onClick={() => save([...selected, candidate.id])}>
                {selected.includes(candidate.id) ? '已选' : '加入'}
              </button>
              <RichMarkdown source={candidate.text} />
            </li>
          ))}
        </ul>
      </section> : null}
    </div>
  );
}
