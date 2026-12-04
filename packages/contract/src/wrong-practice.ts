import { z } from "zod";
import {
  practiceWorkflowStartOptionsFields,
  rejectFeedbackModeWithoutVersion,
} from "./practice-workflow.ts";

/** 错题重练组卷范围、标签展示与标题格式化契约。 */

export const wrongPracticeScopeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("group"),
    dimension: z.enum(["unit", "time", "knowledge"]),
    groupTitle: z.string().min(1).max(120),
    courseName: z.string().min(1).max(120).optional(),
  }),
  z.object({
    kind: z.literal("result"),
    sourceTitle: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal("all"),
    courseName: z.string().min(1).max(120).optional(),
  }),
  z.object({
    kind: z.literal("selection"),
    questionCount: z.number().int().min(1),
    courseName: z.string().min(1).max(120).optional(),
  }),
  z.object({
    kind: z.literal("ai"),
    label: z.string().min(1).max(120),
  }),
]);

export type WrongPracticeScope = z.infer<typeof wrongPracticeScopeSchema>;

function withCourse(base: string, courseName: string | undefined): string {
  return courseName !== undefined ? `${base}（${courseName}）` : base;
}

export function wrongScopeLabelOf(scope: WrongPracticeScope): string {
  if (scope.kind === "all") return withCourse("全部错题", scope.courseName);
  if (scope.kind === "group") return scope.groupTitle;
  if (scope.kind === "selection") {
    return withCourse(`手选 ${scope.questionCount} 题`, scope.courseName);
  }
  if (scope.kind === "ai") return scope.label;
  return scope.sourceTitle;
}

export const wrongScopeSchema = z.object({
  label: z.string().min(1).nullable(),
  questionCount: z.number().int().min(0),
  originUnits: z.array(
    z.object({
      title: z.string().min(1),
      count: z.number().int().min(1),
    }),
  ),
});

type WrongScope = z.infer<typeof wrongScopeSchema>;

export function wrongAttemptTitleWithLabel(
  attemptNo: number,
  label: string | null | undefined,
): string {
  const base = `错题重练 · 第 ${attemptNo} 次`;
  return label !== null && label !== undefined ? `${base} · ${label}` : base;
}

export function wrongAttemptTitleOf(scope: {
  attemptNo: number;
  wrongScope: WrongScope | null | undefined;
}): string {
  const base = `错题重练 · 第 ${scope.attemptNo} 次`;
  const s = scope.wrongScope;
  if (!s) return base;
  if (s.label !== null) return `${base} · ${s.label}`;
  const units = s.originUnits.map((u) => `${u.title} ×${u.count}`).join("、");
  return units ? `${base}（来自 ${units}，共 ${s.questionCount} 题）` : base;
}

const rejectInconsistentWrongScope = (
  body: { questionIds: string[]; scope?: WrongPracticeScope | undefined },
  ctx: z.RefinementCtx,
): void => {
  const scope = body.scope;
  if (scope === undefined) return;
  if (scope.kind === "ai") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["scope", "kind"],
      message: "kind=ai 范围仅由学生 MCP 组卷通道产生，页面接口不接受",
    });
    return;
  }
  if (scope.kind === "selection") {
    const uniqueCount = new Set(body.questionIds).size;
    if (scope.questionCount !== uniqueCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope", "questionCount"],
        message: `questionCount 必须等于去重后的题目数（实际 ${uniqueCount}）`,
      });
    }
  }
};

export const wrongPracticeRequestSchema = z
  .object({
    questionIds: z
      .array(z.string().min(1, "题目 id 不能为空"))
      .min(1, "至少选择一道错题"),
    scope: wrongPracticeScopeSchema.optional(),
    ...practiceWorkflowStartOptionsFields,
  })
  .superRefine(rejectFeedbackModeWithoutVersion)
  .superRefine(rejectInconsistentWrongScope);
