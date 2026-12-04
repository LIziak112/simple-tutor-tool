import type {
  LearningPackGoal,
  LearningPackPreviewData,
  NotePhase,
} from "@tutor/contract";

export const GOAL_OPTIONS: ReadonlyArray<{
  value: LearningPackGoal;
  description: string;
}> = [
  {
    value: "diagnose-weakness",
    description:
      "按考点归纳错误模式，区分「不会」与「失误」，输出按薄弱程度排序的诊断报告与改进点",
  },
  {
    value: "lesson-prep",
    description:
      "针对错误最集中的知识点给出下节课讲解路线（分环节含时长）与课堂检查问题",
  },
  {
    value: "variant-practice",
    description:
      "基于错题生成变式练习，输出内容 DSL v2 文档，可直接回到「导入」流程使用",
  },
  {
    value: "period-summary",
    description:
      "面向家长的阶段性学习总结（教师审阅后转发），用数据说话并给家庭配合建议",
  },
  {
    value: "per-question-review",
    description:
      "逐题核对图片与步骤、指出最早可确定错误、区分事实与假设、给最小提示与验证题（v2：需勾选证据附件）",
  },
];

export const QUESTION_LEVEL_OPTIONS = [
  { value: "none", label: "不包含题目" },
  { value: "stem", label: "仅题干（题干中的答案标记会隐去）" },
  { value: "answer", label: "题干 + 参考答案" },
  { value: "solution", label: "题干 + 参考答案 + 解析" },
] as const;

export const STEP_LABELS = [
  "① 范围",
  "② 内容",
  "③ 目标",
  "④ 隐私",
  "⑤ 预览",
] as const;

const EVIDENCE_THUMB_LIMIT = 60;

export type QuestionLevelValue = "stem" | "answer" | "solution" | null;

interface EvidencePhaseOption {
  readonly phase: NotePhase;
  readonly title: string;
  readonly description: string;
}

export const EVIDENCE_PHASE_ITEMS: readonly EvidencePhaseOption[] = [
  {
    phase: "scratch",
    title: "原稿",
    description: "交卷时的原始草稿证据（默认收录）",
  },
  {
    phase: "correction",
    title: "订正",
    description: "只收录已封存的订正检查点，含学生反思",
  },
  {
    phase: "supplement",
    title: "补充稿",
    description: "找回的补充材料，不能证明交卷前已固定",
  },
];

export function filterWizardStudents<
  T extends { readonly displayName: string; readonly loginName: string },
>(students: readonly T[], rawSearch: string): readonly T[] {
  const query = rawSearch.trim().toLowerCase();
  if (query.length === 0) {
    return students;
  }
  return students.filter(
    (student) =>
      student.displayName.toLowerCase().includes(query) ||
      student.loginName.toLowerCase().includes(query),
  );
}

export function hasContentModuleOf(modules: {
  readonly lectures: number;
  readonly questionLevel: QuestionLevelValue;
  readonly responses: boolean;
  readonly summaries: boolean;
  readonly traces: boolean;
}): boolean {
  return (
    modules.lectures > 0 ||
    modules.questionLevel !== null ||
    modules.responses ||
    modules.summaries ||
    modules.traces
  );
}

export type PreviewEvidenceImage =
  LearningPackPreviewData["evidenceImages"][number];

export function slicePreviewEvidenceImages(
  images: readonly PreviewEvidenceImage[] | undefined,
  limit = EVIDENCE_THUMB_LIMIT,
): {
  readonly shown: readonly PreviewEvidenceImage[];
  readonly hiddenCount: number;
} {
  const all = images ?? [];
  const shown = all.slice(0, limit);
  return {
    shown,
    hiddenCount: all.length - shown.length,
  };
}

export function errorMessageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
