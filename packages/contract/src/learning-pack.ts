import { z } from "zod";
import { analyticsLectureReadingMapSchema } from "./analytics-api.ts";
import { attemptSourceSchema, attemptStatusSchema } from "./attempt-summary.ts";
import {
  attemptTimeSchema,
  responseTimeSchema,
} from "./attempt-time-ledger.ts";
import { questionAnswersSchema, questionTypeSchema } from "./content.ts";
import { notePhaseSchema } from "./note.ts";
import {
  gradingPolicySchema,
  selfReviewRecordSchema,
  verdictSourceSchema,
} from "./self-review.ts";

/** AI 学情数据包契约：导出请求参数、错误码与 v1 数据包结构。 */

/** 数据包内容合计大小上限（D18：50 MB；preview 回显 limitBytes 同值） */
export const LEARNING_PACK_MAX_BYTES = 50 * 1024 * 1024;

/** 毫秒精度 UTC ISO（服务端 `new Date().toISOString()` 口径，恒 Z 结尾 + 3 位小数） */
const AS_OF_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const LEARNING_PACK_MAX_STUDENTS = 200;

export const LEARNING_PACK_MAX_LECTURES = 100;

export const LEARNING_PACK_CUSTOM_PROMPT_MAX = 4000;

export const LEARNING_PACK_DAYS_DEFAULT = 30;

export const learningPackGoalSchema = z.enum([
  "diagnose-weakness",
  "lesson-prep",
  "variant-practice",
  "period-summary",
  /** 逐题评析（T6R.16）：v2 专属——请求必须显式携带 packVersion=2 */
  "per-question-review",
]);

export type LearningPackGoal = z.infer<typeof learningPackGoalSchema>;

export const LEARNING_PACK_GOAL_LABELS: Record<LearningPackGoal, string> = {
  "diagnose-weakness": "诊断薄弱点",
  "lesson-prep": "备下节课讲解建议",
  "variant-practice": "生成变式练习",
  "period-summary": "阶段总结（家长沟通）",
  "per-question-review": "逐题评析",
};

const learningPackLecturePickSchema = z.object({
  lectureId: z.uuid("lectureId 必须是 UUID 格式"),
  sectionIndexes: z.array(z.number().int().min(0)).max(200).default([]),
});

const learningPackModulesSchema = z.object({
  lectures: z
    .array(learningPackLecturePickSchema)
    .max(
      LEARNING_PACK_MAX_LECTURES,
      `讲义模块一次最多 ${LEARNING_PACK_MAX_LECTURES} 篇`,
    )
    .default([]),
  questions: z.enum(["stem", "answer", "solution"]).optional(),
  responses: z.boolean().default(false),
  summaries: z.boolean().default(false),
  ink: z.boolean().default(false),
  traces: z.boolean().default(false),
  evidence: z.boolean().default(false),
  evidencePhases: z.array(notePhaseSchema).min(1).max(3).default(["scratch"]),
});

const learningPackScopeSchema = z.object({
  studentIds: z
    .array(z.uuid("studentId 必须是 UUID 格式"))
    .max(
      LEARNING_PACK_MAX_STUDENTS,
      `学生一次最多勾选 ${LEARNING_PACK_MAX_STUDENTS} 名`,
    )
    .optional(),
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  assignmentId: z.uuid("assignmentId 必须是 UUID 格式").optional(),
  days: z
    .union([
      z.number().int("days 必须是整数天数").min(1).max(3650),
      z.literal("all"),
    ])
    .default(LEARNING_PACK_DAYS_DEFAULT),
});

const learningPackPrivacySchema = z.object({
  anonymize: z.boolean().default(true),
});

/**
 * 导出请求（preview 与生成接口共用请求体）：
 * - 至少勾选一个内容模块（讲义/题目/逐题作答/汇总/痕迹任一）；
 * - evidence、goal=per-question-review、非 scratch 的 evidencePhases 均要求显式携带 packVersion=2。
 */
export const learningPackExportRequestSchema = z
  .object({
    packVersion: z.literal(2).optional(),
    scope: learningPackScopeSchema,
    modules: learningPackModulesSchema,
    goal: learningPackGoalSchema,
    privacy: learningPackPrivacySchema.default({ anonymize: true }),
    customPrompt: z
      .string()
      .trim()
      .max(LEARNING_PACK_CUSTOM_PROMPT_MAX)
      .optional(),
    asOf: z
      .string()
      .regex(
        AS_OF_ISO_RE,
        "asOf 必须是毫秒精度 UTC ISO 时间（如 2026-10-07T01:02:03.456Z）",
      )
      .refine(
        (value) => !Number.isNaN(Date.parse(value)),
        "asOf 不是合法的日历时间（月/日/时分秒超出真实历法范围）",
      )
      .optional(),
  })
  .superRefine((request, ctx) => {
    const m = request.modules;
    const hasContentModule =
      m.lectures.length > 0 ||
      m.questions !== undefined ||
      m.responses ||
      m.summaries ||
      m.traces;
    if (!hasContentModule) {
      ctx.addIssue({
        code: "custom",
        path: ["modules"],
        message:
          "至少勾选一个内容模块（讲义 / 题目 / 逐题作答 / 作答汇总 / 学习痕迹；手写 PNG 与证据附件只是附件开关）",
      });
    }
    if (m.evidence) {
      if (request.packVersion !== 2) {
        ctx.addIssue({
          code: "custom",
          path: ["modules", "evidence"],
          message:
            "证据附件（evidence）是 v2 专属模块，勾选时请求必须显式携带 packVersion=2",
        });
      }
      if (!m.responses) {
        ctx.addIssue({
          code: "custom",
          path: ["modules", "evidence"],
          message:
            "证据附件（evidence）挂在逐题作答行上，勾选证据必须同时勾选逐题作答（responses）",
        });
      }
    }
    if (request.goal === "per-question-review" && request.packVersion !== 2) {
      ctx.addIssue({
        code: "custom",
        path: ["goal"],
        message: "逐题评析是 v2 专属任务目标，必须显式携带 packVersion=2",
      });
    }
    if (
      m.evidencePhases.some((phase) => phase !== "scratch") &&
      !(m.evidence && m.responses && request.packVersion === 2)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["modules", "evidencePhases"],
        message:
          "勾选订正/补充阶段需同时勾选证据附件与逐题作答（并显式携带 packVersion=2；evidence 未勾选时 evidencePhases 会被忽略）",
      });
    }
  });

export type LearningPackExportRequest = z.infer<
  typeof learningPackExportRequestSchema
>;

export const learningPackMetaSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().min(1),
  goal: learningPackGoalSchema,
  days: z.union([z.number().int().min(1), z.literal("all")]),
  from: z.string().nullable(),
  to: z.string().min(1),
  anonymized: z.boolean(),
  modules: z.object({
    lectures: z.boolean(),
    questions: z.enum(["stem", "answer", "solution"]).nullable(),
    responses: z.boolean(),
    summaries: z.boolean(),
    ink: z.boolean(),
    traces: z.boolean(),
  }),
  note: z.string().min(1),
});

export const learningPackStudentSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  archived: z.boolean(),
});

const learningPackOutlineItemSchema = z.object({
  level: z.union([z.literal(2), z.literal(3)]),
  text: z.string().min(1),
});

const learningPackLectureSectionSchema = z.object({
  headingIndex: z.number().int().min(0),
  markdown: z.string(),
});

const learningPackLectureSchema = z.object({
  lectureId: z.uuid(),
  title: z.string().min(1),
  outline: z.array(learningPackOutlineItemSchema),
  sections: z.array(learningPackLectureSectionSchema),
});

export const learningPackQuestionSchema = z.object({
  questionId: z.string().min(1),
  unitId: z.string().min(1).nullable(),
  unitTitle: z.string().min(1).nullable(),
  type: questionTypeSchema,
  difficulty: z.number().int().min(1).max(5),
  knowledge: z.array(z.string().min(1)),
  stemMd: z.string(),
  options: z.array(z.string()).optional(),
  answers: questionAnswersSchema.optional(),
  solutionMd: z.string().optional(),
});

export const learningPackContentSchema = z.object({
  lectures: z.array(learningPackLectureSchema).optional(),
  questions: z.array(learningPackQuestionSchema).optional(),
});

export const learningPackResponseSchema = z.object({
  time: responseTimeSchema.optional(),
  attemptId: z.uuid(),
  studentId: z.uuid(),
  questionId: z.string().min(1),
  no: z.number().int().min(1),
  answerText: z.string().nullable(),
  autoCorrect: z.boolean().nullable(),
  finalCorrect: z.boolean().nullable(),
  reviewSource: verdictSourceSchema.optional(),
  teacherMark: z.enum(["correct", "wrong"]).nullable(),
  teacherComment: z.string().nullable(),
  selfReview: selfReviewRecordSchema.nullable().optional(),
  gradingPolicy: gradingPolicySchema.nullable().optional(),
  inkFile: z.string().optional(),
});

const learningPackAttemptSummarySchema = z.object({
  time: attemptTimeSchema.optional(),
  attemptId: z.uuid(),
  studentId: z.uuid(),
  sourceType: attemptSourceSchema,
  assignmentId: z.uuid().nullable(),
  assignmentTitle: z.string().nullable(),
  courseId: z.uuid().nullable(),
  courseName: z.string().nullable(),
  unitId: z.string().min(1).nullable(),
  unitTitle: z.string().min(1).nullable(),
  attemptNo: z.number().int().min(1),
  isFirst: z.boolean(),
  status: attemptStatusSchema,
  startedAt: z.string().min(1),
  submittedAt: z.string().min(1),
  scoreAuto: z.number().int().min(0).max(100).nullable(),
  scoreFinal: z.number().int().min(0).max(100).nullable(),
  questionCount: z.number().int().min(0),
  correctCount: z.number().int().min(0),
  wrongCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  selfJudgedCount: z.number().int().min(0).optional(),
});

export const learningPackAttemptsSectionSchema = z.object({
  responses: z.array(learningPackResponseSchema).optional(),
  summaries: z.array(learningPackAttemptSummarySchema).optional(),
});

export const learningPackQuestionTraceSchema = z.object({
  time: responseTimeSchema.optional(),
  attemptId: z.uuid(),
  studentId: z.uuid(),
  questionId: z.string().min(1),
  activeSec: z.number().int().min(0).nullable(),
  hintsUsed: z.number().int().min(0),
  changeCount: z.number().int().min(0).nullable(),
  timeToFirstHintSec: z.number().min(0).nullable(),
  hintDwellSec: z.number().min(0),
  inkEditCount: z.number().int().min(0),
  fullscreenUsed: z.boolean(),
  offlineShare: z.number().min(0).max(1),
  reviewedSolution: z.boolean().nullable(),
});

const learningPackLectureTraceSchema = z.object({
  studentId: z.uuid(),
  lectureId: z.uuid(),
  title: z.string().min(1),
  map: analyticsLectureReadingMapSchema,
});

export const learningPackTracesSectionSchema = z.object({
  questions: z.array(learningPackQuestionTraceSchema).optional(),
  lectures: z.array(learningPackLectureTraceSchema).optional(),
});

const learningPackStudentSummarySchema = z.object({
  studentId: z.uuid(),
  name: z.string().min(1),
  attemptCount: z.number().int().min(0),
  judgedCount: z.number().int().min(0),
  correctCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  selfJudgedCount: z.number().int().min(0).optional(),
  correctRate: z.number().min(0).max(1).nullable(),
  timeCohorts: z.array(attemptTimeSchema).optional(),
  activeSecTotal: z.number().int().min(0),
  offlineShare: z.number().min(0).max(1),
});

export const learningPackSummarySectionSchema = z.object({
  students: z.array(learningPackStudentSummarySchema),
  overall: z.object({
    studentCount: z.number().int().min(0),
    attemptCount: z.number().int().min(0),
    questionCount: z.number().int().min(0),
    judgedCount: z.number().int().min(0),
    correctCount: z.number().int().min(0),
    pendingCount: z.number().int().min(0),
    selfJudgedCount: z.number().int().min(0).optional(),
    correctRate: z.number().min(0).max(1).nullable(),
    timeCohorts: z.array(attemptTimeSchema).optional(),
    activeSecTotal: z.number().int().min(0),
    offlineShare: z.number().min(0).max(1),
  }),
});

export const learningPackSchema = z.object({
  meta: learningPackMetaSchema,
  students: z.array(learningPackStudentSchema),
  content: learningPackContentSchema.optional(),
  attempts: learningPackAttemptsSectionSchema.optional(),
  traces: learningPackTracesSectionSchema.optional(),
  summary: learningPackSummarySectionSchema.optional(),
});

export type LearningPack = z.infer<typeof learningPackSchema>;

export const learningPackErrorCodeSchema = z.enum([
  "EXPORT_TOO_LARGE",
  "STUDENT_NOT_FOUND",
  "COURSE_NOT_FOUND",
  "ASSIGNMENT_NOT_FOUND",
  "LECTURE_NOT_FOUND",
  "UNAUTHORIZED",
  "VALIDATION_ERROR",
]);

export function learningPackJsonSchema(): Record<string, unknown> {
  return {
    title: "simple-tutor-tool 学情数据包（LearningPack v1）",
    description:
      "AI 学情数据包 pack.json 的权威 JSON Schema，由 packages/contract/src/learning-pack.ts 的 learningPackSchema 经 zod v4 z.toJSONSchema 导出。未勾选的 section 不出现在 pack.json；教师评语为原文（可能含学生真实姓名）；traces 只含派生指标与阅读地图（原始事件不出库）。",
    ...z.toJSONSchema(learningPackSchema),
  };
}
