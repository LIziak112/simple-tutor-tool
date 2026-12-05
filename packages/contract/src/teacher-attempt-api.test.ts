import { describe, expect, it } from "vitest";
import {
  markRequestSchema,
  pendingMarkCardSchema,
  pendingMarkListQuerySchema,
  TEACHER_COMMENT_MAX,
  teacherAttemptCardSchema,
  teacherAttemptDetailDataSchema,
  teacherAttemptDetailQuestionSchema,
  teacherAttemptErrorCodeSchema,
  teacherAttemptListQuerySchema,
} from "./teacher-attempt-api.ts";
import { teacherMarkErrorCodeSchema } from "./teacher-mark-errors.ts";

/**
 * 教师端作答数据契约测试（T3.1）：查询参数（分页 coerce/边界/默认值）、
 * 来源上下文两种来源的字段形态、D7 逐题字段（draft 不带 answers/solutionMd）、
 * 错误码集合。契约是前后端唯一事实来源，服务端路由测试共用同一份定义。
 */

const UUID = "0199aaaa-1111-4222-8333-444455556666";

/** 合法的课程练习卡片样例（course 来源） */
const courseCardFixture = {
  sourceType: "course",
  courseId: UUID,
  courseName: "初一上",
  assignmentId: null,
  assignmentTitle: null,
  unitId: "有理数课程练习",
  unitTitle: "有理数课程练习",
  attemptNo: 2,
  attemptId: UUID,
  studentId: UUID,
  studentName: "小明",
  unitCount: 1,
  questionCount: 3,
  status: "submitted",
  scoreAuto: 100,
  scoreFinal: null,
  pendingCount: 1,
  startedAt: "2026-09-28T10:00:00.000Z",
  submittedAt: "2026-09-28T10:20:00.000Z",
  activeSec: 600,
};

describe("teacherAttemptListQuerySchema（分页与筛选）", () => {
  it("空对象取默认值 limit=50、offset=0", () => {
    const parsed = teacherAttemptListQuerySchema.parse({});
    expect(parsed.limit).toBe(50);
    expect(parsed.offset).toBe(0);
  });

  it("查询字符串数值被 coerce（「50」→ 50）", () => {
    const parsed = teacherAttemptListQuerySchema.parse({
      limit: "200",
      offset: "10",
    });
    expect(parsed.limit).toBe(200);
    expect(parsed.offset).toBe(10);
  });

  it("拒绝越界分页与非 UUID 筛选值、非法时间格式", () => {
    for (const bad of [
      { limit: 0 },
      { limit: 201 },
      { limit: "abc" },
      { offset: -1 },
      { studentId: "not-a-uuid" },
      { courseId: "none" },
      { from: "2026-09-28T18:00" },
      { sourceType: "exam" },
      { status: "archived" },
    ] as const) {
      expect(
        teacherAttemptListQuerySchema.safeParse(bad).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });

  it("unitId 接受 DSL 字符串 id（非 UUID）", () => {
    expect(
      teacherAttemptListQuerySchema.safeParse({ unitId: "有理数课程练习" })
        .success,
    ).toBe(true);
  });
});

describe("teacherAttemptCardSchema（来源上下文与得分双字段）", () => {
  it("接受 course 来源卡片；多余字段被剥离", () => {
    const parsed = teacherAttemptCardSchema.safeParse(courseCardFixture);
    expect(parsed.success).toBe(true);
    expect(parsed.success && "teacherId" in parsed.data).toBe(false);
  });

  it("接受 assignment 来源卡片（单元字段为 null、attemptNo=1）", () => {
    const parsed = teacherAttemptCardSchema.safeParse({
      ...courseCardFixture,
      sourceType: "assignment",
      courseId: UUID,
      courseName: "初一上",
      assignmentId: UUID,
      assignmentTitle: "第一周作业",
      unitId: null,
      unitTitle: null,
      attemptNo: 1,
      status: "draft",
      submittedAt: null,
      scoreAuto: null,
      activeSec: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("拒绝超范围得分与非空作业标题（course 来源须为 null）", () => {
    expect(
      teacherAttemptCardSchema.safeParse({
        ...courseCardFixture,
        scoreAuto: 101,
      }).success,
    ).toBe(false);
    expect(
      teacherAttemptCardSchema.safeParse({
        ...courseCardFixture,
        assignmentTitle: "",
      }).success,
    ).toBe(false);
  });
});

describe("teacherAttemptDetailQuestionSchema（D7：draft 不带答案详解）", () => {
  /** draft 形态：无 answers / solutionMd 键，判定字段全 null，responseId 恒 null */
  const draftQuestion = {
    questionId: "有理数课程练习-1",
    responseId: null,
    no: 1,
    unitId: "有理数课程练习",
    unitTitle: "有理数课程练习",
    type: "judge",
    difficulty: 1,
    knowledge: ["有理数的概念"],
    stemMd: "$1$ 是正数。[[]]",
    options: undefined,
    answer: { kind: "judge", value: true },
    autoCorrect: null,
    answered: true,
    studentFlag: null,
    finalCorrect: null,
    teacherMark: null,
    teacherComment: null,
    activeSec: null,
    hintsUsed: 1,
    changeCount: 2,
    ink: null,
  };

  it("原生回看携带完整公开冻结题与独立 revision，剥离教师字段", () => {
    const publicQuestion = {
      id: draftQuestion.questionId,
      questionRevisionId: UUID,
      type: "response",
      difficulty: 1,
      knowledge: [],
      stemMd: "公开要求",
      hintCount: 0,
      wordMin: 20,
      wordMax: 80,
    };
    const parsed = teacherAttemptDetailQuestionSchema.parse({
      ...draftQuestion,
      publicQuestion: {
        ...publicQuestion,
        sourceMd: "教师原文",
        answers: { kind: "response", body: "秘密" },
      },
    });
    expect(parsed).toHaveProperty("publicQuestion", publicQuestion);
    expect(
      teacherAttemptDetailQuestionSchema.safeParse({
        ...draftQuestion,
        publicQuestion: { ...publicQuestion, questionRevisionId: "" },
      }).success,
    ).toBe(false);
  });

  it("draft 逐题（无 answers/solutionMd，responseId=null）可解析", () => {
    expect(
      teacherAttemptDetailQuestionSchema.safeParse(draftQuestion).success,
    ).toBe(true);
  });

  it("已交卷逐题带 responseId（批注定位）/ answers / solutionMd / 手写信息", () => {
    const parsed = teacherAttemptDetailQuestionSchema.safeParse({
      ...draftQuestion,
      responseId: UUID,
      stemMd: "$1$ 是正数。[[正确]]",
      answer: null,
      ink: {
        inkId: UUID,
        pngUrl: `/api/teacher/ink/${UUID}.png`,
        hasStrokes: true,
      },
      answers: { kind: "judge", value: true },
      solutionMd: "大于 $0$ 的数是正数。",
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.answers?.kind).toBe("judge");
    expect(parsed.success && parsed.data.responseId).toBe(UUID);
  });

  it("responseId 缺失或非 UUID 拒绝（详情页内联批改定位字段，D3）", () => {
    const { responseId: _omitted, ...withoutResponseId } = draftQuestion;
    expect(
      teacherAttemptDetailQuestionSchema.safeParse(withoutResponseId).success,
    ).toBe(false);
    expect(
      teacherAttemptDetailQuestionSchema.safeParse({
        ...draftQuestion,
        responseId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });

  it("teacherMark 只收 correct/wrong/null", () => {
    for (const [mark, ok] of [
      ["correct", true],
      ["wrong", true],
      [null, true],
      ["对", false],
    ] as const) {
      expect(
        teacherAttemptDetailQuestionSchema.safeParse({
          ...draftQuestion,
          teacherMark: mark,
        }).success,
      ).toBe(ok);
    }
  });
});

describe("teacherAttemptDetailDataSchema（详情头）", () => {
  it("接受完整详情并保留 V3 runId（支持超 50 份作答时直接定位 Kernel run）", () => {
    const parsed = teacherAttemptDetailDataSchema.safeParse({
      sourceType: "assignment",
      courseId: UUID,
      courseName: "初一上",
      assignmentId: UUID,
      assignmentTitle: "第一周作业",
      unitId: null,
      unitTitle: null,
      attemptNo: 1,
      runId: "run_detail_51",
      attemptId: UUID,
      studentId: UUID,
      studentName: "小明",
      status: "submitted",
      scoreAuto: 50,
      scoreFinal: null,
      correctCount: 1,
      wrongCount: 1,
      notDoneCount: 0,
      pendingCount: 1,
      startedAt: "2026-09-28T10:00:00.000Z",
      submittedAt: "2026-09-28T10:20:00.000Z",
      activeSec: 600,
      questions: [],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.runId).toBe("run_detail_51");
  });
});

describe("teacherAttemptErrorCodeSchema", () => {
  it("只收录作答数据页错误码（域隔离 404 口径）", () => {
    expect(teacherAttemptErrorCodeSchema.options).toEqual([
      "ATTEMPT_NOT_FOUND",
      "UNAUTHORIZED",
      "VALIDATION_ERROR",
    ]);
  });
});

// ---------- T3.2b 批注与待批队列 ----------

describe("markRequestSchema（D3：两字段一次提交 + 评语归一化）", () => {
  it("接受三种 mark 与评语 trim 归一化（空串 → null）", () => {
    expect(
      markRequestSchema.parse({ mark: "correct", comment: " 好 " }),
    ).toEqual({ mark: "correct", comment: "好" });
    expect(markRequestSchema.parse({ mark: "wrong", comment: null })).toEqual({
      mark: "wrong",
      comment: null,
    });
    expect(markRequestSchema.parse({ mark: null, comment: "   " })).toEqual({
      mark: null,
      comment: null,
    });
  });

  it("评语按原始长度校验 ≤2000，超出拒绝（契约层 400 依据）", () => {
    expect(
      markRequestSchema.safeParse({
        mark: "correct",
        comment: "好".repeat(TEACHER_COMMENT_MAX),
      }).success,
    ).toBe(true);
    expect(
      markRequestSchema.safeParse({
        mark: "correct",
        comment: "好".repeat(TEACHER_COMMENT_MAX + 1),
      }).success,
    ).toBe(false);
  });

  it("两字段都必须显式携带；mark 只收 correct/wrong/null", () => {
    expect(markRequestSchema.safeParse({ mark: "correct" }).success).toBe(
      false,
    );
    expect(markRequestSchema.safeParse({ comment: "好" }).success).toBe(false);
    expect(
      markRequestSchema.safeParse({ mark: "对", comment: null }).success,
    ).toBe(false);
    expect(
      markRequestSchema.safeParse({ mark: "correct", comment: 42 }).success,
    ).toBe(false);
  });
});

describe("pendingMarkListQuerySchema（D4 筛选，全可选）", () => {
  it("空对象与全部合法 UUID 组合可解析；非 UUID 拒绝", () => {
    expect(pendingMarkListQuerySchema.safeParse({}).success).toBe(true);
    expect(
      pendingMarkListQuerySchema.safeParse({
        courseId: UUID,
        assignmentId: UUID,
        studentId: UUID,
      }).success,
    ).toBe(true);
    for (const bad of [
      { courseId: "none" },
      { assignmentId: 1 },
      { studentId: "not-a-uuid" },
    ] as const) {
      expect(
        pendingMarkListQuerySchema.safeParse(bad).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
});

describe("pendingMarkCardSchema（待批卡片）", () => {
  /** 合法的 course 来源待批卡片样例（手写题只写笔迹 + Kernel 批改坐标） */
  const cardFixture = {
    sourceType: "course",
    courseId: UUID,
    courseName: "初一上",
    assignmentId: null,
    assignmentTitle: null,
    unitId: "有理数课程练习",
    unitTitle: "有理数课程练习",
    attemptNo: 1,
    id: "del_1:response",
    runId: "run_course_1",
    nodeId: "q2",
    deliveryId: "del_1",
    slotId: "response",
    targetUnitId: "auto_response",
    responseId: UUID,
    attemptId: UUID,
    questionId: "有理数课程练习-2",
    studentId: UUID,
    studentName: "小明",
    type: "solve",
    difficulty: 3,
    knowledge: ["计算"],
    stemMd: "写一写：$2+2$ 是多少？",
    answers: null,
    answerText: null,
    ink: {
      inkId: UUID,
      pngUrl: `/api/kernel/artifacts/ownclass.ink/ink_1/1?runId=run_course_1&nodeId=q2&format=png`,
      documentUrl: `/api/kernel/artifacts/ownclass.ink/ink_1/1?runId=run_course_1&nodeId=q2`,
      hasStrokes: true,
    },
    hasScratch: false,
    scratchEvidence: { state: "none" as const },
    activeSec: null,
    hintsUsed: 0,
    changeCount: 0,
    submittedAt: "2026-09-28T10:20:00.000Z",
  };

  it("接受 course 来源手写题卡片并完整保留 Kernel 坐标与演算纸状态；多余字段被剥离", () => {
    const parsed = pendingMarkCardSchema.safeParse({
      ...cardFixture,
      teacherId: "secret",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect("teacherId" in parsed.data).toBe(false);
    expect(parsed.data.unitId).toBe("有理数课程练习");
    expect(parsed.data.runId).toBe("run_course_1");
    expect(parsed.data.deliveryId).toBe("del_1");
    expect(parsed.data.slotId).toBe("response");
    expect(parsed.data.targetUnitId).toBe("auto_response");
    expect(parsed.data.scratchEvidence).toEqual({ state: "none" });
  });

  it("接受 assignment 来源卡片（unitId 保持为 null，不与 targetUnitId 冲突；支持 frozen 演算纸）", () => {
    const parsed = pendingMarkCardSchema.safeParse({
      ...cardFixture,
      sourceType: "assignment",
      assignmentId: UUID,
      assignmentTitle: "第一周作业",
      unitId: null,
      unitTitle: null,
      attemptNo: 1,
      type: "multi",
      options: ["$1$", "$-2$", "$3$"],
      answers: { kind: "multi", indexes: [0, 2] },
      answerText: "A、C",
      ink: null,
      hasScratch: true,
      scratchEvidence: {
        state: "frozen",
        versionId: "ver_1",
        revision: 1,
        bodySha256: "a".repeat(64),
        document: {
          version: 1,
          paperHeightLogical: 400,
          background: "grid",
          ink: { width: 1000, strokes: [] },
        },
      },
      activeSec: 120,
      hintsUsed: 1,
      changeCount: 2,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.unitId).toBeNull();
    expect(parsed.success && parsed.data.targetUnitId).toBe("auto_response");
    expect(parsed.success && parsed.data.hasScratch).toBe(true);
    expect(parsed.success && parsed.data.scratchEvidence?.state).toBe("frozen");
  });
});

describe("teacherMarkErrorCodeSchema", () => {
  it("只收录批注与待批队列错误码（404/409 口径）", () => {
    expect(teacherMarkErrorCodeSchema.options).toEqual([
      "RESPONSE_NOT_FOUND",
      "NOT_SUBMITTED",
      "ATTEMPT_ABANDONED",
      "UNAUTHORIZED",
      "VALIDATION_ERROR",
    ]);
  });
});
