import { z } from "zod";
import { studentFlagSchema } from "./attempt.ts";
import { questionTypeSchema } from "./content.ts";
import { effectiveVerdictSchema } from "./self-review.ts";

/**
 * 学生主页「错题与存疑」聚合端点契约（T-PR4 Web-2②，教师端迭代方案 §3；
 * 2026-10-27 起为权威定义）：GET /api/teacher/students/:id/question-review。
 *
 * - 口径与 MCP-A `query_student_responses` 共用同一查询构造器（服务端
 *   apps/server/src/mcp/teacher-queries.ts 的共享谓词 teacherVisibleResponsesWhere、
 *   EXISTS 片段与游标/截断 helper）：排作废卷、draft 卷只纳入单题已提交的行、
 *   快照缺失幽灵行排除；
 * - 一行 = (questionId, 最新代表作答)：kind 口径下的可见行按（attempt 最近活动
 *   时间, responses.id）取最新一行作代表；redoCount = 该题该 kind 口径下可见
 *   行数 − 1；lastAt = 代表行所属 attempt 的最近活动时间（submittedAt ??
 *   startedAt，与作答列表排序同一时间轴）；
 * - kind 三档（先行级筛选、再按题聚合；Web 端固定筛选形状，MCP 端自由组合）：
 *   - wrong：判错且「答了或有人工判定」（#6980-3 错题口径：未做判错不算错题；
 *     已生效的教师判错或学生自评错误同样计入）；
 *   - unsure：studentFlag = 'unsure'（学生做题时自标「不会」）；
 *   - corrected：该行存在 correction 阶段订正笔记（与 MCP-A hasCorrection
 *     筛选同一 EXISTS 口径）；
 * - 教师域接口不做泄露投影，但行面只给判定与计数：题干为快照摘要（120 字
 *   截断），**不含参考答案 / 详解 / 选项 / 学生答案**——看全文走作答详情；
 * - 坏快照行按缺失计：题干取不出的行整行跳过（与作答详情「历史题目缺失跳过」
 *   同口径）。
 *
 * 约定（与 teacher-attempt-api.ts 一致）：本文件只定义查询参数与 data 部分，
 * 成功壳由局部 helper 具体化（避免循环依赖）；时间一律 UTC ISO 字符串
 * （带 Z 后缀）；from / to 按 responses.submittedAt（单题提交时刻，与 MCP-A
 * 同轴）过滤；分页以当前筛选和代表行位置签发不透明 cursor。
 */

/** 在本文件内把成功响应壳的 data 具体化（不从 index.ts 导入，避免循环依赖） */
function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

/** question-review 单页行数上限（与教师作答列表同上限） */
const QUESTION_REVIEW_PAGE_MAX = 200;

/** 「错题与存疑」三档 kind（行级筛选口径见文件头注释） */
const questionReviewKindSchema = z.enum([
  "wrong",
  "unsure",
  "corrected",
]);

/**
 * GET /api/teacher/students/:id/question-review 查询参数：
 * - kind：三档之一，缺省 wrong；
 * - courseId / from / to：可选筛选（course 按 attempt.courseId；时间按单题
 *   提交时刻，UTC ISO）；
 * - limit / cursor：分页（limit 默认 50、1–200；cursor 为上一页返回的
 *   nextCursor）。
 */
export const questionReviewQuerySchema = z.object({
  kind: questionReviewKindSchema.default("wrong"),
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  from: z.iso.datetime({ offset: false }).optional(),
  to: z.iso.datetime({ offset: false }).optional(),
  limit: z.coerce
    .number()
    .int("limit 必须是整数")
    .min(1, "limit 最小为 1")
    .max(QUESTION_REVIEW_PAGE_MAX, `limit 最大为 ${QUESTION_REVIEW_PAGE_MAX}`)
    .default(50),
  cursor: z.string().optional(),
});

/** 「错题与存疑」聚合行：一行 = (questionId, 该 kind 口径下最新代表作答) */
const questionReviewRowSchema = z.object({
  /** questions.id（来自 DSL） */
  questionId: z.string().min(1),
  /** 代表行所属 attempts.id（整行点击跳作答详情用） */
  attemptId: z.uuid(),
  /** 题型（建卷冻结快照值） */
  type: questionTypeSchema,
  /** 难度 1–5（快照值） */
  difficulty: z.number().int().min(1).max(5),
  /** 考点（快照冻结值；快照缺失/坏数据为空数组，不炸聚合） */
  knowledge: z.array(z.string().min(1)),
  /** 题干快照摘要（120 字截断、不追加省略号；不含答案解析） */
  stemMd: z.string(),
  /** 教师权威判定，历史客户端使用。自评保存在 effectiveVerdict。 */
  finalCorrect: z.boolean().nullable(),
  effectiveVerdict: effectiveVerdictSchema.nullable().optional(),
  /** 学生自标「不会」（unsure / null） */
  studentFlag: studentFlagSchema.nullable(),
  /** 代表行是否存在 correction 订正笔记 */
  hasCorrection: z.boolean(),
  /** 代表行是否创建过 AI 任务 */
  hasAiHelp: z.boolean(),
  /** 该题该 kind 口径下可见作答行数 − 1（0 = 只做过一次） */
  redoCount: z.number().int().min(0),
  /** 代表行所属 attempt 最近活动时间（submittedAt ?? startedAt，UTC ISO） */
  lastAt: z.string().min(1),
});

/** GET /api/teacher/students/:id/question-review 响应 data */
export const questionReviewDataSchema = z.object({
  /** 聚合后的题目总数（分页前） */
  total: z.number().int().min(0),
  /** 下一页游标；没有更多为 null */
  nextCursor: z.string().nullable(),
  /** 聚合行（按 lastAt 倒序，同刻按源题标识稳定） */
  questions: z.array(questionReviewRowSchema),
});

// ---------- 具体化的成功壳 ----------

/** 携带「错题与存疑」聚合结果的成功响应壳 */
const questionReviewOkSchema = apiOkExtend(questionReviewDataSchema);
void questionReviewOkSchema;

// ---------- 推断类型导出 ----------

export type QuestionReviewKind = z.infer<typeof questionReviewKindSchema>;
export type QuestionReviewQuery = z.infer<typeof questionReviewQuerySchema>;
export type QuestionReviewRow = z.infer<typeof questionReviewRowSchema>;
export type QuestionReviewData = z.infer<typeof questionReviewDataSchema>;

// 已清空的订正笔记保留递增后的 revision，防止过期编辑器复活旧内容。
export const CORRECTION_TEXT_MAX_LENGTH = 12200;
export const CORRECTION_REFLECTION_FIELD_MAX_LENGTH = 2000;
export const CORRECTION_REFLECTION_NOTE_MAX_LENGTH = 8000;

const correctionTextSchema = z.string().trim().max(CORRECTION_TEXT_MAX_LENGTH);
const correctionReflectionFieldSchema = z.string().trim().max(CORRECTION_REFLECTION_FIELD_MAX_LENGTH);
const correctionReflectionNoteSchema = z.string().trim().max(CORRECTION_REFLECTION_NOTE_MAX_LENGTH);

export const studentCorrectionNoteSchema = z.object({
  text: correctionTextSchema,
  stuckAt: correctionReflectionFieldSchema.optional(),
  errorCause: correctionReflectionFieldSchema.optional(),
  note: correctionReflectionNoteSchema.optional(),
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
});

export type StudentCorrectionNote = z.infer<typeof studentCorrectionNoteSchema>;

const STUCK_LINE_PREFIX_RE = /^(?:【卡点】\s*)+/;
const CAUSE_LINE_PREFIX_RE = /^(?:【错因】\s*)+/;
const NOTE_LINE_PREFIX_RE = /^(?:【笔记】\s*)+/;
const ANY_REFLECTION_HEADER_RE = /(?:^|\n)(?:【卡点】|【错因】|【笔记】)/;
const COMPOSED_SUMMARY_START_RE = /^(?:【卡点】|【错因】|【笔记】)/;

function cleanReflectionField(raw: string | null | undefined, leadingRe: RegExp): string {
  if (!raw) return "";
  return raw.replace(/\r\n?/g, "\n").trim().replace(leadingRe, "").trim();
}

export interface CorrectionReflectionParts {
  readonly stuckAt?: string | null | undefined;
  readonly errorCause?: string | null | undefined;
  readonly note?: string | null | undefined;
}

/**
 * 幂等合成结构化订正反思文本：
 * - 当 `stuckAt` 或 `errorCause` 非空时，按非空段落拼接 `【卡点】…` / `【错因】…` / `【笔记】…`；
 * - 当仅 `note` 非空且不含结构化标签行首时，原样保留纯文本（兼容旧版纯文本笔记）；
 * - 当三项均为空时返回 `""`。
 */
export function composeCorrectionReflectionText(parts: CorrectionReflectionParts): string {
  const stuckAt = cleanReflectionField(parts.stuckAt, STUCK_LINE_PREFIX_RE);
  const errorCause = cleanReflectionField(parts.errorCause, CAUSE_LINE_PREFIX_RE);
  const note = cleanReflectionField(parts.note, NOTE_LINE_PREFIX_RE);

  if (!stuckAt && !errorCause && !note) return "";
  if (!stuckAt && !errorCause && !ANY_REFLECTION_HEADER_RE.test(note)) {
    return note;
  }

  const lines: string[] = [];
  if (stuckAt) lines.push(`【卡点】${stuckAt}`);
  if (errorCause) lines.push(`【错因】${errorCause}`);
  if (note) lines.push(`【笔记】${note}`);
  return lines.join("\n");
}

/**
 * 从已存订正记录无损拆解 `{ stuckAt, errorCause, note }`：
 * - 当显式携带 `note` 字段时直接返回结构化字段，零正则重解析；
 * - 显式传入空串 `stuckAt: ""` / `errorCause: ""` 时严格视为空值，绝不从旧 `text` 复活；
 * - 缺失 `note` 时仅按已知头部前缀顺序剥离，绝不在用户正文内部按行二次切分 `【卡点】`/`【错因】`/`【笔记】`。
 */
export function splitCorrectionReflectionText(record: {
  readonly text: string;
  readonly stuckAt?: string | null | undefined;
  readonly errorCause?: string | null | undefined;
  readonly note?: string | null | undefined;
}): {
  readonly stuckAt: string;
  readonly errorCause: string;
  readonly note: string;
} {
  const hasExplicitStuck = record.stuckAt !== undefined && record.stuckAt !== null;
  const hasExplicitCause = record.errorCause !== undefined && record.errorCause !== null;
  const explicitStuck = hasExplicitStuck
    ? cleanReflectionField(record.stuckAt, STUCK_LINE_PREFIX_RE)
    : "";
  const explicitCause = hasExplicitCause
    ? cleanReflectionField(record.errorCause, CAUSE_LINE_PREFIX_RE)
    : "";

  if (record.note !== undefined && record.note !== null) {
    return {
      stuckAt: explicitStuck,
      errorCause: explicitCause,
      note: cleanReflectionField(record.note, NOTE_LINE_PREFIX_RE),
    };
  }

  let rest = record.text.replace(/\r\n?/g, "\n").trim();
  if (!rest && !hasExplicitStuck && !hasExplicitCause) {
    return { stuckAt: "", errorCause: "", note: "" };
  }

  let stuckAt = explicitStuck;
  if (rest.startsWith("【卡点】")) {
    const expected = hasExplicitStuck && explicitStuck.length > 0 ? `【卡点】${explicitStuck}` : null;
    const afterExpected =
      expected !== null && rest.startsWith(`${expected}\n`) ? rest.slice(expected.length + 1) : null;
    if (expected !== null && rest === expected) {
      rest = "";
    } else if (
      afterExpected !== null &&
      (afterExpected.startsWith("【错因】") || afterExpected.startsWith("【笔记】"))
    ) {
      rest = afterExpected;
    } else {
      const causeIdx = rest.indexOf("\n【错因】");
      const noteIdx = rest.indexOf("\n【笔记】");
      const cutIdx =
        causeIdx >= 0 && noteIdx >= 0 ? Math.min(causeIdx, noteIdx) : causeIdx >= 0 ? causeIdx : noteIdx;
      const consumed = cutIdx >= 0 ? rest.slice(0, cutIdx) : rest;
      rest = cutIdx >= 0 ? rest.slice(cutIdx + 1) : "";
      if (!hasExplicitStuck) {
        stuckAt = cleanReflectionField(consumed, STUCK_LINE_PREFIX_RE);
      }
    }
  }

  let errorCause = explicitCause;
  if (rest.startsWith("【错因】")) {
    const expected = hasExplicitCause && explicitCause.length > 0 ? `【错因】${explicitCause}` : null;
    const afterExpected =
      expected !== null && rest.startsWith(`${expected}\n`) ? rest.slice(expected.length + 1) : null;
    if (expected !== null && rest === expected) {
      rest = "";
    } else if (afterExpected !== null && afterExpected.startsWith("【笔记】")) {
      rest = afterExpected;
    } else {
      const noteIdx = rest.indexOf("\n【笔记】");
      const consumed = noteIdx >= 0 ? rest.slice(0, noteIdx) : rest;
      rest = noteIdx >= 0 ? rest.slice(noteIdx + 1) : "";
      if (!hasExplicitCause) {
        errorCause = cleanReflectionField(consumed, CAUSE_LINE_PREFIX_RE);
      }
    }
  }

  return {
    stuckAt,
    errorCause,
    note: cleanReflectionField(rest, NOTE_LINE_PREFIX_RE),
  };
}

/**
 * 归一化服务端写入载荷：
 * - Case A（显式携带 `note`）：直接基于三栏结构化字段合成 `text`，零正则反解；
 * - Case B（携带 `stuckAt` / `errorCause` 但未传 `note`）：若 `text` 为既有合成摘要（以 `【卡点】`/`【错因】`/`【笔记】` 起始），
 *   即使 `stuckAt`/`errorCause` 已修改，也仅提取尾部 `【笔记】` 段（无笔记段则为空串），绝不把旧 `【卡点】`/`【错因】` 复制进 `note`；
 * - Case C（旧版纯文本写入，三项结构化键均缺省）：原样保留 `text`。
 */
export function normalizeCorrectionReflectionWrite(input: {
  readonly text: string;
  readonly stuckAt?: string | null | undefined;
  readonly errorCause?: string | null | undefined;
  readonly note?: string | null | undefined;
}): {
  readonly text: string;
  readonly stuckAt: string;
  readonly errorCause: string;
  readonly note: string;
} {
  if (input.note !== undefined && input.note !== null) {
    const stuckAt = cleanReflectionField(input.stuckAt, STUCK_LINE_PREFIX_RE);
    const errorCause = cleanReflectionField(input.errorCause, CAUSE_LINE_PREFIX_RE);
    const note = cleanReflectionField(input.note, NOTE_LINE_PREFIX_RE);
    return {
      text: composeCorrectionReflectionText({ stuckAt, errorCause, note }),
      stuckAt,
      errorCause,
      note,
    };
  }

  if (
    (input.stuckAt !== undefined && input.stuckAt !== null) ||
    (input.errorCause !== undefined && input.errorCause !== null)
  ) {
    const stuckAt = cleanReflectionField(input.stuckAt, STUCK_LINE_PREFIX_RE);
    const errorCause = cleanReflectionField(input.errorCause, CAUSE_LINE_PREFIX_RE);
    const rawTrimmed = input.text.replace(/\r\n?/g, "\n").trim();
    const headerPrefix = composeCorrectionReflectionText({ stuckAt, errorCause, note: "" });
    let note: string;
    if (!rawTrimmed || rawTrimmed === headerPrefix) {
      note = "";
    } else if (headerPrefix.length > 0 && rawTrimmed.startsWith(`${headerPrefix}\n【笔记】`)) {
      note = cleanReflectionField(rawTrimmed.slice(headerPrefix.length + 1), NOTE_LINE_PREFIX_RE);
    } else if (COMPOSED_SUMMARY_START_RE.test(rawTrimmed)) {
      note = splitCorrectionReflectionText({ text: rawTrimmed, stuckAt, errorCause }).note;
    } else {
      note = cleanReflectionField(rawTrimmed, NOTE_LINE_PREFIX_RE);
    }
    return {
      text: composeCorrectionReflectionText({ stuckAt, errorCause, note }),
      stuckAt,
      errorCause,
      note,
    };
  }

  const text = input.text.replace(/\r\n?/g, "\n").trim();
  return {
    text,
    stuckAt: "",
    errorCause: "",
    note: text,
  };
}

const studentQuestionReviewFactSchema = z.object({
  nodeId: z.string().min(1),
  questionKey: z.string().min(1).optional(),
  questionNo: z.number().int().positive(),
  stemMd: z.string(),
  studentFlag: studentFlagSchema.nullable(),
  canFlag: z.boolean(),
  canCorrect: z.boolean(),
  correction: studentCorrectionNoteSchema.nullable(),
});

export const studentQuestionReviewFactsSchema = z.object({
  questions: z.array(studentQuestionReviewFactSchema),
});

export const studentQuestionReviewFactWriteSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("flag"), flag: studentFlagSchema.nullable() }),
  z
    .strictObject({
      kind: z.literal("correction"),
      text: correctionTextSchema,
      stuckAt: correctionReflectionFieldSchema.optional(),
      errorCause: correctionReflectionFieldSchema.optional(),
      note: correctionReflectionNoteSchema.optional(),
      expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
    })
    .refine(
      (val) => {
        const normalized = normalizeCorrectionReflectionWrite(val);
        const isStructured =
          val.note !== undefined || val.stuckAt !== undefined || val.errorCause !== undefined;
        const parts = isStructured
          ? normalized
          : splitCorrectionReflectionText({ text: normalized.text });
        return (
          normalized.text.length <= CORRECTION_TEXT_MAX_LENGTH &&
          parts.stuckAt.length <= CORRECTION_REFLECTION_FIELD_MAX_LENGTH &&
          parts.errorCause.length <= CORRECTION_REFLECTION_FIELD_MAX_LENGTH &&
          parts.note.length <= CORRECTION_REFLECTION_NOTE_MAX_LENGTH
        );
      },
      {
        message: `订正笔记单栏或合成长度超出上限（卡点/错因 <= ${CORRECTION_REFLECTION_FIELD_MAX_LENGTH}，笔记 <= ${CORRECTION_REFLECTION_NOTE_MAX_LENGTH}，总长 <= ${CORRECTION_TEXT_MAX_LENGTH}）`,
        path: ["text"],
      },
    ),
]);

export type StudentQuestionReviewFact = z.infer<typeof studentQuestionReviewFactSchema>;
export type StudentQuestionReviewFactWrite = z.infer<typeof studentQuestionReviewFactWriteSchema>;
