import {
  CORRECTION_TEXT_MAX_LENGTH,
  composeCorrectionReflectionText,
  normalizeCorrectionReflectionWrite,
  parseComposedCorrectionText,
  splitCorrectionReflectionText,
  studentCorrectionNoteSchema,
  studentQuestionReviewFactWriteSchema,
} from "./question-review-api.ts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { attemptContextGroupSchema, attemptContextMaterialSchema } from "./attempt-context.ts";
import { attemptQuestionPublicSchema } from "./attempt.ts";
import {
  notebookKernelEvidenceSchema,
  notebookRoundContextSchema,
  notebookRoundReleaseSchema,
  notebookRoundSchema,
  studentNotebookDataSchema,
  studentNotebookOkSchema,
} from "./student-notebook-api.ts";

/**
 * 题目笔记本聚合契约自测（T6R.15；题面/解析扩展）：锁定 GET /api/student/
 * notebook/questions/:questionId 的轮次聚合形状。对照派单失败测试清单：
 * rounds 空/多轮、questionVersion null 合法、evidence null 合法、零答案负向
 * 断言（AGENTS.md 第 3 条：答案/详解只在 release 白名单形态下受控出现，
 * 教师侧字段全树禁入）。
 */

const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "44444444-4444-4444-8444-444444444444";

/** 未封存订正行（noteRecordMeta 最小合法形态，phase=correction） */
const OPEN_CORRECTION = {
  noteId: "99999999-9999-4999-8999-999999999999",
  attemptId: ATTEMPT_ID,
  questionId: "p4-q7",
  questionRevisionId: "resp-1",
  phase: "correction",
  revision: 1,
  currentVersionId: VERSION_ID,
  serverSavedAt: "2026-10-06T02:00:00.000Z",
};

/** 已封存订正行（sealedAt + 反思字段齐全） */
const SEALED_CORRECTION = {
  ...OPEN_CORRECTION,
  noteId: "88888888-8888-4888-8888-888888888888",
  sealedAt: "2026-10-07T01:00:00.000Z",
  stuckAt: "第二问的辅助线没想到",
  errorCause: "把内错角看成了同位角",
};

/** 补充稿行（phase=supplement，无封存语义） */
const SUPPLEMENT = {
  ...OPEN_CORRECTION,
  noteId: "77777777-7777-4777-8777-777777777777",
  phase: "supplement",
};

/** frozen 证据行（noteSubmissionEvidenceMeta 最小合法形态） */
const FROZEN_EVIDENCE = {
  attemptId: ATTEMPT_ID,
  questionId: "p4-q7",
  state: "frozen",
  versionId: VERSION_ID,
  recordedAt: "2026-10-06T03:00:00.000Z",
};

/**
 * 轮次题面（attemptQuestionPublic 最小合法形态；与取卷/结果视图同一 schema，
 * stemMd 为 studentStemMd 脱敏后的题干）
 */
const QUESTION_PUBLIC = {
  id: "p4-q7",
  type: "choice",
  difficulty: 3,
  knowledge: ["一元一次方程"],
  stemMd: "下列哪个选项正确？",
  options: ["选项一", "选项二", "选项三"],
  hintCount: 2,
  questionRevisionId: "resp-1",
};

/** 受控解析（notebookRoundRelease 最小合法形态：参考答案 + 详解） */
const RELEASE = {
  answers: { kind: "choice", index: 2 },
  solutionMd: "先移项，再合并同类项。",
};

/** 该轮冻结上下文（notebookRoundContext 最小合法形态：1 材料 + 1 组） */
const ROUND_CONTEXT = {
  materials: [
    {
      id: "mat-1",
      title: "2025 年产量",
      contentMd: "给定资料正文。",
      anchors: [],
      slots: [],
      mediaPaths: [],
      sourceVersion: 2,
    },
  ],
  groups: [
    {
      id: "grp-1",
      introMd: "根据以下资料回答。",
      materialRefs: [{ material: "mat-1" }],
      questionIds: ["p4-q7"],
      sourceVersion: 1,
    },
  ],
};

/** 轮次基座（第一轮：frozen 原稿 + 一条已封存订正） */
const ROUND_BASE = {
  attemptId: ATTEMPT_ID,
  sourceType: "course",
  sourceLabel: "一元一次方程 · 第 2 次",
  submittedAt: "2026-10-06T03:00:00.000Z",
  roundOrdinal: 1,
  questionVersion: 3,
  question: QUESTION_PUBLIC,
  release: RELEASE,
  evidence: FROZEN_EVIDENCE,
  corrections: [SEALED_CORRECTION, OPEN_CORRECTION],
  supplements: [],
  context: ROUND_CONTEXT,
};

describe("studentNotebookData：轮次聚合形状", () => {
  it("questionId 无已交卷轮次 → rounds 空数组（契约不禁止空，200 口径由服务层）", () => {
    const parsed = studentNotebookDataSchema.parse({ questionId: "p4-q7", rounds: [] });
    expect(parsed.rounds).toEqual([]);
  });

  it("多轮完整形态通过：支持 V3 scratchEvidence 与 correctionNote（缺省/null 亦合法）", () => {
    const parsed = studentNotebookDataSchema.parse({
      questionId: "p4-q7",
      rounds: [
        {
          ...ROUND_BASE,
          scratchEvidence: {
            state: "frozen",
            versionId: "ver_1",
            revision: 1,
            bodySha256: "b".repeat(64),
            document: {
              version: 1,
              paperHeightLogical: 400,
              background: "grid",
              ink: { width: 1000, strokes: [] },
            },
          },
          correctionNote: {
            text: "移项要变号。",
            revision: 2,
            updatedAt: "2026-10-07T04:00:00.000Z",
          },
        },
        {
          attemptId: "55555555-5555-4555-8555-555555555555",
          sourceType: "wrong",
          sourceLabel: "错题重练",
          submittedAt: "2026-10-07T05:00:00.000Z",
          roundOrdinal: 2,
          questionVersion: null,
          question: null,
          release: null,
          evidence: {
            attemptId: "55555555-5555-4555-8555-555555555555",
            questionId: "p4-q7",
            state: "missing",
            versionId: null,
            recordedAt: "2026-10-07T05:00:00.000Z",
          },
          correctionNote: null,
          corrections: [],
          supplements: [SUPPLEMENT],
          context: null,
        },
      ],
    });
    expect(parsed.rounds).toHaveLength(2);
    expect(parsed.rounds[0]?.scratchEvidence?.state).toBe("frozen");
    expect(parsed.rounds[0]?.correctionNote?.text).toBe("移项要变号。");
    expect(parsed.rounds[1]?.correctionNote).toBeNull();
    expect(parsed.rounds[1]?.supplements[0]?.phase).toBe("supplement");
    expect(parsed.rounds[1]?.questionVersion).toBeNull();
  });

  it("成功壳：studentNotebookOkSchema 携带 data；ok=false 拒", () => {
    expect(studentNotebookOkSchema.safeParse({ ok: true, data: { questionId: "p4-q7", rounds: [] } }).success).toBe(true);
    expect(studentNotebookOkSchema.safeParse({ ok: false, data: { questionId: "p4-q7", rounds: [] } }).success).toBe(false);
  });

  it("questionId 空串/缺 rounds 拒；rounds 内坏行（attemptId 非 uuid）拒", () => {
    expect(studentNotebookDataSchema.safeParse({ questionId: "", rounds: [] }).success).toBe(false);
    expect(studentNotebookDataSchema.safeParse({ questionId: "q" }).success).toBe(false);
    expect(
      studentNotebookDataSchema.safeParse({
        questionId: "q",
        rounds: [{ ...ROUND_BASE, attemptId: "not-uuid" }],
      }).success,
    ).toBe(false);
  });
});

describe("notebookRound：字段约束", () => {
  it("roundOrdinal 从 1 起（0/负数/非整数拒）；questionVersion 为 null 或 ≥1 整数（0/小数拒）", () => {
    expect(notebookRoundSchema.parse(ROUND_BASE).roundOrdinal).toBe(1);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, roundOrdinal: 0 }).success).toBe(false);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, roundOrdinal: 1.5 }).success).toBe(false);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, questionVersion: null }).success).toBe(true);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, questionVersion: 0 }).success).toBe(false);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, questionVersion: 2.5 }).success).toBe(false);
  });

  it("evidence null 合法（无证据行——旧客户端兼容交卷）；sourceType 非法值/sourceLabel 空串拒", () => {
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, evidence: null }).success).toBe(true);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, sourceType: "practice" }).success).toBe(false);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, sourceLabel: "" }).success).toBe(false);
  });

  it("corrections/supplements 内坏行整体拒（scratch 行带 sealedAt 混入数组）", () => {
    expect(
      notebookRoundSchema.safeParse({
        ...ROUND_BASE,
        corrections: [{ ...OPEN_CORRECTION, phase: "scratch", sealedAt: "2026-10-07T01:00:00.000Z" }],
      }).success,
    ).toBe(false);
  });

  it("缺任一字段拒（roundOrdinal/evidence 等）", () => {
    const { roundOrdinal: _r, ...noOrdinal } = ROUND_BASE;
    expect(notebookRoundSchema.safeParse(noOrdinal).success).toBe(false);
    const { evidence: _e, ...noEvidence } = ROUND_BASE;
    expect(notebookRoundSchema.safeParse(noEvidence).success).toBe(false);
  });
});

describe("notebook 零答案负向断言（AGENTS.md 第 3 条）", () => {
  /** 深收集 schema 全部键名：对象进 shape、数组取 element、联合与判别联合遍历分支、可空/可选剥壳 */
  function collectKeys(schema: z.core.$ZodType, acc: Set<string> = new Set()): Set<string> {
    if (schema instanceof z.ZodObject) {
      for (const [key, child] of Object.entries(schema.shape)) {
        acc.add(key);
        collectKeys(child, acc);
      }
    } else if (schema instanceof z.ZodArray) {
      collectKeys(schema.element, acc);
    } else if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
      for (const option of schema.options) collectKeys(option, acc);
    } else if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) {
      collectKeys(schema.unwrap(), acc);
    }
    return acc;
  }

  it("教师侧字段全树禁入；顶层与 release 形状精确锁定", () => {
    const unreleasedSchema = studentNotebookDataSchema.extend({
      rounds: z.array(notebookRoundSchema.omit({ release: true })),
    });
    const keys = [...collectKeys(unreleasedSchema)];
    const forbidden = [
      "teacherComment", "teacherMark", "autoCorrect", "finalCorrect", "correct",
      "sourceMd", "questionSnapshotJson", "answersJson", "answerJson", "answer",
      "stem", "answerText", "hint", "hints", "hintsJson", "optionsJson",
    ];
    for (const name of forbidden) {
      expect(keys, `契约不得包含字段 ${name}`).not.toContain(name);
    }
    expect(Object.keys(notebookRoundSchema.shape)).toEqual([
      "attemptId", "sourceType", "sourceLabel", "submittedAt", "roundOrdinal",
      "questionVersion", "question", "release", "evidence", "kernelEvidence",
      "scratchEvidence", "correctionNote", "corrections", "supplements", "context",
    ]);
    expect(Object.keys(studentNotebookDataSchema.shape)).toEqual(["questionId", "rounds"]);
    expect(Object.keys(notebookRoundReleaseSchema.shape)).toEqual(["answers", "solutionMd"]);
    expect(notebookRoundSchema.shape.question.unwrap()).toBe(attemptQuestionPublicSchema);
  });

  it("Kernel 证据仅接受学生提交载荷，拒绝各层的评分与私有资源字段", () => {
    const ref = {
      schemaVersion: 1, artifactId: "artifact_1", revision: 1,
      driverId: "ownclass.ink", driverVersion: "1.0.0",
      contentHash: "sha256:fixture", mimeType: "application/json",
    };
    const entry = { slotId: "answer_slot", payload: { kind: "artifact_ref", ref } };
    const delivery = { deliveryId: "delivery_1", recordedAt: "2026-11-27T01:00:00Z", entries: [entry] };
    const evidence = { runId: "run_1", nodeId: "question_1", deliveries: [delivery] };
    expect(notebookKernelEvidenceSchema.parse(evidence)).toEqual(evidence);
    for (const forbidden of ["teacherMark", "answers", "feedback", "blobPath"]) {
      expect(notebookKernelEvidenceSchema.safeParse({ ...evidence, [forbidden]: "private" }).success).toBe(false);
      expect(notebookKernelEvidenceSchema.safeParse({
        ...evidence, deliveries: [{ ...delivery, [forbidden]: "private" }],
      }).success).toBe(false);
      expect(notebookKernelEvidenceSchema.safeParse({
        ...evidence, deliveries: [{ ...delivery, entries: [{ ...entry, payload: {
          ...entry.payload, ref: { ...ref, [forbidden]: "private" },
        } }] }],
      }).success).toBe(false);
    }
  });

  it("question/release 形状：null 合法；教师侧多余键剥除；release 答案 kind 非法拒", () => {
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, question: null, release: null }).success).toBe(true);
    const stripped = notebookRoundSchema.parse({
      ...ROUND_BASE,
      question: {
        ...QUESTION_PUBLIC,
        teacherComment: "教师私注",
        answers: { kind: "choice", index: 0 },
        sourceMd: "原始片段",
      },
    }).question;
    expect(stripped).not.toHaveProperty("teacherComment");
    expect(stripped).not.toHaveProperty("answers");
    expect(stripped).not.toHaveProperty("sourceMd");
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, release: { answers: { kind: "bogus" }, solutionMd: null } }).success).toBe(false);
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, release: { answers: null, solutionMd: null } }).success).toBe(true);
  });
});

describe("notebookRoundContext：该轮来源材料/组投影（QM-15 细项 1/4）", () => {
  it("null 合法（legacy 卷未冻结依赖）；缺键拒（服务端恒写，fail-closed）", () => {
    expect(notebookRoundSchema.safeParse({ ...ROUND_BASE, context: null }).success).toBe(true);
    const { context: _c, ...noContext } = ROUND_BASE;
    expect(notebookRoundSchema.safeParse(noContext).success).toBe(false);
  });

  it("materials/groups 与 /attempts/:id/context 同一实例（白名单单一出处）", () => {
    const shape = notebookRoundContextSchema.shape;
    expect(shape.materials.element).toBe(attemptContextMaterialSchema);
    expect(shape.groups.element).toBe(attemptContextGroupSchema);
    const parsed = notebookRoundContextSchema.parse({
      materials: [
        { ...ROUND_CONTEXT.materials[0], sourceVersion: 1 },
        { ...ROUND_CONTEXT.materials[0], sourceVersion: 2 },
      ],
      groups: [],
    });
    expect(parsed.materials).toHaveLength(2);
  });

  it("教师侧键剥除：材料投影混入 sourceMd/answers 经 parse strip（fail closed）", () => {
    const stripped = notebookRoundContextSchema.parse({
      materials: [{ ...ROUND_CONTEXT.materials[0], sourceMd: "教师侧原文", answers: { kind: "fill", blanks: [["秘密"]] } }],
      groups: [{ ...ROUND_CONTEXT.groups[0], sourceMd: "组容器原文", answers: { kind: "judge", value: true } }],
    });
    expect(stripped.materials[0]).not.toHaveProperty("sourceMd");
    expect(stripped.materials[0]).not.toHaveProperty("answers");
    expect(stripped.groups[0]).not.toHaveProperty("sourceMd");
    expect(stripped.groups[0]).not.toHaveProperty("answers");
    expect(
      notebookRoundContextSchema.safeParse({
        materials: [{ ...ROUND_CONTEXT.materials[0], sourceVersion: 0 }],
        groups: [],
      }).success,
    ).toBe(false);
  });
});

describe("B-D6 结构化订正反思契约与幂等编解码", () => {
  it("向后兼容旧版不带 stuckAt/errorCause 的纯文本请求与响应，同时支持新版可选字段", () => {
    const legacyWrite = studentQuestionReviewFactWriteSchema.parse({
      kind: "correction",
      text: "对称轴公式记反了",
      expectedRevision: 0,
    });
    expect(legacyWrite).toEqual({
      kind: "correction",
      text: "对称轴公式记反了",
      expectedRevision: 0,
    });

    const structuredWrite = studentQuestionReviewFactWriteSchema.parse({
      kind: "correction",
      text: "【卡点】移项变号\n【错因】计算跳步出错\n【笔记】下次先画括号",
      stuckAt: "  移项变号  ",
      errorCause: "  计算跳步出错  ",
      expectedRevision: 2,
    });
    expect(structuredWrite.kind).toBe("correction");
    if (structuredWrite.kind === "correction") {
      expect(structuredWrite.stuckAt).toBe("移项变号");
      expect(structuredWrite.errorCause).toBe("计算跳步出错");
    }

    const parsedNote = studentCorrectionNoteSchema.parse({
      text: "【卡点】移项变号\n【错因】计算跳步出错",
      stuckAt: "移项变号",
      errorCause: "计算跳步出错",
      revision: 3,
      updatedAt: "2026-12-13T10:00:00.000Z",
    });
    expect(parsedNote.stuckAt).toBe("移项变号");
    expect(parsedNote.errorCause).toBe("计算跳步出错");

    expect(
      studentQuestionReviewFactWriteSchema.safeParse({
        kind: "correction",
        text: "笔记",
        stuckAt: "卡".repeat(2001),
        expectedRevision: 0,
      }).success,
    ).toBe(false);
  });

  it("连续 5 次拆解与重合成完全幂等，绝不重复叠加【卡点】/【错因】/【笔记】前缀", () => {
    let text = composeCorrectionReflectionText({
      stuckAt: "【卡点】去分母漏乘常数项",
      errorCause: "【错因】审题漏条件、计算跳步出错",
      note: "【笔记】先把每一项都打上括号再乘最小公倍数",
    });
    expect(text).toBe(
      "【卡点】去分母漏乘常数项\n【错因】审题漏条件、计算跳步出错\n【笔记】先把每一项都打上括号再乘最小公倍数",
    );

    for (let round = 0; round < 5; round += 1) {
      const split = splitCorrectionReflectionText({
        text,
        stuckAt: "去分母漏乘常数项",
        errorCause: "审题漏条件、计算跳步出错",
      });
      expect(split).toEqual({
        stuckAt: "去分母漏乘常数项",
        errorCause: "审题漏条件、计算跳步出错",
        note: "先把每一项都打上括号再乘最小公倍数",
      });
      text = composeCorrectionReflectionText(split);
      expect(text).toBe(
        "【卡点】去分母漏乘常数项\n【错因】审题漏条件、计算跳步出错\n【笔记】先把每一项都打上括号再乘最小公倍数",
      );
    }
  });

  it("旧纯文本无损回填不强加【笔记】前缀；仅填单栏卡点/错因以及三栏全清空均精确往返", () => {
    const legacy = splitCorrectionReflectionText({ text: "计算粗心\n第二行提醒" });
    expect(legacy).toEqual({ stuckAt: "", errorCause: "", note: "计算粗心\n第二行提醒" });
    expect(composeCorrectionReflectionText(legacy)).toBe("计算粗心\n第二行提醒");

    const stuckOnly = composeCorrectionReflectionText({ stuckAt: "辅助线不知道往哪作", errorCause: "", note: "" });
    expect(stuckOnly).toBe("【卡点】辅助线不知道往哪作");
    expect(splitCorrectionReflectionText({ text: stuckOnly, stuckAt: "辅助线不知道往哪作" })).toEqual({
      stuckAt: "辅助线不知道往哪作", errorCause: "", note: "",
    });

    expect(
      normalizeCorrectionReflectionWrite({ text: "补充一句总结", stuckAt: "配方系数减错", errorCause: "概念公式记混" }),
    ).toEqual({
      text: "【卡点】配方系数减错\n【错因】概念公式记混\n【笔记】补充一句总结",
      stuckAt: "配方系数减错",
      errorCause: "概念公式记混",
      note: "补充一句总结",
    });

    expect(normalizeCorrectionReflectionWrite({ text: "", stuckAt: "   ", errorCause: "" })).toEqual({
      text: "", stuckAt: "", errorCause: "", note: "",
    });
  });

  it("[F1] 2000+2000+8000 满额结构化反思在写读两端对称通过 15000 上限，且拦截任何合成超限写入", () => {
    expect(CORRECTION_TEXT_MAX_LENGTH).toBe(15000);
    const f1ReproWrite = {
      kind: "correction" as const,
      stuckAt: "卡".repeat(2000),
      errorCause: "错".repeat(2000),
      text: "笔".repeat(4100),
      expectedRevision: 0,
    };
    const parsedWrite = studentQuestionReviewFactWriteSchema.parse(f1ReproWrite);
    expect(parsedWrite.kind).toBe("correction");
    const normalized = normalizeCorrectionReflectionWrite(f1ReproWrite);
    expect(normalized.text.length).toBe(8114);
    expect(
      studentCorrectionNoteSchema.safeParse({
        text: normalized.text,
        stuckAt: normalized.stuckAt,
        errorCause: normalized.errorCause,
        note: normalized.note,
        revision: 1,
        updatedAt: "2026-12-13T10:00:00.000Z",
      }).success,
    ).toBe(true);

    expect(
      studentQuestionReviewFactWriteSchema.safeParse({
        kind: "correction",
        stuckAt: "卡".repeat(2000),
        errorCause: "错".repeat(2000),
        note: "笔".repeat(8000),
        text: "",
        expectedRevision: 1,
      }).success,
    ).toBe(true);

    expect(
      studentQuestionReviewFactWriteSchema.safeParse({
        kind: "correction",
        stuckAt: "卡".repeat(2000),
        errorCause: "错".repeat(2000),
        text: "笔".repeat(8500),
        expectedRevision: 0,
      }).success,
    ).toBe(false);
  });

  it("[F2] 内嵌【笔记】/【卡点】/【错因】标签零指数复制、零串栏错位，且显式空串绝不复活旧字段", () => {
    const stuckWithTag = "第一步去分母\n【笔记】常数项漏乘";
    let current = {
      text: composeCorrectionReflectionText({ stuckAt: stuckWithTag, errorCause: "", note: "下次全打括号" }),
      stuckAt: stuckWithTag,
      errorCause: "",
      note: "下次全打括号",
    };
    for (let i = 0; i < 4; i += 1) {
      const normalizedWithNote = normalizeCorrectionReflectionWrite(current);
      const normalizedWithoutNote = normalizeCorrectionReflectionWrite({
        text: current.text,
        stuckAt: current.stuckAt,
        errorCause: current.errorCause,
      });
      expect(normalizedWithNote.note).toBe("下次全打括号");
      expect(normalizedWithoutNote.note).toBe("下次全打括号");
      expect(splitCorrectionReflectionText(normalizedWithNote)).toEqual({
        stuckAt: stuckWithTag, errorCause: "", note: "下次全打括号",
      });
      expect(
        splitCorrectionReflectionText({
          text: normalizedWithoutNote.text,
          stuckAt: normalizedWithoutNote.stuckAt,
          errorCause: normalizedWithoutNote.errorCause,
        }),
      ).toEqual({ stuckAt: stuckWithTag, errorCause: "", note: "下次全打括号" });
      current = normalizedWithNote;
    }

    const teacherNote = "老师讲评：\n【卡点】辅助线没画\n【错因】漏看直角条件";
    const noteOnlyText = composeCorrectionReflectionText({ stuckAt: "", errorCause: "", note: teacherNote });
    expect(splitCorrectionReflectionText({ text: noteOnlyText, stuckAt: "", errorCause: "" })).toEqual({
      stuckAt: "", errorCause: "", note: teacherNote,
    });

    expect(
      splitCorrectionReflectionText({ text: "【卡点】旧卡点\n【错因】旧错因", stuckAt: "", errorCause: "旧错因" }),
    ).toEqual({ stuckAt: "", errorCause: "旧错因", note: "" });
  });

  it("[R2-F2/F3/F4] 3 栏省略 note 改卡点/错因零重复旧头部、非结构化 8001..12200 纯文本入库即拒、expectedRevision 安全整数上界封顶", () => {
    const rev1Text = "【卡点】旧卡点\n第二行\n【错因】旧错因\n【笔记】原补充笔记";
    expect(normalizeCorrectionReflectionWrite({ text: rev1Text, stuckAt: "新卡点", errorCause: "旧错因" })).toEqual({
      text: "【卡点】新卡点\n【错因】旧错因\n【笔记】原补充笔记",
      stuckAt: "新卡点",
      errorCause: "旧错因",
      note: "原补充笔记",
    });
    expect(normalizeCorrectionReflectionWrite({ text: rev1Text, stuckAt: "旧卡点", errorCause: "旧错因" }).note).toBe("原补充笔记");
    expect(
      normalizeCorrectionReflectionWrite({ text: "【卡点】旧卡点\n【错因】旧错因", stuckAt: "新卡点", errorCause: "新错因" }),
    ).toEqual({ text: "【卡点】新卡点\n【错因】新错因", stuckAt: "新卡点", errorCause: "新错因", note: "" });
    const teacherRaw = "老师讲评：\n【卡点】辅助线没画\n【错因】漏看直角条件";
    expect(normalizeCorrectionReflectionWrite({ text: teacherRaw, stuckAt: "", errorCause: "" }).note).toBe(teacherRaw);

    expect(studentQuestionReviewFactWriteSchema.safeParse({ kind: "correction", text: "笔".repeat(9000), expectedRevision: 0 }).success).toBe(false);
    expect(studentQuestionReviewFactWriteSchema.safeParse({ kind: "correction", text: "笔".repeat(8000), expectedRevision: 0 }).success).toBe(true);
    const maxComposed = composeCorrectionReflectionText({
      stuckAt: "卡".repeat(2000), errorCause: "错".repeat(2000), note: "笔".repeat(8000),
    });
    expect(studentQuestionReviewFactWriteSchema.safeParse({ kind: "correction", text: maxComposed, expectedRevision: 0 }).success).toBe(true);

    expect(
      studentQuestionReviewFactWriteSchema.safeParse({ kind: "correction", text: "测试", expectedRevision: Number.MAX_SAFE_INTEGER }).success,
    ).toBe(false);
    expect(
      studentQuestionReviewFactWriteSchema.safeParse({ kind: "correction", text: "测试", expectedRevision: Number.MAX_SAFE_INTEGER - 1 }).success,
    ).toBe(true);
  });

  it("[R3-F1] 第 0 列节头转义双射：1508+1500+6000 含内嵌 \\n【笔记】 无状态 3 栏改卡点与 1 栏保存均精确还原且笛卡尔积穷举双射", () => {
    const stuckAt = `${"卡".repeat(1500)}\n【笔记】卡点注`;
    const errorCause = "错".repeat(1500);
    const note = "笔".repeat(6000);
    expect(stuckAt.length).toBe(1508);
    const rev1Text = composeCorrectionReflectionText({ stuckAt, errorCause, note });
    expect(rev1Text).toContain("\n 【笔记】卡点注\n【错因】");
    expect(parseComposedCorrectionText(rev1Text)).toEqual({ stuckAt, errorCause, note, hasStructuredHeaders: true });

    const threeField = { kind: "correction" as const, text: rev1Text, stuckAt: "新卡点", errorCause, expectedRevision: 1 };
    expect(studentQuestionReviewFactWriteSchema.safeParse(threeField).success).toBe(true);
    expect(normalizeCorrectionReflectionWrite(threeField).note).toBe(note);

    const editedText = rev1Text.replace("卡点注", "顶部复盘微调");
    const oneField = { kind: "correction" as const, text: editedText, expectedRevision: 2 };
    expect(studentQuestionReviewFactWriteSchema.safeParse(oneField).success).toBe(true);
    expect(normalizeCorrectionReflectionWrite(oneField)).toEqual({
      text: editedText, stuckAt: `${"卡".repeat(1500)}\n【笔记】顶部复盘微调`, errorCause, note,
    });

    for (const s of ["", "A\n【笔记】B", "A\n 【笔记】单空格\n  【错因】双空格", "【笔记】首行即标签"]) {
      for (const e of ["", "错因\n【笔记】内嵌", "【卡点】首行即标签"]) {
        for (const n of ["", "普通笔记", "讲评\n【卡点】没画", "【卡点】纯笔记首行带标签", "首行\n 【笔记】带空格"]) {
          const composed = composeCorrectionReflectionText({ stuckAt: s, errorCause: e, note: n });
          expect(splitCorrectionReflectionText({ text: composed })).toEqual({ stuckAt: s, errorCause: e, note: n });
        }
      }
    }
  });

  it("[R4-F3 & R4-F4] 最坏转义长度 14411 <= 15000 完整放行（单栏 2000/2000/8000 严控）、纯笔记续行零多余空格、缩进旧文本无损保留与 31×31×31=29791 双射", () => {
    const worstS = `a${"\n【卡点】".repeat(399)}bbbb`;
    const worstE = `a${"\n【错因】".repeat(399)}bbbb`;
    const worstN = `a${"\n【笔记】".repeat(1599)}bbbb`;
    expect([worstS.length, worstE.length, worstN.length]).toEqual([2000, 2000, 8000]);
    const worstComposed = composeCorrectionReflectionText({ stuckAt: worstS, errorCause: worstE, note: worstN });
    expect(worstComposed.length).toBe(14411);
    expect(
      studentQuestionReviewFactWriteSchema.safeParse({
        kind: "correction",
        text: worstComposed,
        stuckAt: worstS,
        errorCause: worstE,
        note: worstN,
        expectedRevision: 0,
      }).success,
    ).toBe(true);
    expect(
      studentCorrectionNoteSchema.safeParse({
        text: worstComposed,
        stuckAt: worstS,
        errorCause: worstE,
        note: worstN,
        revision: 1,
        updatedAt: "2026-12-13T12:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      studentQuestionReviewFactWriteSchema.safeParse({
        kind: "correction",
        text: "笔".repeat(8001),
        expectedRevision: 0,
      }).success,
    ).toBe(false);
    expect(
      studentQuestionReviewFactWriteSchema.safeParse({
        kind: "correction",
        text: `【卡点】${"卡".repeat(2001)}`,
        expectedRevision: 0,
      }).success,
    ).toBe(false);

    // R4-F4: 纯笔记首行无节头时原样输出零多余转义空格，旧缩进纯文本反解零吞空格
    expect(
      composeCorrectionReflectionText({ stuckAt: "", errorCause: "", note: "老师讲评：\n【卡点】辅助线没画" }),
    ).toBe("老师讲评：\n【卡点】辅助线没画");
    const legacyIndented = "错题小结：\n 【卡点】移项变号\n  【错因】漏乘常数项";
    expect(parseComposedCorrectionText(legacyIndented)).toEqual({
      stuckAt: "",
      errorCause: "",
      note: legacyIndented,
      hasStructuredHeaders: false,
    });
    expect(splitCorrectionReflectionText({ text: legacyIndented })).toEqual({
      stuckAt: "",
      errorCause: "",
      note: legacyIndented,
    });

    const base31 = [
      "", "单行", "A\nB", "A\n\nB", "A\n【卡点】", "A\n【错因】", "A\n【笔记】",
      "A\n【卡点】B", "A\n【错因】B", "A\n【笔记】B", "A\n 【卡点】1", "A\n 【错因】1", "A\n 【笔记】1",
      "A\n  【卡点】2", "A\n  【错因】2", "A\n  【笔记】2", "A\n   【笔记】3",
      "A\n【卡点】1\n【错因】2\n【笔记】3", "A\n 【卡点】1\n  【错因】2\n   【笔记】3",
      "A\n【笔记】\n【笔记】双空", "A\n 【笔记】\n  【笔记】缩进", "行内【卡点】x\n【笔记】y",
      "行内【错因】x\n 【卡点】y", "行内【笔记】x\n  【错因】y", "1\n2\n【笔记】3\n4",
      "1\n【卡点】2\n3\n 【错因】4", "末行\n【笔记】", "末行单空\n 【卡点】", "末行双空\n  【错因】",
    ];
    const sPool = [...base31, "【错因】首行错因", "【笔记】首行笔记\n【卡点】续"];
    const ePool = [...base31, "【卡点】首行卡点", "【笔记】首行笔记\n【错因】续"];
    const nPool = [...base31, "【卡点】首行卡点", "【错因】首行错因\n 【笔记】续"];
    let checked = 0;
    for (const s of sPool) {
      for (const e of ePool) {
        for (const n of nPool) {
          checked += 1;
          const composed = composeCorrectionReflectionText({ stuckAt: s, errorCause: e, note: n });
          expect(splitCorrectionReflectionText({ text: composed })).toEqual({ stuckAt: s, errorCause: e, note: n });
        }
      }
    }
    expect(checked).toBe(29791);
  });
});
