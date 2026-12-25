import { scratchEvidenceSchema, submittedInkStateSchema } from "./historical-learning-evidence.ts";
import { z } from "zod";
import { attemptQuestionPublicSchema, studentFlagSchema, teacherMarkSchema } from "./attempt.ts";
import { wrongScopeSchema } from "./wrong-practice.ts";
import { attemptSourceSchema, attemptStatusSchema } from "./attempt-summary.ts";
import {
  attemptTimeSchema,
  responseTimeSchema,
} from "./attempt-time-ledger.ts";
import {
  questionAnswersSchema,
  questionSchema,
  questionTypeSchema,
} from "./content.ts";
import { studentAnswerSchema } from "./grading.ts";
import { notePhaseSchema } from "./note.ts";
import { attemptResultCountsSchema } from "./result-counts.ts";
import { reviewEvidenceMetadataSchema } from "./review-facts.ts";
import { rubricReviewSchema } from "./rubric.ts";
import { gradingPolicySchema, selfReviewRecordSchema } from "./self-review.ts";

/**
 * 教师端作答数据页契约（T3.1，依据 Phase3 清单 D5–D8）：
 * GET /api/teacher/attempts 作答卡片列表（三视图/来源筛选共用一套查询）
 * 与 GET /api/teacher/attempts/:id 作答详情（D5：draft 亦可用）。
 * T3.2b 增补（D3/D4）：POST /api/teacher/responses/:id/mark 批注与
 * GET /api/teacher/pending-marks 待批队列。
 * T3.4 增补（D13）：GET /api/teacher/export/csv 的查询参数（文件直出，
 * 响应头与 CSV 内容口径见服务端 export-csv）。
 * 依据：docs/archive/Phase3任务清单.md §2 D5（草稿可见）、D6（三视图与来源筛选）、
 * D7（详情逐题字段）、D8（入口衔接）、D3（批注语义）、D4（待批队列口径）；
 * 全局约定见 docs/开发任务清单.md §0.3。
 *
 * 约定（与 assignment.ts / attempt.ts 一致）：
 * - 本文件只定义查询参数与 data 部分；响应壳统一由 index.ts 描述，
 *   此处仅用局部 helper 具体化成功壳（避免循环依赖）；
 * - 时间一律 UTC ISO 字符串（带 Z 后缀；前端本地时间提交前转 UTC）；
 * - 教师端不受 AGENTS.md 第 3 条泄露约束，但 **draft 详情整卷不下发
 *   参考答案与详解**（D7：draft 无快照，且未交卷不展示答案对比）。
 */

/** 在本文件内把成功响应壳的 data 具体化（不从 index.ts 导入，避免循环依赖） */
function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

/** 分页 limit：默认 50，最小 1，最大 200（D6） */
const TEACHER_ATTEMPT_PAGE_MAX = 200;

const kernelIdField = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);

const teacherResponseEditSchema = z.strictObject({
  attemptId: z.uuid().describe("进行中的练习 ID"),
  questionId: z.string().min(1).describe("DSL 题号"),
  expectedAnswerRevision: z
    .number()
    .int()
    .nonnegative()
    .describe("查询作答行返回的 answerRevision"),
  reason: z.string().trim().min(1).max(1000).describe("修正原因，写入审计"),
});

const teacherResponseSnapshotEditSchema =
  teacherResponseEditSchema.extend({
    snapshot: questionSchema.describe("同题型的完整替换快照"),
  });

const teacherResponseAnswerEditSchema = teacherResponseEditSchema.extend(
  {
    answer: studentAnswerSchema.describe("对应题型的完整答案"),
  },
);

type TeacherResponseEdit =
  | z.infer<typeof teacherResponseSnapshotEditSchema>
  | z.infer<typeof teacherResponseAnswerEditSchema>;

/**
 * GET /api/teacher/attempts 查询参数（全部可选，可任意组合）：
 * - studentId / courseId / assignmentId：按学生、课程（assignment 来源取作业
 *   所属课程，course 来源即练习课程）、作业过滤；
 * - unitId：课程练习单元（DSL id，非 UUID）——assignment 来源的 attempt 不带
 *   单单元（多单元题目集合在 assignment_units），故本筛选只命中 course 来源；
 * - sourceType / status：来源类型与作答状态（draft=进行中，D5）；
 * - from / to：时间范围（UTC ISO，带 Z 后缀）——按「最近活动时间」
 *   （submittedAt ?? startedAt）过滤，与列表排序同一时间轴；
 * - limit / offset：分页（limit 默认 50、1–200；offset 默认 0）。
 * 查询参数为字符串，数值字段用 coerce 解析（"50" → 50）。
 */
export const teacherAttemptListQuerySchema = z.object({
  studentId: z.uuid("studentId 必须是 UUID 格式").optional(),
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  assignmentId: z.uuid("assignmentId 必须是 UUID 格式").optional(),
  unitId: z.string().min(1, "unitId 不能为空").optional(),
  sourceType: attemptSourceSchema.optional(),
  status: attemptStatusSchema.optional(),
  from: z.iso.datetime({ offset: false }).optional(),
  to: z.iso.datetime({ offset: false }).optional(),
  startedFrom: z.iso.datetime({ offset: false }).optional(),
  startedTo: z.iso.datetime({ offset: false }).optional(),
  limit: z.coerce
    .number()
    .int("limit 必须是整数")
    .min(1, "limit 最小为 1")
    .max(TEACHER_ATTEMPT_PAGE_MAX, `limit 最大为 ${TEACHER_ATTEMPT_PAGE_MAX}`)
    .default(50),
  offset: z.coerce
    .number()
    .int("offset 必须是整数")
    .min(0, "offset 最小为 0")
    .default(0),
});

/**
 * 来源上下文（列表卡片与详情头共用）：
 * - assignment 来源：assignmentId / assignmentTitle 非空（标题为布置时快照），
 *   courseId / courseName 取作业所属课程（未挂课程为 null）；展示「作业标题」
 *   （挂课程时配课程名）；unitId / unitTitle 为 null（多单元题目集合在
 *   assignment_units），attemptNo 缺省 1、显式重做开新卷后递增（hall-15313）；
 * - course 来源：courseId / courseName / unitId / unitTitle 非空、attemptNo
 *   从 1 递增；展示「单元标题 · 第 n 次」；assignmentId / assignmentTitle 为 null；
 * - wrong / lesson 来源（枚举随 attemptSourceSchema，2026-10）：wrong 三组键全
 *   null（展示「错题重练 · 第 n 次」由前端拼）；lesson 不挂作业（assignmentId /
 *   assignmentTitle 恒 null），unitId/unitTitle 为嵌入单元快照值——展示文案由
 *   讲练一体后续任务对齐（本契约先保证枚举联动，形态字段已可表达）。
 */
export const teacherAttemptSourceSchema = z.object({
  sourceType: attemptSourceSchema,
  /** 所属课程 id：course 来源即练习课程；assignment 来源取作业所属课程（可空） */
  courseId: z.uuid().nullable(),
  /** 课程名（当前值）；无课程为 null */
  courseName: z.string().min(1).nullable(),
  /** 作业 id（assignments.id）；course 来源为 null */
  assignmentId: z.uuid().nullable(),
  /** 作业标题（布置时快照，不随单元改名联动）；course 来源为 null */
  assignmentTitle: z.string().min(1).nullable(),
  /** 课程练习目标单元 id（来自 DSL）；assignment 来源为 null */
  unitId: z.string().min(1).nullable(),
  /** 单元标题（当前值；course 来源展示「单元标题 · 第 n 次」）；assignment 来源为 null */
  unitTitle: z.string().min(1).nullable(),
  /** 第几次作答（course 来源从 1 递增；assignment 来源缺省 1、显式重做后递增，hall-15313） */
  attemptNo: z.number().int().min(1),
  /**
   * 错题重练范围（2026-10-25 #6980-2）：wrong 来源携带——服务端 sourceOf
   * 计算 label（建卷存的快照）/题数/来源单元分布，前端标题单源
   * wrongAttemptTitleOf 消费；其余来源缺省（旧载荷兼容）。
   */
  wrongScope: wrongScopeSchema.nullable().optional(),
});

// 教师批改标记 teacherMarkSchema 定义在 attempt.ts（T3.5/D9 起学生端结果视图
// 复用同一份，避免循环导入——见该处注释）；本文件经顶部 import 引用。
/**
 * 列表的单张作答卡片（平铺；按最近活动时间倒序）。
 * 待批数口径（D4 共享谓词，T3.2a 起）：已交卷 responses 中
 * `finalCorrect IS NULL` 的题数（未交卷不构成待批；含只写笔迹未填最终答案的
 * 手写题；2026-10 扩展：lesson 单题提交与 M2 起 v1 新协议逐题提交会写行级
 * submittedAt，进行中卷的已提交行也计数——卡片列表只发非 draft 卷，行为不变）。
 * 「待批数 = 0 ⇔ status = graded」只对**已收尾卷**（非 draft）成立。
 */
export const teacherAttemptCardSchema = teacherAttemptSourceSchema.extend({
  /** Native workspace navigation; attemptId remains the legacy public record key. */
  runId: kernelIdField.optional(),
  resultCounts: attemptResultCountsSchema.nullable().optional(),
  /** attempts.id（crypto.randomUUID） */
  attemptId: z.uuid(),
  /** 作答学生 id */
  studentId: z.uuid(),
  /** 学生姓名（students.displayName 当前值） */
  studentName: z.string().min(1),
  /** attempt 的单元数（course 来源恒 1；assignment 来源 = assignment_units 行数） */
  unitCount: z.number().int().min(0),
  /** 题数（draft = 当前 live 题数；已交卷 = responses 冻结行数） */
  questionCount: z.number().int().min(0),
  status: attemptStatusSchema,
  /** 自动判分得分（0–100；无可判分或未交卷为 null） */
  scoreAuto: z.number().int().min(0).max(100).nullable(),
  /** 最终得分（D2/D3：交卷全部判定完成即写入；未批为 null；展示口径：scoreFinal ?? scoreAuto） */
  scoreFinal: z.number().int().min(0).max(100).nullable(),
  /** 待批数（口径见本 schema 头注释） */
  pendingCount: z.number().int().min(0),
  /**
   * 行级已提交数（T-PR4）：进行中（draft）卷已逐题提交的行数——学生主页作答
   * 记录区「已提交 n / 共 m」用；非 draft 卷收敛为冻结行数（与
   * practiceSubmittedCounts 同一实现）。
   */
  submittedCount: z.number().int().min(0).optional(),
  /** 开始作答时间：UTC ISO */
  startedAt: z.string().min(1),
  /** 交卷时间：UTC ISO；未交为 null（D5：draft 也出现在列表，前端标「进行中」） */
  submittedAt: z.string().nullable(),
  /** 有效作答用时（秒；服务端按事件计算，未计算为 null） */
  time: attemptTimeSchema.optional(),
  activeSec: z.number().int().min(0).nullable(),
});

/** GET /api/teacher/attempts 响应 data（按最近活动时间 submittedAt ?? startedAt 倒序） */
export const teacherAttemptListDataSchema = z.object({
  attempts: z.array(teacherAttemptCardSchema),
  /** 筛选后的总条数（分页前；offset 越界时 attempts 为空但 total 照常） */
  total: z.number().int().min(0),
});

/**
 * 详情逐题的手写信息：按 ink 表 (attemptId, questionId) 关联取得
 * （D7：**不读 responses.inkId**——该列从未写入；draft 期也可能有笔迹无
 * responses 行）。无 ink 行（非手写题 / 未书写）为 null。
 */
export const teacherAttemptInkSchema = z.object({
  /** ink.id（教师端 PNG/回放接口的定位 id） */
  inkId: z.uuid(),
  /** 快照 PNG 地址（相对路径，GET /api/teacher/ink/{inkId}.png） */
  pngUrl: z.string().min(1),
  /** 是否有笔画（ink.strokeCount > 0；只写笔迹未填最终答案的题也为 true） */
  hasStrokes: z.boolean(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  documentUrl: z.string().optional(),
});

/**
 * 详情的逐题行（D7 全字段）：
 * - 题干：已交卷取 questionSnapshotJson 快照原文（含 [[答案]] 标记，教师端允许）；
 *   draft 取当前库题目并经 studentStemMd 投影（与学生草稿视图同源——不随
 *   详情下发参考答案，题干标记里的答案与 [x] 正确项同样不外露，D7）；
 * - answer：学生答案（StudentAnswer 原样 JSON；未作为 null）；
 * - autoCorrect / finalCorrect / teacherMark / teacherComment：均 nullable，
 *   draft 整卷为 null（未交卷无判定，判定列显示「未交卷」，D5）；
 * - answers / solutionMd：**仅已交卷 attempt 下发**（draft 详情整卷缺省不发，
 *   optional + nullable：题目本身无标准答案 / 未提供详解时为 null）。
 */
/** 服务端权威计算的逐题批改结论标签与配分（消除前端算分与量表阈值裁决） */
export const teacherQuestionVerdictLabelSchema = z.enum([
  "未交卷",
  "未作答",
  "已判对",
  "已判错",
  "部分得分",
  "待自评",
  "待人工批改",
]);
export type TeacherQuestionVerdictLabel = z.infer<
  typeof teacherQuestionVerdictLabelSchema
>;

export const teacherQuestionAuthoritativeScoreSchema = z
  .object({
    earned: z.number().int().min(0).nullable(),
    max: z.number().int().positive(),
    verdictLabel: teacherQuestionVerdictLabelSchema,
  })
  .strict();
export type TeacherQuestionAuthoritativeScore = z.infer<
  typeof teacherQuestionAuthoritativeScoreSchema
>;

export const teacherAttemptDetailQuestionSchema = reviewEvidenceMetadataSchema
  .pick({ hasScratch: true, materialIds: true, memoSequences: true })
  .extend({
    hasAiHelp: z.boolean().optional(),
    rubricReview: rubricReviewSchema.nullable().optional(),
    authoritativeScore: teacherQuestionAuthoritativeScoreSchema.optional(),
    settlementSeq: z.number().int().positive().nullable().optional(),
    /** 题目 id（来自 DSL） */
    questionId: z.string().min(1),
    /**
     * responses.id（POST /responses/:id/mark 的定位 id，D3 详情页内联批改用）：
     * 仅已交卷 attempt 的逐题行携带（冻结 responses 行的 id）；draft 逐题来自
     * 当前库题目、可能尚无 responses 行，恒 null（draft 本就不可批注）。
     */
    responseId: z.uuid().nullable(),
    /** 只读题面始终用公开冻结投影，与批注 responseId 的可空语义独立。 */
    publicQuestion: attemptQuestionPublicSchema.optional(),
    frozenSourceRevision: z.string().optional(),
    /** 全卷连续题号（1 起 = attempt 单元顺序 × 单元内题序） */
    no: z.number().int().min(1),
    /** 所在单元 id */
    unitId: z.string().min(1),
    /** 所在单元节标题（当前值；含软删单元——attempt 数据不随单元软删消失，D16） */
    unitTitle: z.string().min(1),
    /** 题型（快照或当前库值） */
    type: questionTypeSchema,
    /** 难度 1–5 */
    difficulty: z.number().int().min(1).max(5),
    /** 考点名列表（快照或当前关联值） */
    knowledge: z.array(z.string().min(1)),
    /** 题干 Markdown（口径见本 schema 头注释） */
    stemMd: z.string(),
    /** 选项纯文本（仅 choice/multi 快照携带） */
    options: z.array(z.string()).optional(),
    /** 学生答案（未作为 null） */
    answer: studentAnswerSchema.nullable(),
    /** 自动判定（true/false）；不能自动判定为 null；draft 为 null */
    autoCorrect: z.boolean().nullable(),
    /** 最终判定（teacherMark ?? autoCorrect 持久化口径，T3.2 启用）；draft 为 null。
     *  QM-12：展示口径的有效判定 = 教师判 > 自评 > 自动（effectiveVerdictOf 同序，
     *  自评行 finalCorrect 恒 null——不据此判断「待批」，见 selfReview/gradingPolicy） */
    finalCorrect: z.boolean().nullable(),
    /** 是否有实际作答内容（#6980-3）：false 的判错行在教师作答详情灰显「未做」 */
    answered: z.boolean(),
    /** 做题时学生自标「不会」（#6980-4）：unsure / null，详情卡片灰显提示 */
    studentFlag: studentFlagSchema.nullable(),
    /** 教师批改标记（D3；本阶段恒 null） */
    teacherMark: teacherMarkSchema.nullable(),
    /** 教师评语（T3.2；未评为 null） */
    teacherComment: z.string().nullable(),
    /**
     * 学生自评记录（QM-12，TT-09c）：reference_self 行的自评事实（未评/已撤回/
     * 非自评行为 null）。教师优先——teacherMark 非空时本记录保留但展示以教师
     * 判定为准（清除后自评恢复生效）。draft 缺省不发（未交卷无自评）。
     */
    selfReview: selfReviewRecordSchema.nullable().optional(),
    /** 行判分策略（QM-12：待自评/待批的行级判别依据）；draft 缺省不发 */
    gradingPolicy: gradingPolicySchema.nullable().optional(),
    /** 每题有效用时（秒；未计算为 null） */
    activeSec: z.number().int().min(0).nullable(),
    time: responseTimeSchema.optional(),
    /** 已解锁提示数 */
    hintsUsed: z.number().int().min(0),
    /** 答案保存（改答案）次数 */
    changeCount: z.number().int().min(0).nullable(),
    /** 手写信息（口径见 teacherAttemptInkSchema 注释）；无笔迹为 null */
    ink: teacherAttemptInkSchema.nullable(),
    inkState: submittedInkStateSchema.optional(),
    scratchEvidence: scratchEvidenceSchema.optional(),
    /** 参考答案（快照 QuestionAnswers；仅已交卷下发——draft 缺省不发；无标准答案为 null） */
    answers: questionAnswersSchema.nullable().optional(),
    /** 详解（仅已交卷下发——draft 缺省不发；未提供为 null） */
    solutionMd: z.string().nullable().optional(),
  });

/**
 * GET /api/teacher/attempts/:id 响应 data（D7；draft 亦可用，D5）。
 * 对/错计数用有效判定口径 `教师判 > 自评 > 自动`（QM-12 统一有效判定投影，
 * 与学生结果视图/错题本/学情同一出处）；待批数与待自评数分开计数（QM-12
 * 细项2：两队列口径清晰）；draft 全 0（未交卷）。
 */
export const teacherAttemptDetailDataSchema = teacherAttemptSourceSchema.extend(
  {
    /** Native workspace run identifier; present on Kernel-backed attempts. */
    runId: kernelIdField.optional(),
    resultCounts: attemptResultCountsSchema.nullable().optional(),
    /** attempts.id */
    attemptId: z.uuid(),
    studentId: z.uuid(),
    studentName: z.string().min(1),
    status: attemptStatusSchema,
    scoreAuto: z.number().int().min(0).max(100).nullable(),
    scoreFinal: z.number().int().min(0).max(100).nullable(),
    /** 判对题数（有效判定 = true：教师判 > 自评 > 自动） */
    correctCount: z.number().int().min(0),
    /** 判错题数（effectiveCorrect = false 且（有实际作答或人工显式判定）） */
    wrongCount: z.number().int().min(0),
    /** 未做题数（#6980-3）：判错但无实际作答且无人工显式判定——详情灰显「未做」 */
    notDoneCount: z.number().int().min(0),
    /** 待教师批改数（D4 共享谓词——与列表卡片/矩阵同一口径；不含待自评行） */
    pendingCount: z.number().int().min(0),
    /** 待自评数（QM-12：reference_self 且教师未判且学生未自评的已交行；
     *  与 pendingCount 互斥分列——待自评不进教师批改队列。draft 恒 0） */
    selfReviewPendingCount: z.number().int().min(0).optional(),
    startedAt: z.string().min(1),
    submittedAt: z.string().nullable(),
    time: attemptTimeSchema.optional(),
    activeSec: z.number().int().min(0).nullable(),
    /** 逐题列表（全卷连续题号编排；draft 与已交卷的来源差异见逐题 schema 注释） */
    questions: z.array(teacherAttemptDetailQuestionSchema),
  },
);

// ---------- 错误码 ----------

/**
 * 教师端作答数据错误码（UPPER_SNAKE_CODE 固定子集）：
 * - ATTEMPT_NOT_FOUND：attempt 不存在或非本教师学生的作答（404，不暴露存在性，
 *   T2B 域隔离口径）；
 * - UNAUTHORIZED / VALIDATION_ERROR：与 auth 模块同义（401 / 400）。
 */
export const teacherAttemptErrorCodeSchema = z.enum([
  "ATTEMPT_NOT_FOUND",
  "UNAUTHORIZED",
  "VALIDATION_ERROR",
]);

// ---------- T3.2b 批注与待批队列（D3/D4） ----------

/** 教师评语长度上限（D3：契约层校验，超出 400 VALIDATION_ERROR） */
export const TEACHER_COMMENT_MAX = 2000;

/**
 * POST /api/teacher/responses/:id/mark 请求体（D3）：判定与评语两字段一次提交
 * （UI 上一起保存），两个字段**都必须显式携带**（值可为 null）：
 * - mark：'correct' | 'wrong' | null——null 清除教师判定（finalCorrect 回落
 *   autoCorrect）；
 * - comment：string | null——先按原始长度校验 ≤2000（超出 400），再 trim 归一化：
 *   去首尾空白后空串按 null（清除评语），其余存 trim 后文本。服务层收到的一定是
 *   归一化结果，不再二次处理。
 * 允许对任何**已交卷**的题批注/改判（含自动判过的题）；draft attempt → 409
 * NOT_SUBMITTED；非本人教师 → 404 RESPONSE_NOT_FOUND（见 teacherMarkErrorCodeSchema）。
 */
export const markRequestSchema = z.object({
  mark: teacherMarkSchema.nullable(),
  comment: z
    .string({ message: "comment 必须是字符串" })
    .max(TEACHER_COMMENT_MAX, `评语最长 ${TEACHER_COMMENT_MAX} 字`)
    .nullable()
    .transform((value) => {
      const trimmed = value === null ? null : value.trim();
      return trimmed === "" || trimmed === null ? null : trimmed;
    }),
});

/**
 * POST /api/teacher/responses/:id/mark 响应 data：批注写回后的最新状态
 * （事务内落库后回读）。已收尾且无教师待批则返回 graded 和 scoreFinal；
 * 尚有教师待批则返回 submitted 和 null。pendingCount 为该 attempt
 * 剩余待批数（D4 共享谓词口径），前端据此更新批改进度 x/y。
 */
export const markResponseDataSchema = z.object({
  /** responses.id（批注定位的题） */
  responseId: z.uuid(),
  /** 题目 id（来自 DSL） */
  questionId: z.string().min(1),
  /** 所属 attempt */
  attemptId: z.uuid(),
  /** 批注后的教师判定（mark=null 即已清除） */
  teacherMark: teacherMarkSchema.nullable(),
  /** 批注后的评语（契约已归一化：trim 后空串为 null） */
  teacherComment: z.string().nullable(),
  /** 本题最终判定（持久化口径 teacherMark ?? autoCorrect 的写回结果） */
  finalCorrect: z.boolean().nullable(),
  /** 批注后整卷状态（批注只发生在已交卷 attempt，draft 不可达） */
  attemptStatus: z.enum(["submitted", "graded"]),
  /** 批注后整卷最终得分（D2：round(对÷全部×100)；仍有待批为 null） */
  scoreFinal: z.number().int().min(0).max(100).nullable(),
  /** 该 attempt 剩余待批数（D4 共享谓词） */
  pendingCount: z.number().int().min(0),
});

/**
 * GET /api/teacher/pending-marks 查询参数（全部可选，可任意组合；D4）：
 * courseId / assignmentId / studentId 按课程（assignment 来源取作业所属课程）、
 * 作业、学生过滤。教师域过滤恒生效（乙只见自己的学生），排序恒 submittedAt
 * 升序（先交先批），无分页（单教师待批队列规模有限，连续批改一次取全量）。
 */
export const pendingMarkListQuerySchema = z.object({
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  assignmentId: z.uuid("assignmentId 必须是 UUID 格式").optional(),
  studentId: z.uuid("studentId 必须是 UUID 格式").optional(),
});

/**
 * 待批队列的单题卡片（D4 口径 ≡ 已交卷 attempt 中 finalCorrect IS NULL 的
 * responses；含只写笔迹未填最终答案的手写题）。教师端不受泄露约束——题干取
 * questionSnapshotJson 快照原文（含 [[答案]] 标记），参考答案照常下发（批改要用）。
 * 学生最终答案序列化为人类可读文本 answerText（多选按序字母、多空按序拼接、
 * 手写题为最终答案原文；未作为 null——与 D13 CSV 序列化同一口径）。
 */
export const pendingMarkCardSchema = teacherAttemptSourceSchema.extend({
  /** Stable slot-pending identifier (`${deliveryId}:${slotId}`) */
  id: z.string().min(1).optional(),
  /** responses.id（兼容展示主键） */
  responseId: z.uuid(),
  /** 所属 attempt */
  attemptId: z.uuid(),
  /** Kernel run identifier used by `record_verdict` */
  runId: kernelIdField,
  /** 题目 id（来自 DSL） */
  questionId: z.string().min(1),
  /** Kernel node identifier */
  nodeId: kernelIdField,
  /** Kernel delivery identifier */
  deliveryId: kernelIdField,
  /** Kernel slot identifier */
  slotId: kernelIdField,
  /** Kernel slot verdict target unitId (`auto_${slotId}`) without overwriting source.unitId */
  targetUnitId: z.string().min(1),
  /** 当前交付的批改版本。旧卡片缺少版本时应刷新后再批改。 */
  latestCasRevision: z.number().int().nonnegative().optional(),
  /** 作答学生 id */
  studentId: z.uuid(),
  /** 学生姓名（students.displayName 当前值） */
  studentName: z.string().min(1),
  /** 题型（快照） */
  type: questionTypeSchema,
  /** 难度 1–5（快照） */
  difficulty: z.number().int().min(1).max(5),
  /** 考点名列表（快照） */
  knowledge: z.array(z.string().min(1)),
  /** 题干 Markdown（快照原文，含 [[答案]] 标记） */
  stemMd: z.string(),
  /** 选项纯文本（仅 choice/multi 快照携带） */
  options: z.array(z.string()).optional(),
  /** 参考答案（快照 QuestionAnswers；题目无标准答案为 null） */
  answers: questionAnswersSchema.nullable(),
  /** 学生最终答案（人类可读序列化；未作为 null） */
  answerText: z.string().nullable(),
  /** 手写信息（ink 表 (attemptId, questionId) 关联，D7 同口径）；无笔迹为 null */
  ink: teacherAttemptInkSchema.nullable(),
  /** 是否存在交卷封存演算纸 */
  hasScratch: z.boolean().optional(),
  /** 交卷封存演算纸证据 */
  scratchEvidence: scratchEvidenceSchema.optional(),
  time: responseTimeSchema.optional(),
  /** 每题有效用时（秒；未计算为 null） */
  activeSec: z.number().int().min(0).nullable(),
  /** 已解锁提示数 */
  hintsUsed: z.number().int().min(0),
  /** 答案保存（改答案）次数 */
  changeCount: z.number().int().min(0).nullable(),
  /** 交卷时间：UTC ISO（待批题必属已交卷 attempt，恒非空） */
  submittedAt: z.string().min(1),
});

/** GET /api/teacher/pending-marks 响应 data（submittedAt 升序，先交先批） */
export const pendingMarkListDataSchema = z.object({
  marks: z.array(pendingMarkCardSchema),
});

// ---------- T3.4 CSV 导出（D13） ----------

/**
 * GET /api/teacher/export/csv 查询参数（全部可选，可任意组合；D13）：
 * - studentId / courseId / assignmentId：按学生、课程（assignment 来源取作业
 *   所属课程，course 来源即练习课程）、作业过滤——语义与 teacherAttemptListQuerySchema
 *   同口径（不含 unitId/status：导出恒为已交卷 attempt 的逐题行，status 筛选无意义）；
 * - sourceType：来源类型（assignment / course）；
 * - from / to：时间范围（UTC ISO，带 Z 后缀）——与列表同一「最近活动时间」
 *   （submittedAt ?? startedAt）时间轴过滤（已交卷 attempt 即 submittedAt）。
 * 导出为文件直出（text/csv + UTF-8 BOM，非 { ok, data } 统一壳），无分页。
 */
export const exportCsvQuerySchema = z.object({
  studentId: z.uuid("studentId 必须是 UUID 格式").optional(),
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  assignmentId: z.uuid("assignmentId 必须是 UUID 格式").optional(),
  sourceType: attemptSourceSchema.optional(),
  from: z.iso.datetime({ offset: false }).optional(),
  to: z.iso.datetime({ offset: false }).optional(),
});

// ---------- 做题复现（hall-15077） ----------

/**
 * GET /api/teacher/attempts/:id/replay 响应 data——做题复现：把一次作答的原始
 * 行为事实按时间轴交给前端重放（教师端只读投影，不新增持久化面；学习包导出
 * D13 红线不动）。载荷全部为元信息（事件契约同款红线：不含题目侧内容；题干/
 * 答案由既有详情接口下发）。前向兼容：事件类型放开为 string、payload 透传——
 * 采集侧新增事件无需改本接口，未知类型由前端忽略。
 *
 * 时间口径：events 用客户端毫秒（clientTs）；草稿/手写/逐题提交是服务端时钟
 * ISO——两类时钟不同源（§2.6-3），window 为全部来源换算后的联合窗口，前端
 * 重放按换算时刻定位并对窗口两端钳制（见 web replay-model）。
 */

/** 复现事件条目：events 表行投影（payloadJson 已解析；未知键原样保留） */
const teacherAttemptReplayEventSchema = z.object({
  /** 事件类型（learning-event 契约枚举之一；放开为 string 做前向兼容） */
  type: z.string().min(1),
  /** 客户端事件时间（epoch ms） */
  clientTs: z.number().int().positive(),
  /** 服务端接收时间（UTC ISO） */
  serverTs: z.iso.datetime({ offset: false }),
  /** 题目 id；无题目语义的事件为 null */
  questionId: z.string().min(1).nullable(),
  /** 载荷（元信息；透传） */
  payload: z.record(z.string(), z.unknown()),
});

/** 草稿版本定位点：时间轴上「草稿第 N 版」（元信息，不含正文） */
const teacherAttemptReplayNoteVersionSchema = z.object({
  questionId: z.string().min(1),
  /** note_versions.revision（1 起） */
  revision: z.number().int().min(1),
  /** 服务端确认时间（UTC ISO） */
  savedAt: z.iso.datetime({ offset: false }),
  /** 笔记阶段（scratch / correction / supplement） */
  phase: notePhaseSchema,
});

/** 手写更新点：一次笔迹上传（同题幂等覆盖）在时间轴上的投影 */
const teacherAttemptReplayInkPointSchema = z.object({
  questionId: z.string().min(1),
  /** 上传时间（UTC ISO） */
  updatedAt: z.iso.datetime({ offset: false }),
  strokeCount: z.number().int().min(0),
  revision: z.number().int().min(1),
});

/** 逐题提交点：responses 行的提交时刻（冻结事实） */
const teacherAttemptReplaySubmitPointSchema = z.object({
  questionId: z.string().min(1),
  /** 提交时刻（UTC ISO） */
  submittedAt: z.iso.datetime({ offset: false }),
});

export const teacherAttemptReplayDataSchema = z.object({
  attemptId: z.uuid(),
  /** 整卷交卷时刻（UTC ISO；未交为 null。旧协议卷逐题行不写提交时刻，
   *  交卷时间轴语义由本字段承担；新协议卷与 submitPoints 互补） */
  submittedAt: z.iso.datetime({ offset: false }).nullable(),
  /** 联合时间窗（epoch ms；空卷为 null） */
  windowStartMs: z.number().int().nullable(),
  windowEndMs: z.number().int().nullable(),
  events: z.array(teacherAttemptReplayEventSchema),
  noteVersions: z.array(teacherAttemptReplayNoteVersionSchema),
  inkPoints: z.array(teacherAttemptReplayInkPointSchema),
  submitPoints: z.array(teacherAttemptReplaySubmitPointSchema),
});

type TeacherAttemptReplayEvent = z.infer<
  typeof teacherAttemptReplayEventSchema
>;
type TeacherAttemptReplayNoteVersion = z.infer<
  typeof teacherAttemptReplayNoteVersionSchema
>;
type TeacherAttemptReplayInkPoint = z.infer<
  typeof teacherAttemptReplayInkPointSchema
>;
type TeacherAttemptReplaySubmitPoint = z.infer<
  typeof teacherAttemptReplaySubmitPointSchema
>;
export type TeacherAttemptReplayData = z.infer<
  typeof teacherAttemptReplayDataSchema
>;

// ---------- 具体化的成功壳 ----------

/** 携带教师作答列表的成功响应壳 */
/** 携带教师作答详情的成功响应壳 */
const teacherAttemptDetailOkSchema = apiOkExtend(
  teacherAttemptDetailDataSchema,
);
/** 携带批注结果的成功响应壳（T3.2b） */
/** 携带待批队列的成功响应壳（T3.2b） */

// ---------- 推断类型导出 ----------

export type TeacherAttemptListQuery = z.infer<
  typeof teacherAttemptListQuerySchema
>;
export type TeacherAttemptSource = z.infer<typeof teacherAttemptSourceSchema>;
export type TeacherAttemptCard = z.infer<typeof teacherAttemptCardSchema>;
export type TeacherAttemptListData = z.infer<
  typeof teacherAttemptListDataSchema
>;
type TeacherAttemptInkInfo = z.infer<typeof teacherAttemptInkSchema>;
type TeacherAttemptDetailQuestion = z.infer<
  typeof teacherAttemptDetailQuestionSchema
>;
export type TeacherAttemptDetailData = z.infer<
  typeof teacherAttemptDetailDataSchema
>;
export type MarkRequest = z.output<typeof markRequestSchema>;
export type MarkResponseData = z.infer<typeof markResponseDataSchema>;
export type PendingMarkListQuery = z.infer<typeof pendingMarkListQuerySchema>;
export type PendingMarkCard = z.infer<typeof pendingMarkCardSchema>;
export type PendingMarkListData = z.infer<typeof pendingMarkListDataSchema>;
type ExportCsvQuery = z.infer<typeof exportCsvQuerySchema>;
