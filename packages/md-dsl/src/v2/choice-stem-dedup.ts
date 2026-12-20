/**
 * 选择题/多选题题干末尾重复选项列表去重原语（`@tutor/md-dsl` 单源）：
 * - 当结构化选项（`options.length >= 2`）已由独立选项列表/槽位呈现，且 `rawStemMd` 末尾仍残留
 *   与结构化选项逐项匹配的 `A./B./C.` 或 `- [ ]` / `- [x]` 列表时，剥离该末尾重复块；
 * - 严格跳过围栏代码块（``` / ~~~）与 Markdown 表格行，且绝不截断项数多于 `structuredOptions.length` 的更长连续清单。
 */

export type ChoiceStemOptionLike =
  | string
  | {
      readonly text?: string | undefined;
    };

interface ParsedOptionCandidate {
  readonly letterIndex: number | null;
  readonly body: string;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TASK_LIST_PREFIX_RE = /^\s*[-*+]\s+\[[ xX]\]/;
const TASK_LIST_LINE_RE = /^\s*[-*+]\s+\[[ xX]\]\s+(.+?)\s*$/;
const LETTERED_LINE_RE =
  /^\s*(?:[-*+]\s+)?(?:[（(]([A-Za-z])[)）]|([A-Za-z])\s*[.、．:：)）])\s*(.+?)\s*$/;
const INLINE_LETTER_SPLIT_PATTERN =
  "(?:^|\\s{2,}|\\t+)(?:[（(]([A-Za-z])[)）]|([A-Za-z])\\s*[.、．:：)）])\\s*";

export function extractChoiceOptionTexts(
  options: readonly unknown[] | undefined,
): string[] {
  if (!options || options.length < 2) return [];
  const texts: string[] = [];
  for (const entry of options) {
    if (typeof entry === "string") {
      texts.push(entry);
    } else if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { readonly text?: unknown }).text === "string"
    ) {
      texts.push((entry as { readonly text: string }).text);
    } else {
      return [];
    }
  }
  return texts;
}

function stripOptionalLeadingLetter(text: string, expectedIdx: number): string {
  const m = /^(?:[（(]([A-Za-z])[)）]|([A-Za-z])\s*[.、．:：)）])\s*(.+)$/.exec(
    text.trim(),
  );
  if (!m) return text.trim();
  const rawLetter = (m[1] ?? m[2] ?? "").toUpperCase();
  const body = (m[3] ?? "").trim();
  if (rawLetter.charCodeAt(0) - 65 === expectedIdx && body.length > 0) {
    return body;
  }
  return text.trim();
}

/**
 * 幂等剥除选项文本的外层句末标点、强调/行内代码/数学包裹符与内联数学定界符：
 * 采用不动点剥皮循环，避免 `**$x + 1$**。` 因句末标点挡在包裹符外而残留 `**`，
 * 同时采用非越界配对防止 `**a** and **b**` 或 `$$a$$ and $$b$$` 贪婪吞并内部包裹符。
 */
export function normalizeOptionTextForDedup(
  raw: string,
  expectedIdx?: number,
): string {
  let cur =
    expectedIdx !== undefined
      ? stripOptionalLeadingLetter(raw, expectedIdx)
      : raw.trim();

  while (cur.length > 0) {
    const prev = cur;
    cur = cur
      .trim()
      .replace(/[；;。.,，]+\s*$/, "")
      .trim()
      .replace(/^\$\$((?:(?!\$\$)[\s\S])+)\$\$$/, "$1")
      .replace(/^\$([^$\n]+)\$$/, "$1")
      .replace(/^(\*\*|__)((?:(?!\1)[\s\S])+)\1$/, "$2")
      .replace(/^`([^`]+)`$/, "$1")
      .trim();
    if (cur === prev) break;
  }

  return cur
    .replace(/\$\$([^$\n]+)\$\$/g, "$1")
    .replace(/\$([^$\n]+)\$/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/[；;。.,，]+\s*$/, "")
    .trim();
}

function computeFenceMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const m = FENCE_OPEN_RE.exec(line);
    if (!activeFenceChar) {
      if (m && m[1]) {
        activeFenceChar = m[1][0] ?? "`";
        activeFenceLen = m[1].length;
        mask.push(true);
        continue;
      }
      mask.push(false);
    } else {
      mask.push(true);
      if (
        m &&
        m[1] &&
        m[1][0] === activeFenceChar &&
        m[1].length >= activeFenceLen
      ) {
        const rest = line.slice(m[0].length).trim();
        if (rest.length === 0) {
          activeFenceChar = null;
          activeFenceLen = 0;
        }
      }
    }
  }
  return mask;
}

function parseSingleOptionLine(line: string): ParsedOptionCandidate | null {
  if (TABLE_ROW_RE.test(line)) return null;

  const taskMatch = TASK_LIST_LINE_RE.exec(line);
  if (taskMatch && taskMatch[1]) {
    const inner = taskMatch[1].trim();
    const letterInTask = LETTERED_LINE_RE.exec(inner);
    if (letterInTask && letterInTask[3]) {
      const ch = (letterInTask[1] ?? letterInTask[2] ?? "").toUpperCase();
      return { letterIndex: ch.charCodeAt(0) - 65, body: letterInTask[3] };
    }
    return { letterIndex: null, body: inner };
  }

  const letterMatch = LETTERED_LINE_RE.exec(line);
  if (letterMatch && letterMatch[3]) {
    const ch = (letterMatch[1] ?? letterMatch[2] ?? "").toUpperCase();
    return { letterIndex: ch.charCodeAt(0) - 65, body: letterMatch[3] };
  }

  return null;
}

function parseInlineOptionRow(line: string): ParsedOptionCandidate[] | null {
  if (TABLE_ROW_RE.test(line) || TASK_LIST_LINE_RE.test(line)) return null;
  const trimmed = line.trim();
  if (!trimmed) return null;

  const matches: {
    readonly letterIndex: number;
    readonly start: number;
    readonly bodyStart: number;
  }[] = [];
  const splitRe = new RegExp(INLINE_LETTER_SPLIT_PATTERN, "g");
  for (const m of trimmed.matchAll(splitRe)) {
    const idx = m.index ?? 0;
    const ch = (m[1] ?? m[2] ?? "").toUpperCase();
    matches.push({
      letterIndex: ch.charCodeAt(0) - 65,
      start: idx,
      bodyStart: idx + m[0].length,
    });
  }

  if (matches.length < 2 || matches[0]?.start !== 0) return null;
  const out: ParsedOptionCandidate[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const next = matches[i + 1];
    const body = trimmed
      .slice(cur.bodyStart, next ? next.start : trimmed.length)
      .trim();
    if (!body) return null;
    out.push({ letterIndex: cur.letterIndex, body });
  }
  return out;
}

function isOptionOrTaskListLine(line: string): boolean {
  if (TABLE_ROW_RE.test(line)) return false;
  return (
    TASK_LIST_PREFIX_RE.test(line) ||
    parseSingleOptionLine(line) !== null ||
    parseInlineOptionRow(line) !== null
  );
}

function candidatesMatchStructuredOptions(
  candidates: readonly ParsedOptionCandidate[],
  structuredOptions: readonly string[],
): boolean {
  if (candidates.length !== structuredOptions.length) return false;
  for (let i = 0; i < structuredOptions.length; i += 1) {
    const cand = candidates[i]!;
    if (cand.letterIndex !== null && cand.letterIndex !== i) {
      return false;
    }
    const expectedNorm = normalizeOptionTextForDedup(
      structuredOptions[i] ?? "",
      i,
    );
    const actualNorm = normalizeOptionTextForDedup(cand.body, i);
    if (!expectedNorm || expectedNorm !== actualNorm) {
      return false;
    }
  }
  return true;
}

export function stripDuplicateChoiceOptionsFromStem(
  rawStemMd: string,
  structuredOptions: readonly ChoiceStemOptionLike[],
): string {
  const optionTexts = extractChoiceOptionTexts(structuredOptions);
  if (!rawStemMd || optionTexts.length < 2) {
    return rawStemMd;
  }

  const eol = rawStemMd.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawStemMd.split(/\r?\n/);
  const fenceMask = computeFenceMask(lines);

  let endIdx = lines.length - 1;
  while (
    endIdx >= 0 &&
    !fenceMask[endIdx] &&
    (lines[endIdx] ?? "").trim().length === 0
  ) {
    endIdx -= 1;
  }
  if (endIdx < 0 || fenceMask[endIdx]) {
    return rawStemMd;
  }

  const collectedReversed: ParsedOptionCandidate[] = [];
  let cursor = endIdx;
  let blockStartLine = -1;

  while (cursor >= 0 && collectedReversed.length < optionTexts.length) {
    if (fenceMask[cursor]) {
      return rawStemMd;
    }
    const line = lines[cursor] ?? "";
    if (line.trim().length === 0) {
      cursor -= 1;
      continue;
    }

    const inlineRow = parseInlineOptionRow(line);
    if (inlineRow) {
      for (let i = inlineRow.length - 1; i >= 0; i -= 1) {
        collectedReversed.push(inlineRow[i]!);
      }
      blockStartLine = cursor;
      cursor -= 1;
      continue;
    }

    const single = parseSingleOptionLine(line);
    if (!single) {
      break;
    }
    collectedReversed.push(single);
    blockStartLine = cursor;
    cursor -= 1;
  }

  if (blockStartLine < 0) {
    return rawStemMd;
  }

  const candidates = collectedReversed.reverse();
  if (!candidatesMatchStructuredOptions(candidates, optionTexts)) {
    return rawStemMd;
  }

  // 若紧邻上方非空行同样属于选项/任务清单项，说明末尾匹配仅是更长连续清单的底部子集，严禁截断！
  let prevNonEmptyIdx = blockStartLine - 1;
  while (
    prevNonEmptyIdx >= 0 &&
    !fenceMask[prevNonEmptyIdx] &&
    (lines[prevNonEmptyIdx] ?? "").trim().length === 0
  ) {
    prevNonEmptyIdx -= 1;
  }
  if (
    prevNonEmptyIdx >= 0 &&
    !fenceMask[prevNonEmptyIdx] &&
    isOptionOrTaskListLine(lines[prevNonEmptyIdx] ?? "")
  ) {
    return rawStemMd;
  }

  let keepEnd = blockStartLine;
  while (
    keepEnd > 0 &&
    !fenceMask[keepEnd - 1] &&
    (lines[keepEnd - 1] ?? "").trim().length === 0
  ) {
    keepEnd -= 1;
  }
  return lines.slice(0, keepEnd).join(eol);
}

export { stripDuplicateChoiceOptionsFromStem as stripDuplicateTrailingChoiceOptions };
