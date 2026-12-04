import type { PreparedOf, StudentAnswerOfKind } from "../types";

/** 排序板：行 → 项 key（null = 空行） */
export type Board = ReadonlyArray<string | null>;

/** 项 key → 项（防御：未知 key 不在板/池呈现） */
export function itemOf(
  model: PreparedOf<"ordering">,
  key: string,
): PreparedOf<"ordering">["items"][number] | undefined {
  return model.items.find((item) => item.key === key);
}

/** 板行数 = sortableCount + 固定项数 */
export function boardRowCountOf(model: PreparedOf<"ordering">): number {
  return (
    model.sortableCount +
    model.items.filter((item) => item.fixedPosition !== null).length
  );
}

/** 固定行下标集合（fixedPosition 预置行，永不可移入/移出） */
export function fixedRowIndexesOf(model: PreparedOf<"ordering">): ReadonlySet<number> {
  const total = boardRowCountOf(model);
  const indexes = new Set<number>();
  for (const item of model.items) {
    if (item.fixedPosition !== null && item.fixedPosition <= total) {
      indexes.add(item.fixedPosition - 1);
    }
  }
  return indexes;
}

/** 答案 → 板（恢复：固定项回声明行，可动项按序填剩余空行——保序不保距） */
export function boardOf(
  model: PreparedOf<"ordering">,
  answer: StudentAnswerOfKind<"ordering"> | undefined,
): (string | null)[] {
  const rows: Array<string | null> = Array.from(
    { length: boardRowCountOf(model) },
    () => null,
  );
  for (const index of fixedRowIndexesOf(model)) {
    const fixed = model.items.find((item) => item.fixedPosition === index + 1);
    if (fixed !== undefined) rows[index] = fixed.key;
  }
  const placedKeys = new Set(rows.filter((key): key is string => key !== null));
  let cursor = 0;
  for (const key of answer?.sequence ?? []) {
    if (placedKeys.has(key)) continue;
    const item = itemOf(model, key);
    if (item === undefined) continue;
    while (cursor < rows.length && rows[cursor] !== null) cursor += 1;
    if (cursor >= rows.length) break;
    rows[cursor] = key;
    placedKeys.add(key);
  }
  return rows;
}

/** 板 → 保存序列（固定项仅锚定入序；任意合法板态派生的序列过结构校验） */
export function sequenceOfBoard(model: PreparedOf<"ordering">, rows: Board): string[] {
  const sequence: string[] = [];
  let anchored = true;
  rows.forEach((key) => {
    if (key === null) {
      anchored = false;
      return;
    }
    const item = itemOf(model, key);
    if (item !== undefined && item.fixedPosition !== null && !anchored) {
      return;
    }
    sequence.push(key);
  });
  return sequence;
}

/** 上/下移的目标行（跳过固定行的最近可动行）；无可移目标返回 -1 */
export function moveTargetOf(
  rows: ReadonlyArray<string | null>,
  from: number,
  direction: -1 | 1,
  fixedRows: ReadonlySet<number>,
): number {
  for (let i = from + direction; i >= 0 && i < rows.length; i += direction) {
    if (!fixedRows.has(i)) return i;
  }
  return -1;
}

/** 可动项上/下移：目标空则移入、被占则交换；无可移目标原样返回 */
export function moveItem(
  rows: ReadonlyArray<string | null>,
  from: number,
  direction: -1 | 1,
  fixedRows: ReadonlySet<number>,
): Array<string | null> {
  const target = moveTargetOf(rows, from, direction, fixedRows);
  if (target < 0) return [...rows];
  const next = [...rows];
  const moving = next[from] ?? null;
  next[from] = next[target] ?? null;
  next[target] = moving;
  return next;
}
