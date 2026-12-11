import { teacherAttemptInkSchema } from "./teacher-attempt-api.ts";
import { scratchEvidenceSchema, submittedInkStateSchema } from "./historical-learning-evidence.ts";
import { attemptTimeSchema, responseTimeSchema } from "./attempt-time-ledger.ts";
import { z } from "zod";
import { attemptSourceSchema, attemptStatusSchema } from "./attempt-summary.ts";
import { studentFlagSchema } from "./attempt.ts";
import { questionAnswersSchema, questionTypeSchema } from "./content.ts";
import {
  attemptAnswerProgressSchema,
  attemptResultCountsSchema,
} from "./result-counts.ts";
import { verdictSourceSchema } from "./self-review.ts";
import { teacherAttemptSourceSchema } from "./teacher-attempt-api.ts";

/**
 * 学生端「我的记录」与错题本契约（T3.5 起为权威定义，依据 Phase3 清单 §2
 * D9/D10/D11）：
 * - GET /api/student/records：本人全部作答的时间倒序索引（作业 + 课程练习混排，
 *   每条标来源）+ 筛选 + 分页（D10）；
 * - GET /api/student/wrong-questions：按 (studentId, questionId) 跨全部来源聚合
 *   的错题本（D11）；
 * - GET /api/student/attempts/:id 的结果视图扩展（D9：逐题 teacherMark /
 *   teacherComment / finalCorrect、汇总 scoreFinal / pendingCount）在 attempt.ts
 *   （attemptResultQuestionSchema / attemptScoreSummarySchema），不在本文件。
 *
 * 约定（与 student-course-api.ts / attempt.ts 一致）：
 * - 本文件只定义查询参数与 data 部分；响应壳 { ok, data } 由 index.ts 统一描述，
 *   此处仅用局部 helper 具体化成功壳（避免循环依赖）；
 * - 时间一律 UTC ISO 字符串（带 Z 后缀；from/to 固定使用「最近有效作答」
 *   轴：lastActivityAt / submittedAt / startedAt 的最大值）；
 * - 来源上下文复用教师端的 teacherAttemptSourceSchema（同一概念同一份定义，
 *   AGENTS 第 1 条）：assignment=assignmentTitle（+可选 courseName）、
 *   course=unitTitle + courseName + attemptNo（前端拼「单元标题 · 第 n 次」）；
 * - 错误码：无本模块专属错误码（401 由会话守卫、400 由查询校验统一产生，
 *   两个接口都只读本人数据，不存在 403/404 路径）。
 */

/** 在本文件内把成功响应壳的 data 具体化（不从 index.ts 导入，避免循环依赖） */
function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

// ---------- 我的记录（GET /api/student/records，D10） ----------

/** 分页 limit：默认 50，最小 1，最大 200（D6 同口径） */
const STUDENT_RECORDS_PAGE_MAX = 200;

/**
 * GET /api/student/records 查询参数（全部可选，可任意组合）：
 * - sourceType / courseId / assignmentId：按来源类型、课程（assignment 来源取
 *   作业所属课程，course 来源即练习课程）、作业过滤；
 * - status：作答状态（draft=进行中；失权草稿不出现在任何筛选结果中）；
 * - from / to：时间范围（UTC ISO，带 Z 后缀）——按「最近活动时间」
 *   （lastActivityAt / submittedAt / startedAt 的最大值）过滤，切换开始排序不改变筛选含义；
 * - limit / offset：分页（limit 默认 50、1–200；offset 默认 0）。
 * 查询参数为字符串，数值字段用 coerce 解析（"50" → 50）。
 */
export const studentRecordsSortSchema = z.enum([
  "activity_desc",
  "started_desc",
  "started_asc",
]);
export type StudentRecordsSort = z.infer<typeof studentRecordsSortSchema>;

/** 排序先于分页，缺省最近作答；旧查询兼容。 */
export const studentRecordsQuerySchema = z.object({
  sort: studentRecordsSortSchema.default("activity_desc"),
  sourceType: attemptSourceSchema.optional(),
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  assignmentId: z.uuid("assignmentId 必须是 UUID 格式").optional(),
  status: attemptStatusSchema.optional(),
  from: z.iso.datetime({ offset: false }).optional(),
  to: z.iso.datetime({ offset: false }).optional(),
  limit: z.coerce
    .number()
    .int("limit 必须是整数")
    .min(1, "limit 最小为 1")
    .max(STUDENT_RECORDS_PAGE_MAX, `limit 最大为 ${STUDENT_RECORDS_PAGE_MAX}`)
    .default(50),
  offset: z.coerce
    .number()
    .int("offset 必须是整数")
    .min(0, "offset 最小为 0")
    .default(0),
});

/**
 * 记录索引行（本人每一次作答一条；默认按最近有效作答倒序）：
 * - 得分 score：scoreFinal ?? scoreAuto（D2 展示口径）；draft 或无可判分为 null；
 * - after_due 未公布（answersReleased=false）：score 与 pendingCount 置 null
 *   （前端显示「待公布」，D10）；draft 行恒 answersReleased=true（无结果可公布，
 *   显示「进行中」）；
 * - pendingCount：D4 共享谓词（已交卷 attempt 中 finalCorrect IS NULL 的题数；
 *   draft 恒 0）；
 * - 已交卷记录恒保留（含已移出课程/作业软删后的历史，D7/§5.2）；已失权的
 *   进行中草稿不出现在索引中（可见性口径见服务端 student-records）。
 */
export const studentRecordRowSchema = teacherAttemptSourceSchema.extend({
  /** Native workspace navigation; attemptId remains the legacy public record key. */
  runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  time: attemptTimeSchema.optional(),
  /** 最近有效作答确认时间；旧客户端兼容缺省时回退交卷/开始时间。 */
  lastActivityAt: z.iso.datetime().optional(),
  pendingSelfReviewCount: z.number().int().min(0).nullable().optional(),
  wrongCount: z.number().int().min(0).nullable().optional(),
  unansweredCount: z.number().int().min(0).nullable().optional(),
  /** attempts.id（点击进入 /s/attempts/:attemptId） */
  attemptId: z.uuid(),
  status: attemptStatusSchema,
  /** 得分（0–100 整数百分比；scoreFinal ?? scoreAuto；draft/无可判分/未公布为 null） */
  score: z.number().int().min(0).max(100).nullable(),
  resultCounts: attemptResultCountsSchema.nullable().optional(),
  /** 进行中卷的已做/总题数；仅公开进度，旧响应可缺省。 */
  answerProgress: attemptAnswerProgressSchema.nullable().optional(),
  /** 待批题数（D4 口径；draft 恒 0；after_due 未公布置 null） */
  pendingCount: z.number().int().min(0).nullable(),
  /** 该条结果是否已公布（T2A.8；false = after_due 未到截止，score/pendingCount 已置 null） */
  answersReleased: z.boolean(),
  /** 开始作答时间：UTC ISO */
  startedAt: z.string().min(1),
  /** 交卷时间：UTC ISO；未交为 null（进行中条目「继续作答」） */
  submittedAt: z.string().nullable(),
  /**
   * 逐题已提交行数（M4-D3，v1 新协议卷 only；白名单纯公开进度计数，绝不含
   * 对错/得分/答案）：draft 卷按 responses.submittedAt 行级计数（与题级进度
   * questionProgress 同源），已收尾卷收敛为整卷口径（= practiceQuestionCount）；
   * legacy / lesson 卷缺省 = 前端回落既有呈现。
   */
  practiceSubmittedCount: z.number().int().min(0).optional(),
  settlementCount: z.number().int().nonnegative().optional(),
  /** 本卷题数（M4-D3，与 practiceSubmittedCount 成对出现；N=冻结行数） */
  practiceQuestionCount: z.number().int().min(0).optional(),
});

/** GET /api/student/records 响应 data（按请求顺序；total 为筛选后总条数） */
export const studentRecordsDataSchema = z.object({
  records: z.array(studentRecordRowSchema),
  /** 筛选后的总条数（分页前；失权草稿不计入；offset 越界时 records 为空但 total 照常） */
  total: z.number().int().min(0),
});

// ---------- 错题本（GET /api/student/wrong-questions，D11） ----------

/**
 * GET /api/student/wrong-questions 查询参数：
 * - knowledge：考点筛选，**精确匹配**条目展示的考点名（考点来自最近一次判定
 *   作答的题目快照 knowledge，与展示同源；不匹配的题不返回）；
 * - includeResolved：true 额外列出「曾错、最近一次已做对」的题（默认只显示
 *   最近一次判定仍为错的题）。
 *
 * 2026-10 错题本升级后前端页面统一拉 includeResolved=true 全量形态本地分流
 * （攻克判定改在端上从 rounds 按学生自选标准计算，服务端不下发判定规则），
 * 两个参数保留兼容不删（存量书签/深链与其他消费方照常可用）。
 */
export const wrongQuestionsQuerySchema = z.object({
  knowledge: z.string().trim().min(1, "knowledge 不能为空").optional(),
  includeResolved: z.stringbool().optional(),
});

/**
 * 错题本单轮作答（wrongQuestionCardSchema.rounds 的元素，2026-10 轮次史）：
 * 该题的一次**已判定**作答（已交卷且有效判定非 null——QM-12 起 reference_self
 * 行按学生自评计为已判定轮；未判断轮不出现）。
 * 来源标题为服务端算好的展示串（作业=作业标题；课程练习=「单元标题 · 第 n 次」，
 * 与前端 records-views.recordTitleOf 同口径），无教师侧敏感键。
 */
export const wrongQuestionRoundSchema = z.object({
  /** 历史轮次缺省未记录来源，不能冒充客观判断。 */
  reviewSource: verdictSourceSchema.optional(),
  /** 该轮作答 id（attempts.id） */
  attemptId: z.uuid(),
  /** 该轮作答来源 */
  sourceType: attemptSourceSchema,
  /** 该轮有效判定是否做对（QM-12：教师判 > 自评 > 自动——自评「错」即错轮） */
  correct: z.boolean(),
  /**
   * 该轮是否有实际作答内容（#6980-3，@tutor/grading isUnanswered 口径）：
   * false = 未做轮，不计入 wrongCount、轮次史显示「未做」；攻克标准里
   * 未做轮与做错轮同样打断「连续做对」（correct=false 即打断）。
   */
  answered: z.boolean(),
  /**
   * 做题时学生自标「不会」（#6980-4）：unsure / null。标过不会的轮无论对错、
   * 是否作答，该题都保留在错题本；标过不会的做对轮不算攻克（端上判定）。
   */
  studentFlag: studentFlagSchema.nullable(),
  /** 该轮交卷时间（attempt 的 submittedAt，防御回退 startedAt）：UTC ISO */
  submittedAt: z.string().min(1),
  /** 该轮来源标题（服务端口径：作业=作业标题；课程=「单元标题 · 第 n 次」） */
  sourceTitle: z.string().min(1),
  /**
   * 该轮来源课程 id（与 courseName 同一处计算、同一套取值口径）：course 轮 =
   * 练习课程（attempts.courseId）；assignment 轮 = attempts.courseId，为空回退
   * 作业所属课程（assignments.courseId）；wrong（错题重练）轮恒为 null。
   * 「按课程筛选错题」按「任一轮发生在该课程」计算，即对 rounds 的 courseId
   * 求集合。课程 id 稳定（不随课程改名变化），课程行软删后仍返回原 id。
   */
  courseId: z.uuid().nullable(),
  /** 该轮来源课程名（当前值）；无课程为 null */
  courseName: z.string().min(1).nullable(),
});

/**
 * 错题本条目（聚合键 = (学生, questionId)，跨作业 + 课程练习全部来源）：
 * - 入本条件：任一次**已判定**作答（已交卷且 finalCorrect 非 null；待批不参与）
 *   判错；after_due 未公布作业的作答整体不参与聚合（否则题目出现在错题本就
 *   泄露对错）；
 * - 题目内容（题干/题型/难度/考点/参考答案/详解）取**最近一次判定作答**的
 *   questionSnapshotJson 快照（含 [[答案]] 标记原文——已交卷内容允许下发，
 *   与结果视图同一口径）；快照坏数据的题按缺失计（跳过并留痕）；
 * - answerText：本人最近答案的人类可读序列化（与教师端待批卡片/CSV 同一
 *   serializeStudentAnswer 口径；未作为 null）；
 * - firstCorrect：首次（submittedAt 最早的已判定作答）是否做对；
 * - resolved：最近一次判定是否已做对（服务端口径「做对 1 次即攻克」；2026-10
 *   起攻克判定改由前端从 rounds 按学生自选标准计算，本字段保留兼容）；
 * - 来源上下文与 firstAt/lastAt 均取**最近一次**判定作答所属 attempt；
 * - rounds / wrongCount / correctCount / originUnitId / originUnitTitle：
 *   2026-10 轮次史与归属单元（按练习分组用），详见各字段注释；
 * - pendingCount：该题已交卷、尚未判定（finalCorrect 为 null）的作答轮数——
 *   待批轮不进 rounds（见上），学生「做了 4 次只有 3 轮」的差额即在此；
 *   与 rounds 用同一公布 gate（after_due 未公布的作业作答不计入，防侧漏）。
 */
export const wrongQuestionCardSchema = teacherAttemptSourceSchema.extend({
  /** 题目 id（来自 DSL；聚合键的学生侧另一维） */
  questionId: z.string().min(1),
  /** 题型（快照） */
  type: questionTypeSchema,
  /** 难度 1–5（快照） */
  difficulty: z.number().int().min(1).max(5),
  /** 考点名列表（快照；knowledge 筛选与其同源精确匹配） */
  knowledge: z.array(z.string().min(1)),
  /** 题干 Markdown（快照原文，含 [[答案]] 标记——已交卷允许下发） */
  stemMd: z.string(),
  /** 选项纯文本（仅 choice/multi 快照携带） */
  options: z.array(z.string()).optional(),
  /** 参考答案（快照 QuestionAnswers；题目无标准答案为 null） */
  answers: questionAnswersSchema.nullable(),
  /** 详解（快照；未提供为 null） */
  solutionMd: z.string().nullable(),
  /** 本人最近答案（人类可读序列化；未作为 null） */
  answerText: z.string().nullable(),
  /** 首次已判定作答是否做对（最早一次） */
  firstCorrect: z.boolean(),
  /** 最近一次判定是否已做对（服务端口径；攻克判定 2026-10 起在端上算，保留兼容） */
  resolved: z.boolean(),
  /** 首次判定时间（首次已判定作答的 submittedAt）：UTC ISO */
  firstAt: z.string().min(1),
  /** 最近判定时间（最近已判定作答的 submittedAt）：UTC ISO */
  lastAt: z.string().min(1),
  /**
   * 轮次史：该题全部已判定作答，按时间升序（同刻按 attemptId 升序兜底稳定）。
   * 端上攻克标准（宽松=最后一轮做对；严格=最后两轮连续做对且 ≥2 轮）从本数组
   * 计算——服务端不下发判定规则（学生自选，存本设备 localStorage）。
   */
  rounds: z.array(wrongQuestionRoundSchema),
  /** 已判定作答中「答了且判错」次数（#6980-3：未做轮不计错次；= rounds 中 correct=false 且 answered=true 的数量，省端上重算） */
  wrongCount: z.number().int().min(0),
  /** 已判定作答中判对次数（= rounds 中 correct=true 的数量） */
  correctCount: z.number().int().min(0),
  /**
   * 该题已交卷、待老师判定（responses.finalCorrect 为 null）的作答轮数。
   * 待批轮不进 rounds（入本条件只认已判定作答），本字段补足差额（学生视角
   * 「做了 4 次只有 3 轮」的第 4 轮多半在此）；draft 不计，after_due 未公布
   * 的作业作答与 rounds 用同一公布 gate 排除（出现数字即泄露判定状态，防侧漏）。
   */
  pendingCount: z.number().int().min(0),
  /**
   * 题目**归属单元** id（questions.unitId，题库 home unit；2026-10 按练习分组
   * 的依据——历史合并作业里的错题也按题挂回各自单元）。软删题目行仍在、值照常
   * 返回；题目行万一缺失的防御为 null。注意与上方 unitId（**最近来源上下文**，
   * 仅 course 来源非空）语义区分。
   */
  originUnitId: z.string().min(1).nullable(),
  /** 题目归属单元标题（units 当前值，软删单元标题仍可读；行缺失为 null） */
  originUnitTitle: z.string().min(1).nullable(),
});

/**
 * GET /api/student/wrong-questions 响应 data：按最近判定时间倒序
 * （lastAt 降序，questionId 升序兜底稳定）。无分页（单学生错题规模有限，
 * 与待批队列同口径）。
 */
export const wrongQuestionsDataSchema = z.object({
  questions: z.array(wrongQuestionCardSchema),
});

// ---------- 具体化的成功壳 ----------

/** 携带记录索引的成功响应壳 */
const studentRecordsOkSchema = apiOkExtend(studentRecordsDataSchema);
/** 携带错题本的成功响应壳 */
export const wrongQuestionsOkSchema = apiOkExtend(wrongQuestionsDataSchema);

// ---------- 推断类型导出 ----------

export type StudentRecordsQuery = z.infer<typeof studentRecordsQuerySchema>;
export type StudentRecordRow = z.infer<typeof studentRecordRowSchema>;
export type StudentRecordsData = z.infer<typeof studentRecordsDataSchema>;
export type WrongQuestionsQuery = z.infer<typeof wrongQuestionsQuerySchema>;
type WrongQuestionRound = z.infer<typeof wrongQuestionRoundSchema>;
export type WrongQuestionCard = z.infer<typeof wrongQuestionCardSchema>;
export type WrongQuestionsData = z.infer<typeof wrongQuestionsDataSchema>;

/** A single authorized learner record, including run-scoped question facts. */
export const studentAttemptContextSchema = studentRecordRowSchema.extend({
  lectureId: z.uuid().nullable().optional(),
  time: attemptTimeSchema.optional(),
  questionFacts: z.array(z.object({
    nodeId: z.string(),
    questionId: z.string(),
    questionKey: z.string().min(1).optional(),
    questionRevisionId: z.string(),
    studentFlag: studentFlagSchema.nullable(),
    changeCount: z.number().int().nonnegative().nullable(),
    time: responseTimeSchema.optional(),
    ink: teacherAttemptInkSchema.nullable().optional(),
    inkState: submittedInkStateSchema.optional(),
    scratchEvidence: scratchEvidenceSchema.optional(),
  })).optional(),
});
export type StudentAttemptContext = z.infer<typeof studentAttemptContextSchema>;
