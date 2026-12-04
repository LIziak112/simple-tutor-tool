import { lettersOf, type QuestionType } from "./content.ts";
import { questionEvidenceBindings } from "./capability.ts";
import {
  type MatchingStudentAnswer,
  type OrderingStudentAnswer,
  type StudentAnswer,
  studentAnswerSchema,
} from "./grading.ts";
import type {
  AnswerKindBehavior,
  AnswerKindBehaviorTable,
  AnswerTextProfile,
  MatchingPublicStructure,
  OptionsPublicStructure,
  OrderingPublicStructure,
  PublicStructureByKind,
  ShapeIssue,
  SlotsPublicStructure,
} from "./answer-kinds/types.ts";

export * from "./answer-kinds/types.ts";

function queueOptionLabel(index: number): string {
  return index >= 0 && index < 26
    ? String.fromCharCode(65 + index)
    : String(index);
}

function aiOptionTextOf(structure: OptionsPublicStructure, index: number): string {
  const option = structure.options.find((item) => item.index === index);
  return option === undefined
    ? queueOptionLabel(index)
    : `${queueOptionLabel(index)}（${option.text}）`;
}

/** choice/multi 共用的纯行为（display / teacher-queue / ai-context 三口径对齐） */
export const choiceMultiBehavior: AnswerKindBehavior<
  { kind: "choice"; index: number } | { kind: "multi"; indexes: number[] },
  OptionsPublicStructure
> = {
  isAnswered: (answer) => answer.kind === "choice" || answer.indexes.length > 0,
  formatStudent: (answer, profile, structure) => {
    if (answer.kind === "choice") {
      if (profile === "display") return lettersOf(answer.index);
      if (profile === "teacher-queue") return queueOptionLabel(answer.index);
      return aiOptionTextOf(structure, answer.index);
    }
    const indexes = answer.indexes;
    if (profile === "display") {
      return [...indexes]
        .sort((a, b) => a - b)
        .map((index) => lettersOf(index))
        .join("");
    }
    const unique = [...new Set(indexes)].sort((a, b) => a - b);
    if (unique.length === 0) return null;
    if (profile === "teacher-queue") {
      return unique.map((index) => queueOptionLabel(index)).join("、");
    }
    return unique.map((index) => aiOptionTextOf(structure, index)).join("、");
  },
  inspectShape: (answer, structure) => {
    const issues: { code: string; message: string }[] = [];
    const indexes = answer.kind === "choice" ? [answer.index] : answer.indexes;
    const outOfRange = indexes.filter(
      (index) => !structure.options.some((option) => option.index === index),
    );
    for (const index of outOfRange) {
      issues.push({
        code: "OPTION_INDEX_OUT_OF_RANGE",
        message: `选项下标 ${index} 超出题面选项范围（历史数据保留原值，不自动修复）`,
      });
    }
    return issues;
  },
};

const multiBehavior = choiceMultiBehavior;

export const fillBehavior: AnswerKindBehavior<
  { kind: "fill"; values: string[] },
  SlotsPublicStructure
> = {
  isAnswered: (answer) => answer.values.some((value) => value.trim() !== ""),
  formatStudent: (answer, profile) => {
    if (profile === "display") {
      return answer.values
        .map((value) => (value.trim() === "" ? "（空）" : value))
        .join("；");
    }
    if (answer.values.every((value) => value.trim() === "")) {
      return null;
    }
    return answer.values.join("；");
  },
  inspectShape: () => [],
};

const finalBehavior: AnswerKindBehavior<
  { kind: "final"; finalAnswer: string },
  null
> = {
  isAnswered: (answer) => answer.finalAnswer.trim() !== "",
  formatStudent: (answer, profile) => {
    if (profile === "display") {
      return answer.finalAnswer.trim() === "" ? "（空）" : answer.finalAnswer;
    }
    if (profile === "teacher-queue") {
      return answer.finalAnswer.trim() === "" ? null : answer.finalAnswer;
    }
    return answer.finalAnswer.trim() === ""
      ? "（答案在笔迹材料中）"
      : answer.finalAnswer;
  },
  inspectShape: () => [],
};

export const judgeBehavior: AnswerKindBehavior<
  { kind: "judge"; value: boolean | string },
  null
> = {
  isAnswered: (answer) =>
    typeof answer.value === "boolean" || answer.value.trim() !== "",
  formatStudent: (answer, profile) => {
    if (typeof answer.value === "boolean") {
      if (profile === "display") return answer.value ? "对" : "错";
      return answer.value ? "正确" : "错误";
    }
    if (
      (profile === "teacher-queue" || profile === "ai-context") &&
      answer.value.trim() === ""
    ) {
      return null;
    }
    return answer.value;
  },
  inspectShape: () => [],
};

export const matchingBehavior: AnswerKindBehavior<
  { kind: "matching"; pairs: Record<string, string> },
  MatchingPublicStructure
> = {
  isAnswered: (answer) => Object.keys(answer.pairs).length > 0,
  formatStudent: (answer, _profile, structure) => {
    const textOf = new Map(
      structure.options.map((option) => [option.key, option.text]),
    );
    const labelOf = (slot: string): string => {
      const ordinal = structure.slotOrdinals?.[slot];
      return ordinal === undefined ? slot : `第 ${ordinal} 空`;
    };
    return Object.entries(answer.pairs)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        ([slot, option]) =>
          `${labelOf(slot)} = ${textOf.get(option) ?? option}`,
      )
      .join("；");
  },
  inspectShape: (answer, structure): readonly ShapeIssue[] => {
    if (structure.options.length === 0 && structure.slotIds.length === 0) {
      return [];
    }
    const issues: ShapeIssue[] = [];
    const optionIds = new Set(structure.options.map((option) => option.key));
    const declaredSlots = new Set(structure.slotIds);
    const optionUseCount = new Map<string, number>();
    for (const [slot, option] of Object.entries(answer.pairs)) {
      if (declaredSlots.size > 0 && !declaredSlots.has(slot)) {
        issues.push({
          code: "MATCHING_UNKNOWN_SLOT",
          message: `配对答案引用了未声明的槽位 ${slot}`,
        });
      }
      if (!optionIds.has(option)) {
        issues.push({
          code: "MATCHING_UNKNOWN_OPTION",
          message: `配对答案引用了选项池外的选项 ${option}（槽位 ${slot}）`,
        });
        continue;
      }
      optionUseCount.set(option, (optionUseCount.get(option) ?? 0) + 1);
    }
    if (!structure.allowRepeat) {
      for (const [option, count] of optionUseCount) {
        if (count > 1) {
          issues.push({
            code: "MATCHING_OPTION_REUSED",
            message: `选项 ${option} 被多个槽位重复占用（题目未允许重复）`,
          });
        }
      }
    }
    return issues;
  },
};

export const orderingBehavior: AnswerKindBehavior<
  { kind: "ordering"; sequence: string[] },
  OrderingPublicStructure
> = {
  isAnswered: (answer) => answer.sequence.length > 0,
  formatStudent: (answer, _profile, structure) => {
    const textOf = new Map(
      structure.items.map((item) => [item.key, item.text]),
    );
    return answer.sequence.map((item) => textOf.get(item) ?? item).join(" → ");
  },
  inspectShape: (answer, structure): readonly ShapeIssue[] => {
    if (structure.items.length === 0) return [];
    const issues: ShapeIssue[] = [];
    const itemOf = new Map(structure.items.map((item) => [item.key, item]));
    const seen = new Set<string>();
    answer.sequence.forEach((itemId, index) => {
      const item = itemOf.get(itemId);
      if (item === undefined) {
        issues.push({
          code: "ORDERING_UNKNOWN_ITEM",
          message: `排序答案引用了未声明的项 ${itemId}`,
        });
        return;
      }
      if (item.distractor) {
        issues.push({
          code: "DISTRACTOR_IN_SEQUENCE",
          message: `干扰项 ${itemId} 不得进入排序序列`,
        });
      }
      if (seen.has(itemId)) {
        issues.push({
          code: "ORDERING_DUPLICATE_ITEM",
          message: `项 ${itemId} 在序列中重复出现`,
        });
      } else {
        seen.add(itemId);
      }
      if (item.fixedPosition !== null && item.fixedPosition !== index + 1) {
        issues.push({
          code: "FIXED_ITEM_OUT_OF_POSITION",
          message: `固定项 ${itemId} 应在第 ${item.fixedPosition} 位，当前在第 ${index + 1} 位`,
        });
      }
    });
    return issues;
  },
};

const responseBehavior: AnswerKindBehavior<
  { kind: "response"; title?: string; body: string },
  null
> = {
  isAnswered: (answer) => answer.body.trim() !== "",
  formatStudent: (answer) => {
    const title = answer.title?.trim() ?? "";
    if (title === "") return answer.body;
    return `${title}\n${answer.body}`;
  },
  inspectShape: () => [],
};

const CJK_CHAR_RE = "[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿㄰-㆏가-힯＀-￯–-…]";
const LATIN_WORD_RE = "[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*";

/** response 正文字数统计：中文按字（含中文标点）、英文按词相加 */
export function countResponseWords(text: string): number {
  const cjk = text.match(new RegExp(CJK_CHAR_RE, "g"))?.length ?? 0;
  const latin = text.match(new RegExp(LATIN_WORD_RE, "g"))?.length ?? 0;
  return cjk + latin;
}

export const answerKindBehaviors = {
  judge: judgeBehavior,
  choice: choiceMultiBehavior,
  multi: multiBehavior,
  fill: fillBehavior,
  final: finalBehavior,
  response: responseBehavior,
  matching: matchingBehavior,
  ordering: orderingBehavior,
} satisfies AnswerKindBehaviorTable<StudentAnswer, PublicStructureByKind>;

export const emptyPublicStructure: PublicStructureByKind = {
  judge: null,
  choice: { options: [] },
  multi: { options: [] },
  fill: { slots: [] },
  final: null,
  response: null,
  matching: { options: [], slotIds: [], allowRepeat: false },
  ordering: { items: [] },
};

export function studentAnswerFromScalar(type: "matching", raw: unknown): MatchingStudentAnswer | null;
export function studentAnswerFromScalar(type: "ordering", raw: unknown): OrderingStudentAnswer | null;
export function studentAnswerFromScalar(type: QuestionType, raw: unknown): StudentAnswer | null;
export function studentAnswerFromScalar(type: QuestionType, raw: unknown): StudentAnswer | null {
  if (raw === null || raw === undefined) return null;
  const kind = questionEvidenceBindings[type].answerKind;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = studentAnswerSchema.safeParse(raw);
  if (parsed.success) return parsed.data.kind === kind ? parsed.data : null;
  if (typeof raw === "object" && !Array.isArray(raw)) return null;
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  if (text === undefined) return null;
  const choiceIndex = (value: unknown): number | null => {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const str = String(value).trim();
    const number = /^[A-Z]$/i.test(str)
      ? str.toUpperCase().charCodeAt(0) - 65
      : /^\d+$/.test(str)
        ? Number(str)
        : Number.NaN;
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  };
  switch (kind) {
    case "judge":
      return typeof raw === "string" || typeof raw === "boolean"
        ? { kind, value: raw }
        : null;
    case "choice": {
      const index = choiceIndex(raw);
      return index === null ? null : { kind, index };
    }
    case "multi": {
      const values: unknown[] = Array.isArray(raw)
        ? raw
        : text.split(/[,\s]+/).filter(Boolean);
      const indexes: number[] = [];
      for (const value of values) {
        const index = choiceIndex(value);
        if (index === null) return null;
        indexes.push(index);
      }
      return { kind, indexes };
    }
    case "fill": {
      const values: unknown[] = Array.isArray(raw) ? raw : [raw];
      return values.every(
        (value) => typeof value === "string" || typeof value === "number",
      )
        ? { kind, values: values.map(String) }
        : null;
    }
    case "final":
      return { kind, finalAnswer: text };
    case "response":
      return { kind, body: text };
    case "matching":
    case "ordering":
      return null;
    default:
      return assertNever(kind);
  }
}

const structuredScalarDecoders = new Map([
  [
    "matching",
    (raw: unknown): MatchingStudentAnswer | OrderingStudentAnswer | null =>
      studentAnswerFromScalar("matching", raw),
  ],
  ["ordering", (raw: unknown) => studentAnswerFromScalar("ordering", raw)],
]);

export function structuredStudentAnswerFromScalar(type: string, raw: unknown) {
  return structuredScalarDecoders.get(type)?.(raw) ?? null;
}

function assertNever(kind: never): never {
  throw new Error(`未登记的答案 kind：${String(kind)}`);
}

export function dispatchBehavior(
  answer: StudentAnswer,
  profile: AnswerTextProfile,
  structures: PublicStructureByKind,
): string | null {
  const table: AnswerKindBehaviorTable<StudentAnswer, PublicStructureByKind> =
    answerKindBehaviors;
  switch (answer.kind) {
    case "judge": return table.judge.formatStudent(answer, profile, structures.judge);
    case "choice": return table.choice.formatStudent(answer, profile, structures.choice);
    case "multi": return table.multi.formatStudent(answer, profile, structures.multi);
    case "fill": return table.fill.formatStudent(answer, profile, structures.fill);
    case "final": return table.final.formatStudent(answer, profile, structures.final);
    case "response": return table.response.formatStudent(answer, profile, structures.response);
    case "matching": return table.matching.formatStudent(answer, profile, structures.matching);
    case "ordering": return table.ordering.formatStudent(answer, profile, structures.ordering);
    default: return assertNever(answer);
  }
}

export function dispatchIsAnswered(answer: StudentAnswer): boolean {
  const table: AnswerKindBehaviorTable<StudentAnswer, PublicStructureByKind> =
    answerKindBehaviors;
  switch (answer.kind) {
    case "judge": return table.judge.isAnswered(answer);
    case "choice": return table.choice.isAnswered(answer);
    case "multi": return table.multi.isAnswered(answer);
    case "fill": return table.fill.isAnswered(answer);
    case "final": return table.final.isAnswered(answer);
    case "response": return table.response.isAnswered(answer);
    case "matching": return table.matching.isAnswered(answer);
    case "ordering": return table.ordering.isAnswered(answer);
    default: return assertNever(answer);
  }
}

export function inspectShapeOfAnswer(
  answer: StudentAnswer,
  structures: PublicStructureByKind,
): readonly ShapeIssue[] {
  const table: AnswerKindBehaviorTable<StudentAnswer, PublicStructureByKind> =
    answerKindBehaviors;
  switch (answer.kind) {
    case "judge": return table.judge.inspectShape(answer, structures.judge);
    case "choice": return table.choice.inspectShape(answer, structures.choice);
    case "multi": return table.multi.inspectShape(answer, structures.multi);
    case "fill": return table.fill.inspectShape(answer, structures.fill);
    case "final": return table.final.inspectShape(answer, structures.final);
    case "response": return table.response.inspectShape(answer, structures.response);
    case "matching": return table.matching.inspectShape(answer, structures.matching);
    case "ordering": return table.ordering.inspectShape(answer, structures.ordering);
    default: return assertNever(answer);
  }
}

export function optionsPublicStructureOf(texts: readonly string[]): OptionsPublicStructure {
  return {
    options: texts.map((text, index) => ({
      key: `opt-${index}`,
      index,
      text,
    })),
  };
}

export function matchingPublicStructureOf(
  pool: {
    readonly allowRepeat?: boolean;
    readonly options: readonly {
      id: string;
      text: string;
      distractor?: boolean;
    }[];
  },
  slotIds: readonly string[],
  slotOrdinals?: Readonly<Record<string, number>>,
): MatchingPublicStructure {
  return {
    allowRepeat: pool.allowRepeat ?? false,
    slotIds: [...slotIds],
    options: pool.options.map((option) => ({
      key: option.id,
      text: option.text,
      distractor: option.distractor ?? false,
    })),
    ...(slotOrdinals !== undefined ? { slotOrdinals } : {}),
  };
}

export function orderingPublicStructureOf(
  items: readonly {
    id: string;
    text: string;
    fixedPosition?: number | null;
    distractor?: boolean;
  }[],
): OrderingPublicStructure {
  return {
    items: items.map((item) => ({
      key: item.id,
      text: item.text,
      fixedPosition: item.fixedPosition ?? null,
      distractor: item.distractor ?? false,
    })),
  };
}
