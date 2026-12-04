import type { LearningPackPreviewData, NotePhase } from "@tutor/contract";

export const STEP_LABELS = [
  "① 范围",
  "② 内容",
  "③ 目标",
  "④ 隐私",
  "⑤ 预览",
] as const;

export const EVIDENCE_THUMB_LIMIT = 60;

export type QuestionLevelValue = "stem" | "answer" | "solution" | null;

export interface EvidencePhaseOption {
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
