import {
  dispatchBehavior,
  effectiveVerdictOf,
  emptyPublicStructure,
  matchingPublicStructureOf,
  optionsPublicStructureOf,
  orderingPublicStructureOf,
  type TeacherAttemptDetailData,
} from "@tutor/contract";

const QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  choice: "单选",
  "single-choice": "单选",
  multi: "多选",
  "multi-choice": "多选",
  "multiple-choice": "多选",
  judge: "判断",
  "true-false": "判断",
  fill: "填空",
  solve: "手写演算",
  apply: "应用题",
  "find-error": "找错题",
  findError: "找错题",
  response: "简答",
  matching: "连线配对",
  ordering: "排序",
};

export const SINGLE_ATTEMPT_CSV_HEADERS = [
  "题号",
  "题目 ID",
  "题型",
  "作答状态",
  "批改结论",
  "得分/满分",
  "学生作答摘要",
  "是否向 AI 求助",
  "教师评语",
] as const;

/**
 * 与服务端 `host-crypto-primitives.ts:escapeCsvCell` 100% 一致的单元格转义：
 * - 对以 `=` / `+` / `-` / `@`（含前置空白）或 `\t` / `\r` / `\n` 开头的值前置单引号 `'` 防表格公式注入；
 * - 含逗号、双引号或换行时按 RFC 4180 双引号包裹并将内部 `"` 翻倍为 `""`。
 */
export function escapeSingleAttemptCsvCell(raw: string | number): string {
  const s = String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (
    safe.includes(",") ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r")
  ) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

type QuestionRow = TeacherAttemptDetailData["questions"][number];
type AnswerPublicStructure = typeof emptyPublicStructure;

function resolveAnswerStatusLabel(
  meta: TeacherAttemptDetailData,
  q: QuestionRow,
): string {
  const base = q.answered
    ? "已作答"
    : meta.status === "draft"
      ? "未提交"
      : "未作答";
  return q.studentFlag === "unsure" ? `${base}（标记不会）` : base;
}

function resolveVerdictAndScore(
  meta: TeacherAttemptDetailData,
  q: QuestionRow,
): { readonly verdictLabel: string; readonly scoreLabel: string } {
  const isDraft = meta.status === "draft" && meta.submittedAt === null;
  const verdict = effectiveVerdictOf(
    q.finalCorrect ?? q.autoCorrect,
    q.teacherMark,
    q.selfReview ?? null,
  );

  const rubricReview = q.rubricReview ?? null;
  const rawMaxScore = rubricReview
    ? rubricReview.rubric.items.length * rubricReview.rubric.levels
    : 0;
  const rubricMax = rawMaxScore > 0 ? rawMaxScore : null;
  const settledRubricRatings =
    rubricReview?.final?.ratings && rubricReview.final.ratings.length > 0
      ? rubricReview.final.ratings
      : q.gradingPolicy === "reference_self" &&
          rubricReview?.self?.ratings &&
          rubricReview.self.ratings.length > 0
        ? rubricReview.self.ratings
        : null;
  const rubricEarned =
    rubricMax !== null && settledRubricRatings !== null
      ? settledRubricRatings.reduce((sum, item) => sum + item.level, 0)
      : null;

  if (isDraft) {
    return {
      verdictLabel: "未交卷",
      scoreLabel: rubricMax !== null ? `—/${rubricMax}` : "—/1",
    };
  }
  if (
    !q.answered &&
    q.teacherMark === null &&
    !q.selfReview &&
    rubricEarned === null
  ) {
    return {
      verdictLabel: "未作答",
      scoreLabel: rubricMax !== null ? `0/${rubricMax}` : "0/1",
    };
  }
  if (verdict?.value === true) {
    return {
      verdictLabel: "已判对",
      scoreLabel:
        rubricMax !== null
          ? `${rubricEarned ?? rubricMax}/${rubricMax}`
          : "1/1",
    };
  }
  if (verdict?.value === false) {
    return {
      verdictLabel: "已判错",
      scoreLabel:
        rubricMax !== null ? `${rubricEarned ?? 0}/${rubricMax}` : "0/1",
    };
  }
  if (rubricMax !== null && rubricEarned !== null) {
    const derivedVerdict =
      rubricEarned >= rubricMax
        ? "已判对"
        : rubricEarned <= 0
          ? "已判错"
          : "部分得分";
    return {
      verdictLabel: derivedVerdict,
      scoreLabel: `${rubricEarned}/${rubricMax}`,
    };
  }
  const pendingScore = rubricMax !== null ? `待评/${rubricMax}` : "待评/1";
  if (q.gradingPolicy === "reference_self") {
    return {
      verdictLabel: "待自评",
      scoreLabel: pendingScore,
    };
  }
  return {
    verdictLabel: "待人工批改",
    scoreLabel: pendingScore,
  };
}

function buildQuestionPublicStructure(q: QuestionRow): AnswerPublicStructure {
  const pub = q.publicQuestion;
  const optionTexts =
    pub?.options && pub.options.length > 0 ? pub.options : (q.options ?? []);
  const optionsStructure =
    optionTexts.length > 0
      ? optionsPublicStructureOf(optionTexts)
      : emptyPublicStructure.choice;
  const slots = pub?.matchingSlots ?? [];
  const matchingStructure = pub?.matchingOptions
    ? matchingPublicStructureOf(
        pub.matchingOptions,
        slots.map((slot) => slot.id),
        slots.length > 0
          ? Object.fromEntries(slots.map((slot) => [slot.id, slot.ordinal]))
          : undefined,
      )
    : emptyPublicStructure.matching;
  const orderingStructure = pub?.orderingItems
    ? orderingPublicStructureOf(pub.orderingItems)
    : emptyPublicStructure.ordering;

  return {
    ...emptyPublicStructure,
    choice: optionsStructure,
    multi: optionsStructure,
    matching: matchingStructure,
    ordering: orderingStructure,
  };
}

function resolveStudentAnswerSummary(q: QuestionRow): string {
  const structure = buildQuestionPublicStructure(q);
  let scalarSummary =
    q.answer !== null
      ? (dispatchBehavior(q.answer, "teacher-queue", structure) ?? "").trim()
      : "";
  if (!scalarSummary && q.answer?.kind === "response") {
    const legacyText: unknown = Reflect.get(q.answer, "text");
    if (typeof legacyText === "string") {
      scalarSummary = legacyText.trim();
    }
  }
  const hasInk = q.ink !== null;
  if (scalarSummary && hasInk) return `${scalarSummary}（含手写笔迹）`;
  if (scalarSummary) return scalarSummary;
  if (hasInk) return "（手写笔迹作答）";
  return "";
}

/** 生成带 UTF-8 BOM (`\uFEFF`) 的单卷逐题批改明细 CSV 字符串 */
export function buildSingleAttemptDetailCsv(
  meta: TeacherAttemptDetailData,
): string {
  const headerLine = SINGLE_ATTEMPT_CSV_HEADERS.map((col) =>
    escapeSingleAttemptCsvCell(col),
  ).join(",");

  const dataLines = meta.questions.map((q) => {
    const typeLabel = QUESTION_TYPE_LABELS[q.type] ?? q.type;
    const answerStatus = resolveAnswerStatusLabel(meta, q);
    const { verdictLabel, scoreLabel } = resolveVerdictAndScore(meta, q);
    const answerSummary = resolveStudentAnswerSummary(q);
    const aiHelpLabel = q.hasAiHelp === true ? "是" : "否";
    const comment = q.teacherComment ?? "";

    return [
      escapeSingleAttemptCsvCell(q.no),
      escapeSingleAttemptCsvCell(q.questionId),
      escapeSingleAttemptCsvCell(typeLabel),
      escapeSingleAttemptCsvCell(answerStatus),
      escapeSingleAttemptCsvCell(verdictLabel),
      escapeSingleAttemptCsvCell(scoreLabel),
      escapeSingleAttemptCsvCell(answerSummary),
      escapeSingleAttemptCsvCell(aiHelpLabel),
      escapeSingleAttemptCsvCell(comment),
    ].join(",");
  });

  return "\uFEFF" + [headerLine, ...dataLines].join("\n");
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, "_")
    .replace(/-+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  return cleaned.slice(0, 40) || "attempt";
}

export function buildSingleAttemptCsvFilename(
  meta: TeacherAttemptDetailData,
): string {
  const studentSeg = sanitizeFilenameSegment(meta.studentName);
  const paperTitle =
    meta.assignmentTitle ?? meta.unitTitle ?? meta.courseName ?? "作答明细";
  const titleSeg = sanitizeFilenameSegment(paperTitle);
  const idSeg = meta.attemptId.slice(0, 8);
  return `ownclass-attempt-${studentSeg}-${titleSeg}-${idSeg}.csv`;
}

function defaultSaveBlobAs(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export function downloadSingleAttemptDetailCsv(
  meta: TeacherAttemptDetailData,
  saveBlobAs: (blob: Blob, filename: string) => void = defaultSaveBlobAs,
): { readonly csv: string; readonly filename: string } {
  const csv = buildSingleAttemptDetailCsv(meta);
  const filename = buildSingleAttemptCsvFilename(meta);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  saveBlobAs(blob, filename);
  return { csv, filename };
}
