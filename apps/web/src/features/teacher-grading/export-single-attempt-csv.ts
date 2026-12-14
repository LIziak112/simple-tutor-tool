import {
  dispatchBehavior,
  effectiveVerdictOf,
  emptyPublicStructure,
  matchingPublicStructureOf,
  optionsPublicStructureOf,
  orderingPublicStructureOf,
  type TeacherAttemptDetailData,
} from "@tutor/contract";
import { escapeCsvCell } from "@tutor/contract/lite";

export {
  escapeCsvCell,
  escapeCsvCell as escapeSingleAttemptCsvCell,
} from "@tutor/contract/lite";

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
  if (q.authoritativeScore) {
    const { earned, max, verdictLabel } = q.authoritativeScore;
    const scoreLabel =
      verdictLabel === "未交卷"
        ? `—/${max}`
        : earned === null
          ? `待评/${max}`
          : `${earned}/${max}`;
    return { verdictLabel, scoreLabel };
  }

  if (meta.status === "draft" && meta.submittedAt === null) {
    return { verdictLabel: "未交卷", scoreLabel: "—/1" };
  }
  const verdict = effectiveVerdictOf(
    q.finalCorrect ?? q.autoCorrect,
    q.teacherMark,
    q.selfReview ?? null,
  );
  if (!q.answered && q.teacherMark === null && !q.selfReview) {
    return { verdictLabel: "未作答", scoreLabel: "0/1" };
  }
  if (verdict?.value === true) {
    return { verdictLabel: "已判对", scoreLabel: "1/1" };
  }
  if (verdict?.value === false) {
    return { verdictLabel: "已判错", scoreLabel: "0/1" };
  }
  return {
    verdictLabel:
      q.gradingPolicy === "reference_self" ? "待自评" : "待人工批改",
    scoreLabel: "待评/1",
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
    escapeCsvCell(col),
  ).join(",");

  const dataLines = meta.questions.map((q) => {
    const typeLabel = QUESTION_TYPE_LABELS[q.type] ?? q.type;
    const answerStatus = resolveAnswerStatusLabel(meta, q);
    const { verdictLabel, scoreLabel } = resolveVerdictAndScore(meta, q);
    const answerSummary = resolveStudentAnswerSummary(q);
    const aiHelpLabel = q.hasAiHelp === true ? "是" : "否";
    const comment = q.teacherComment ?? "";

    return [
      escapeCsvCell(q.no),
      escapeCsvCell(q.questionId),
      escapeCsvCell(typeLabel),
      escapeCsvCell(answerStatus),
      escapeCsvCell(verdictLabel),
      escapeCsvCell(scoreLabel),
      escapeCsvCell(answerSummary),
      escapeCsvCell(aiHelpLabel),
      escapeCsvCell(comment),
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
