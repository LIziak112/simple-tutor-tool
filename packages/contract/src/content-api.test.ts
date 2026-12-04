import { describe, expect, it } from "vitest";
import {
  contentTreeOkSchema,
  contentTreeSchema,
  lectureDetailSchema,
} from "./content-api.ts";
import {
  importBatchDataSchema,
  importCommitDataSchema,
  importCommitOkSchema,
  importCommitRequestSchema,
  importLintErrorBodySchema,
  importPreviewBatchDataSchema,
  importPreviewBatchRequestSchema,
  importPreviewDataSchema,
  importPreviewOkSchema,
  importPreviewRequestSchema,
  importSummarySchema,
} from "./import-api.ts";
import {
  materialDeleteDataSchema,
  materialDetailSchema,
  materialUpdateDataSchema,
  materialUpdateRequestSchema,
  questionGroupDeleteDataSchema,
  questionGroupDetailSchema,
  questionGroupUpdateDataSchema,
} from "./material.ts";
import {
  studentLectureDetailOkSchema,
  studentLectureDetailQuerySchema,
  studentLectureDetailSchema,
  studentLectureListOkSchema,
  studentLectureSummarySchema,
} from "./student-course-api.ts";

/**
 * 内容导入 API 契约测试（T1.10）：请求体校验（markdown/filename 非空、courseId 可选 UUID）、
 * preview/commit 响应 data 形态、LINT_ERROR 错误壳（统一壳 + _issues 附加字段）。
 * T1.11 追加：GET /api/teacher/content 内容树契约（树状结构、讲义无题目摘要、单元展开题目）。
 * T2.3 追加：学生端讲义摘要/列表/详情契约（topic 可空、markdown 非空）。
 */

const lintIssue = {
  level: "error",
  line: 3,
  column: 1,
  code: "FILL_NO_BLANK",
  message: "填空题题干没有任何 [[…]] 空",
} as const;

describe("importPreviewRequestSchema", () => {
  it("接受 {markdown, filename}；markdown/filename 非空", () => {
    expect(
      importPreviewRequestSchema.safeParse({
        markdown: "# 内容",
        filename: "练习.md",
      }).success,
    ).toBe(true);
  });

  it("markdown 为空串被拒（中文 message）", () => {
    const r = importPreviewRequestSchema.safeParse({
      markdown: "",
      filename: "练习.md",
    });
    expect(r.success).toBe(false);
  });

  it("filename 缺失被拒", () => {
    const r = importPreviewRequestSchema.safeParse({ markdown: "# 内容" });
    expect(r.success).toBe(false);
  });
});

describe("importCommitRequestSchema", () => {
  it("courseId 可选；合法 UUID 通过", () => {
    expect(
      importCommitRequestSchema.safeParse({
        markdown: "# 内容",
        filename: "练习.md",
        courseId: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      }).success,
    ).toBe(true);
    expect(
      importCommitRequestSchema.safeParse({
        markdown: "# 内容",
        filename: "练习.md",
      }).success,
    ).toBe(true);
  });

  it("courseId 非 UUID 被拒", () => {
    const r = importCommitRequestSchema.safeParse({
      markdown: "# 内容",
      filename: "练习.md",
      courseId: "练习四",
    });
    expect(r.success).toBe(false);
  });
});

describe("importPreviewDataSchema / importPreviewOkSchema", () => {
  const data = {
    summary: {
      unitCount: 1,
      lectureCount: 0,
      questionCount: 8,
      typeDistribution: { judge: 1, fill: 2 },
    },
    issues: [],
  };

  it("摘要形态通过", () => {
    expect(importPreviewDataSchema.safeParse(data).success).toBe(true);
  });

  it("issues 携带 LintIssue 数组（含 warning 级）", () => {
    expect(
      importPreviewDataSchema.safeParse({
        ...data,
        issues: [lintIssue, { ...lintIssue, level: "warning" }],
      }).success,
    ).toBe(true);
  });

  it("成功响应壳 { ok:true, data }", () => {
    expect(importPreviewOkSchema.safeParse({ ok: true, data }).success).toBe(
      true,
    );
  });
});

describe("importCommitDataSchema / importCommitOkSchema", () => {
  const data = {
    importId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c66",
    courseId: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
    // T2A.3：新增 folderId（实际落库的目标文件夹；null = 未归类）
    folderId: null,
    units: [{ id: "练习四", title: "练习四", inserted: true, updated: false }],
    lectures: [
      {
        id: "e70cb1f8-98a4-4f6a-8a5e-2b64e64b28b4",
        title: "第1讲 有理数",
        inserted: true,
        updated: false,
      },
    ],
    questions: { inserted: 8, updated: 0 },
  };

  it("统计报告形态通过", () => {
    expect(importCommitDataSchema.safeParse(data).success).toBe(true);
    expect(importCommitOkSchema.safeParse({ ok: true, data }).success).toBe(
      true,
    );
  });

  it("importId/courseId 必须是 UUID", () => {
    expect(
      importCommitDataSchema.safeParse({ ...data, importId: "abc" }).success,
    ).toBe(false);
    expect(
      importCommitDataSchema.safeParse({ ...data, courseId: "abc" }).success,
    ).toBe(false);
  });

  it("题目统计的 inserted/updated 为非负整数", () => {
    expect(
      importCommitDataSchema.safeParse({
        ...data,
        questions: { inserted: -1, updated: 0 },
      }).success,
    ).toBe(false);
  });
});

describe("importLintErrorBodySchema（commit 遇 error 级 issue 的响应体）", () => {
  it("统一错误壳 + _issues 附加字段通过", () => {
    const body = {
      ok: false,
      error: "LINT_ERROR",
      message: "文档存在 1 个 error 级问题，请先修复后重试",
      _issues: [lintIssue],
    };
    expect(importLintErrorBodySchema.safeParse(body).success).toBe(true);
  });

  it("_issues 缺失或为空被拒（有 error 才会返回该壳）", () => {
    expect(
      importLintErrorBodySchema.safeParse({
        ok: false,
        error: "LINT_ERROR",
        message: "x",
      }).success,
    ).toBe(false);
    expect(
      importLintErrorBodySchema.safeParse({
        ok: false,
        error: "LINT_ERROR",
        message: "x",
        _issues: [],
      }).success,
    ).toBe(false);
  });

  it("error 码不是 LINT_ERROR 被拒", () => {
    expect(
      importLintErrorBodySchema.safeParse({
        ok: false,
        error: "VALIDATION_ERROR",
        message: "x",
        _issues: [lintIssue],
      }).success,
    ).toBe(false);
  });
});

describe("contentTreeSchema / contentTreeOkSchema（T1.11 内容树）", () => {
  const tree = {
    courses: [
      {
        id: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
        title: "默认课程",
        lectures: [
          {
            id: "e70cb1f8-98a4-4f6a-8a5e-2b64e64b28b4",
            title: "第1讲 有理数",
            updatedAt: "2026-09-26T00:00:00.000Z",
          },
        ],
        units: [
          {
            id: "练习四",
            title: "练习四",
            topic: "有理数加减混合",
            updatedAt: "2026-09-26T00:00:00.000Z",
            questions: [
              {
                id: "练习四-1",
                type: "fill",
                difficulty: 2,
                knowledge: ["有理数加法"],
                version: 1,
              },
            ],
          },
        ],
      },
    ],
  };

  // 夹具各节点（noUncheckedIndexedAccess：取下标后收窄再使用）
  const course = tree.courses[0];
  if (course === undefined) throw new Error("测试夹具缺失课程节点");
  const lecture = course.lectures[0];
  if (lecture === undefined) throw new Error("测试夹具缺失讲义节点");
  const unit = course.units[0];
  if (unit === undefined) throw new Error("测试夹具缺失单元节点");
  const question = unit.questions[0];
  if (question === undefined) throw new Error("测试夹具缺失题目节点");

  it("课程 → 讲义/单元 → 题目摘要的树状结构通过", () => {
    expect(contentTreeSchema.safeParse(tree).success).toBe(true);
    expect(
      contentTreeOkSchema.safeParse({ ok: true, data: tree }).success,
    ).toBe(true);
  });

  it("空树（未导入任何内容）通过", () => {
    expect(contentTreeSchema.safeParse({ courses: [] }).success).toBe(true);
  });

  it("单元 topic 可为 null（未标注主题）", () => {
    const r = contentTreeSchema.safeParse({
      courses: [{ ...course, units: [{ ...unit, topic: null }] }],
    });
    expect(r.success).toBe(true);
  });

  it("题目摘要缺字段 / 题型非法 / version 非正整数被拒", () => {
    // 缺 id/type/difficulty/knowledge/version
    expect(
      contentTreeSchema.safeParse({
        courses: [{ ...course, units: [{ ...unit, questions: [{}] }] }],
      }).success,
    ).toBe(false);
    expect(
      contentTreeSchema.safeParse({
        courses: [
          {
            ...course,
            units: [{ ...unit, questions: [{ ...question, type: "essay" }] }],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      contentTreeSchema.safeParse({
        courses: [
          {
            ...course,
            units: [{ ...unit, questions: [{ ...question, version: 0 }] }],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("讲义节点不接受题目数组（讲义无题目摘要，多余字段被剥除）", () => {
    const r = contentTreeSchema.safeParse({
      courses: [
        { ...course, lectures: [{ ...lecture, questions: [{ id: "q1" }] }] },
      ],
    });
    // 未知字段按 Zod 默认剥除：讲义下的 questions 不进入解析结果
    expect(r.success).toBe(true);
    if (r.success) {
      const parsedLecture = r.data.courses[0]?.lectures[0];
      expect(
        (parsedLecture as Record<string, unknown> | undefined)?.questions,
      ).toBeUndefined();
    }
  });
});

describe("学生端讲义契约（T2.3；T2A.5 扩展分组与配套练习）", () => {
  const summary = {
    id: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
    kind: "lecture",
    title: "第1讲 有理数",
    topic: "有理数",
    updatedAt: "2026-09-20T10:00:00.000Z",
  } as const;
  const otherSummary = {
    id: "1c7f29bf-7cab-4f1f-9c8d-8c2c2c2c2c2c",
    kind: "lesson",
    title: "第2讲 数轴",
    topic: null,
    updatedAt: "2026-09-21T10:00:00.000Z",
  } as const;
  const courseId = "2d8e39ca-8dbc-4a2e-ad9e-9d3d3d3d3d3d";
  const otherCourseId = "3e9f4ade-9ecd-4b3f-beaf-be5f5f5f5f5f";

  it("讲义摘要：topic 可为 null（无可见配套单元/未标注主题）", () => {
    expect(
      studentLectureSummarySchema.safeParse({ ...summary, topic: null })
        .success,
    ).toBe(true);
  });

  it("讲义摘要：kind 必填，lecture/lesson 合法、缺省与越界值被拒（讲练一体列表徽标数据源）", () => {
    expect(
      studentLectureSummarySchema.safeParse({ ...summary, kind: "lesson" })
        .success,
    ).toBe(true);
    const { kind: _omit, ...withoutKind } = summary;
    expect(studentLectureSummarySchema.safeParse(withoutKind).success).toBe(
      false,
    );
    expect(
      studentLectureSummarySchema.safeParse({ ...summary, kind: "mixed" })
        .success,
    ).toBe(false);
  });

  it("讲义摘要：id 非 UUID、缺 updatedAt 被拒", () => {
    expect(
      studentLectureSummarySchema.safeParse({ ...summary, id: "not-uuid" })
        .success,
    ).toBe(false);
    expect(
      studentLectureSummarySchema.safeParse({
        id: summary.id,
        kind: "lecture",
        title: summary.title,
        topic: null,
      }).success,
    ).toBe(false);
  });

  it("讲义列表成功壳：去重并集 + 课程分组双视图（同一讲义可出现在多个分组）", () => {
    expect(
      studentLectureListOkSchema.safeParse({
        ok: true,
        data: {
          lectures: [summary, otherSummary],
          courses: [
            { courseId, courseName: "初一上", lectures: [summary] },
            {
              courseId: otherCourseId,
              courseName: "初一下",
              lectures: [summary],
            },
          ],
        },
      }).success,
    ).toBe(true);
    // 空双视图合法（未加入任何课程 / 所在课程暂无可见讲义）
    expect(
      studentLectureListOkSchema.safeParse({
        ok: true,
        data: { lectures: [], courses: [] },
      }).success,
    ).toBe(true);
    // 缺 courses 字段被拒（双视图是必填结构）
    expect(
      studentLectureListOkSchema.safeParse({
        ok: true,
        data: { lectures: [summary] },
      }).success,
    ).toBe(false);
  });

  it("讲义详情查询参数：courseId 可选、非 UUID 被拒", () => {
    expect(studentLectureDetailQuerySchema.safeParse({}).success).toBe(true);
    expect(
      studentLectureDetailQuerySchema.safeParse({ courseId }).success,
    ).toBe(true);
    expect(
      studentLectureDetailQuerySchema.safeParse({ courseId: "not-uuid" })
        .success,
    ).toBe(false);
  });

  it("讲义详情成功壳：课程上下文 + 本课配套练习（D8）", () => {
    expect(
      studentLectureDetailOkSchema.safeParse({
        ok: true,
        data: {
          id: summary.id,
          title: summary.title,
          kind: "lecture",
          markdown: "# 第1讲 有理数\n\n## 一、正数与负数\n",
          updatedAt: summary.updatedAt,
          courseId,
          courseName: "初一上",
          companionUnits: [
            { id: "有理数小练", title: "有理数小练", questionCount: 4 },
          ],
          // T7.7：教师辅助能力有效启用集（讲义 steps 渲染遵循开关）
          enabledCapabilities: ["steps", "ink"],
        },
      }).success,
    ).toBe(true);
    // companionUnits 可为空数组（无可见配套）；courseId/courseName 必填（D5 只经课程可见）
    expect(
      studentLectureDetailOkSchema.safeParse({
        ok: true,
        data: {
          id: summary.id,
          title: summary.title,
          kind: "lecture",
          markdown: "# 第1讲 有理数\n",
          updatedAt: summary.updatedAt,
          courseId,
          courseName: "初一上",
          companionUnits: [],
          enabledCapabilities: ["steps", "ink"],
        },
      }).success,
    ).toBe(true);
  });

  it("讲义详情：markdown 为空串、缺课程上下文被拒", () => {
    const base = {
      id: summary.id,
      title: summary.title,
      kind: "lecture",
      updatedAt: summary.updatedAt,
      courseId,
      courseName: "初一上",
      companionUnits: [],
    } as const;
    expect(
      studentLectureDetailSchema.safeParse({ ...base, markdown: "" }).success,
    ).toBe(false);
    expect(
      studentLectureDetailSchema.safeParse({
        ...base,
        markdown: "# 第1讲 有理数\n",
        courseId: undefined,
      }).success,
    ).toBe(false);
  });

  // ---------- 2026-10 讲练一体：kind=lesson 的学生讲义详情安全投影 ----------

  it("kind=lesson 详情：markdown 恒 null + companionUnits 恒空（嵌入单元隐藏；讲练内容只经 lesson/start 下发）", () => {
    const parsed = studentLectureDetailSchema.parse({
      id: summary.id,
      title: summary.title,
      kind: "lesson",
      // 讲练页原文不下发（题块含 [[答案]]/:::solution/:::hint，防泄露根基）
      markdown: null,
      updatedAt: summary.updatedAt,
      courseId,
      courseName: "初一上",
      companionUnits: [],
      enabledCapabilities: ["steps", "ink"],
    });
    expect(parsed.markdown).toBeNull();
    expect(parsed.companionUnits).toEqual([]);
  });

  it("kind=lesson 交叉不变式：markdown 非 null、companionUnits 非空均拒绝", () => {
    const lessonBase = {
      id: summary.id,
      title: summary.title,
      kind: "lesson",
      markdown: null,
      updatedAt: summary.updatedAt,
      courseId,
      courseName: "初一上",
      companionUnits: [],
      enabledCapabilities: ["steps", "ink"],
    } as const;
    // markdown 携带原文 → 拒绝（讲练页原文绝不进学生端响应）
    expect(
      studentLectureDetailSchema.safeParse({
        ...lessonBase,
        markdown: "# 第1讲 有理数讲练\n\n::::question\n……\n::::",
      }).success,
    ).toBe(false);
    // companionUnits 非空 → 拒绝（题目已在页内，嵌入单元不重复出现）
    expect(
      studentLectureDetailSchema.safeParse({
        ...lessonBase,
        companionUnits: [
          { id: "有理数讲练", title: "有理数讲练", questionCount: 1 },
        ],
      }).success,
    ).toBe(false);
  });

  it("kind=lecture 形态不变：markdown 非 null；markdown=null 拒绝", () => {
    const lectureBase = {
      id: summary.id,
      title: summary.title,
      kind: "lecture",
      markdown: "# 第1讲 有理数\n",
      updatedAt: summary.updatedAt,
      courseId,
      courseName: "初一上",
      companionUnits: [],
      enabledCapabilities: ["steps", "ink"],
    } as const;
    expect(studentLectureDetailSchema.parse(lectureBase).kind).toBe("lecture");
    // 纯讲义 markdown 恒非 null
    expect(
      studentLectureDetailSchema.safeParse({ ...lectureBase, markdown: null })
        .success,
    ).toBe(false);
    // 缺 kind → 拒绝（必填）
    const { kind: _omitKind, ...withoutKind } = lectureBase;
    void _omitKind;
    expect(studentLectureDetailSchema.safeParse(withoutKind).success).toBe(
      false,
    );
  });
});

describe("教师讲义详情契约（T1.12；讲练一体 2026-10 增 kind）", () => {
  const base = {
    id: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
    title: "第1讲 有理数",
    markdown: "# 第1讲 有理数\n\n正文",
    updatedAt: "2026-09-20T10:00:00.000Z",
  } as const;

  it("kind 必填：缺省被拒，lecture/lesson 合法（编辑抽屉按 kind 选 lint 语境）", () => {
    expect(lectureDetailSchema.safeParse(base).success).toBe(false);
    expect(
      lectureDetailSchema.safeParse({ ...base, kind: "lecture" }).success,
    ).toBe(true);
    expect(
      lectureDetailSchema.safeParse({ ...base, kind: "lesson" }).success,
    ).toBe(true);
    expect(
      lectureDetailSchema.safeParse({ ...base, kind: "mixed" }).success,
    ).toBe(false);
  });
});

// ---------- T2A.3：导入只进资源库 + 批量导入 + 动作清单 ----------

describe("T2A.3 导入请求扩展（folderId/folderName/batchId/addToCourse）", () => {
  const base = { markdown: "# 内容", filename: "练习.md" };

  it("preview/commit 接受 folderId（null = 未归类）与 sourcePath", () => {
    expect(
      importPreviewRequestSchema.safeParse({
        ...base,
        folderId: null,
        sourcePath: "chapter1/练习.md",
      }).success,
    ).toBe(true);
    expect(
      importCommitRequestSchema.safeParse({
        ...base,
        folderId: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
        sourcePath: "练习.md",
      }).success,
    ).toBe(true);
  });

  it("folderId 非 UUID / 非 null 被拒", () => {
    expect(
      importPreviewRequestSchema.safeParse({ ...base, folderId: "练习" })
        .success,
    ).toBe(false);
  });

  it("folderName 非空、batchId UUID、addToCourse 形态校验", () => {
    expect(
      importCommitRequestSchema.safeParse({
        ...base,
        folderName: "第一章",
        batchId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c66",
        addToCourse: {
          courseId: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
          visible: false,
        },
      }).success,
    ).toBe(true);
    expect(
      importCommitRequestSchema.safeParse({ ...base, folderName: "  " })
        .success,
    ).toBe(false);
    expect(
      importCommitRequestSchema.safeParse({
        ...base,
        addToCourse: { courseId: "abc", visible: true },
      }).success,
    ).toBe(false);
  });

  it("replaceLectureId（P2a）preview/commit 同字段：合法 UUID 可选通过，非 UUID 被拒", () => {
    // preview 与 commit 是同一入口语义（commit 经 extend 继承同名字段）
    expect(
      importPreviewRequestSchema.safeParse({
        ...base,
        replaceLectureId: "0b6f18ae-6d9a-4d0e-8b7c-9b1b1b1b1b1b",
      }).success,
    ).toBe(true);
    expect(
      importCommitRequestSchema.safeParse({
        ...base,
        replaceLectureId: "0b6f18ae-6d9a-4d0e-8b7c-9b1b1b1b1b1b",
      }).success,
    ).toBe(true);
    expect(importPreviewRequestSchema.safeParse(base).success).toBe(true);
    expect(
      importPreviewRequestSchema.safeParse({
        ...base,
        replaceLectureId: "lec-2",
      }).success,
    ).toBe(false);
    expect(
      importCommitRequestSchema.safeParse({
        ...base,
        replaceLectureId: "lec-2",
      }).success,
    ).toBe(false);
  });
});

describe("T2A.3 preview 响应扩展（动作清单 + warning）", () => {
  const data = {
    summary: {
      unitCount: 1,
      lectureCount: 0,
      questionCount: 1,
      typeDistribution: { judge: 1 },
    },
    issues: [],
    actions: [
      {
        kind: "updateUnit",
        title: "练习四",
        unitId: "练习四",
        folderName: "第一章",
        restore: false,
        questions: { inserted: 1, updated: 2, kept: 3 },
      },
      {
        kind: "createLecture",
        title: "第1讲",
        unitId: null,
        folderName: null,
        restore: true,
      },
    ],
    warnings: [
      {
        code: "UNIT_USED_BY_OPEN_ASSIGNMENTS",
        message: "该单元被 2 个未截止作业使用",
      },
    ],
  };

  it("动作清单与 warning 结构通过；动作 kind 非法被拒", () => {
    expect(importPreviewDataSchema.safeParse(data).success).toBe(true);
    expect(
      importPreviewDataSchema.safeParse({
        ...data,
        actions: [{ ...data.actions[0], kind: "deleteUnit" }],
      }).success,
    ).toBe(false);
  });

  it("actions/warnings 缺省时解析为空数组（兼容旧响应消费方）", () => {
    const r = importPreviewDataSchema.safeParse({
      summary: data.summary,
      issues: [],
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.actions).toEqual([]);
      expect(r.data.warnings).toEqual([]);
    }
  });

  it("warning code 非法被拒", () => {
    expect(
      importPreviewDataSchema.safeParse({
        ...data,
        warnings: [{ code: "SOMETHING", message: "x" }],
      }).success,
    ).toBe(false);
  });
});

describe("T2A.3 commit 响应：courseId 可空（不再自动建默认课程）", () => {
  const data = {
    importId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c66",
    courseId: null,
    folderId: null,
    units: [],
    lectures: [],
    questions: { inserted: 0, updated: 0 },
  };

  it("courseId/folderId 均可为 null（导入只进资源库，未归类）", () => {
    expect(importCommitDataSchema.safeParse(data).success).toBe(true);
    expect(importCommitOkSchema.safeParse({ ok: true, data }).success).toBe(
      true,
    );
    expect(
      importCommitDataSchema.safeParse({
        ...data,
        folderId: "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      }).success,
    ).toBe(true);
  });
});

describe("T2A.3 preview-batch 与批次回看契约", () => {
  const request = {
    folderId: null,
    autoFolderBySubdir: true,
    files: [
      { path: "chapter1/练习.md", markdown: "# 内容" },
      { path: "chapter1/讲义.md", markdown: "# 讲义" },
    ],
  };

  it("请求体：files 非空数组、autoFolderBySubdir 必填", () => {
    expect(importPreviewBatchRequestSchema.safeParse(request).success).toBe(
      true,
    );
    expect(
      importPreviewBatchRequestSchema.safeParse({ ...request, files: [] })
        .success,
    ).toBe(false);
    expect(
      importPreviewBatchRequestSchema.safeParse({
        folderId: null,
        files: request.files,
      }).success,
    ).toBe(false);
  });

  it("响应：每文件目标文件夹 + 单文件预览 + 跨文件冲突 + hasError", () => {
    const data = {
      files: [
        {
          path: "chapter1/练习.md",
          folderId: null,
          folderName: "chapter1",
          folderToCreate: true,
          preview: {
            summary: {
              unitCount: 1,
              lectureCount: 0,
              questionCount: 1,
              typeDistribution: { judge: 1 },
            },
            issues: [lintIssue],
            actions: [],
            warnings: [],
          },
          conflicts: [
            {
              code: "DUPLICATE_UNIT_ID",
              message: "与「b.md」都定义了单元「练习四」",
              otherPath: "b.md",
            },
          ],
          hasError: true,
        },
      ],
    };
    expect(importPreviewBatchDataSchema.safeParse(data).success).toBe(true);
  });

  it("批次回看：imports 留档行 + 反序列化报告；空批次合法", () => {
    const data = {
      batchId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c66",
      files: [
        {
          importId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c67",
          filename: "练习.md",
          sourcePath: "chapter1/练习.md",
          folderId: null,
          createdAt: "2026-09-27T00:00:00.000Z",
          report: {
            importId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c67",
            courseId: null,
            folderId: null,
            units: [],
            lectures: [],
            questions: { inserted: 1, updated: 0 },
          },
        },
      ],
    };
    expect(importBatchDataSchema.safeParse(data).success).toBe(true);
    expect(
      importBatchDataSchema.safeParse({
        batchId: data.batchId,
        files: [],
      }).success,
    ).toBe(true);
  });
});

// ---------- 2026-10-15：summary/commit 增文档 kind（可选，讲练页单件事呈现依据） ----------

describe("importSummary/importCommitData 的 kind 字段（可选增量）", () => {
  it("summary 携带 kind=lesson 通过；缺省（旧载荷/旧留档）也通过", () => {
    const base = {
      unitCount: 1,
      lectureCount: 1,
      questionCount: 10,
      typeDistribution: { choice: 10 },
    };
    expect(
      importSummarySchema.safeParse({ ...base, kind: "lesson" }).success,
    ).toBe(true);
    expect(importSummarySchema.safeParse(base).success).toBe(true);
    expect(
      importSummarySchema.safeParse({ ...base, kind: "unknown" }).success,
    ).toBe(false);
  });

  it("commit data 携带 kind=lesson 通过；缺省（历史留档 JSON）也通过", () => {
    const base = {
      importId: "5b0b7ba4-6c07-4a5e-9df7-3b1e0d0b5c67",
      courseId: null,
      folderId: null,
      units: [],
      lectures: [],
      questions: { inserted: 0, updated: 10 },
    };
    expect(
      importCommitDataSchema.safeParse({ ...base, kind: "lesson" }).success,
    ).toBe(true);
    expect(importCommitDataSchema.safeParse(base).success).toBe(true);
  });
});

// ---------- tt-06b / QM-05：导入预览材料/组增量 + 材料/组编辑契约 ----------

describe("QM-05 导入预览与材料/组编辑契约增量", () => {
  const summaryBase = {
    unitCount: 1,
    lectureCount: 0,
    questionCount: 5,
    typeDistribution: { choice: 5 },
  };

  it("summary 携带 materialCount/groupCount（可选增量；缺省兼容旧载荷）", () => {
    expect(
      importSummarySchema.safeParse({
        ...summaryBase,
        materialCount: 1,
        groupCount: 1,
      }).success,
    ).toBe(true);
    expect(importSummarySchema.safeParse(summaryBase).success).toBe(true);
    expect(
      importSummarySchema.safeParse({ ...summaryBase, materialCount: -1 })
        .success,
    ).toBe(false);
  });

  it("动作枚举含材料/组四 kind；材料动作 title 用 id 兜底（min(1) 不放宽）", () => {
    const action = {
      kind: "updateMaterial",
      title: "材料 mat-u1-1",
      unitId: "u1",
      folderName: null,
      restore: false,
    };
    expect(
      importPreviewDataSchema.safeParse({
        summary: summaryBase,
        issues: [],
        actions: [action],
        warnings: [],
      }).success,
    ).toBe(true);
    expect(
      importPreviewDataSchema.safeParse({
        summary: summaryBase,
        issues: [],
        actions: [{ ...action, kind: "createGroup", title: "题组 grp-u1-1" }],
        warnings: [],
      }).success,
    ).toBe(true);
  });

  it("预览 warning 枚举新增 REF_QUESTION_IN_QUESTION / MATERIAL_MOVED_ACROSS_UNITS", () => {
    const data = {
      summary: summaryBase,
      issues: [],
      actions: [],
      warnings: [
        {
          code: "REF_QUESTION_IN_QUESTION",
          message:
            "题内 ::ref{question=q1} 是无效写法：子题引用只能写在组内；该行不会进入题干也不会建立引用",
        },
        {
          code: "MATERIAL_MOVED_ACROSS_UNITS",
          message:
            "材料「mat-1」将从单元「甲」移动到单元「乙」，3 处引用仍指向该材料",
        },
      ],
    };
    expect(importPreviewDataSchema.safeParse(data).success).toBe(true);
    expect(
      importPreviewDataSchema.safeParse({
        ...data,
        warnings: [{ code: "NOT_A_CODE", message: "x" }],
      }).success,
    ).toBe(false);
  });

  it("材料/组详情、编辑请求与受影响引用契约", () => {
    const detail = materialDetailSchema.safeParse({
      id: "mat-u1-1",
      unitId: "u1",
      title: "给定资料",
      sourceMd: "::::material{id=mat-u1-1}\n正文\n::::",
      version: 2,
      updatedAt: "2026-10-24T08:00:00.000Z",
    });
    expect(detail.success).toBe(true);
    // title 可缺省（材料无 title 属性）
    expect(
      materialDetailSchema.safeParse({
        id: "mat-u1-1",
        unitId: "u1",
        sourceMd: "…",
        version: 1,
        updatedAt: "2026-10-24T08:00:00.000Z",
      }).success,
    ).toBe(true);

    expect(
      materialUpdateRequestSchema.safeParse({ sourceMd: "::::material{…}" })
        .success,
    ).toBe(true);
    expect(
      materialUpdateRequestSchema.safeParse({ sourceMd: "" }).success,
    ).toBe(false);

    const update = materialUpdateDataSchema.safeParse({
      id: "mat-u1-1",
      version: 3,
      updatedAt: "2026-10-24T09:00:00.000Z",
      affectedRefs: [
        { ownerKind: "group", ownerId: "grp-u1-1", refOrder: 0 },
        { ownerKind: "question", ownerId: "u1-2", refOrder: 0 },
      ],
    });
    expect(update.success).toBe(true);

    expect(
      materialDeleteDataSchema.safeParse({
        id: "mat-u1-1",
        deletedAt: "2026-10-24T09:00:00.000Z",
        affectedRefs: [],
      }).success,
    ).toBe(true);

    const groupDetail = questionGroupDetailSchema.safeParse({
      id: "grp-u1-1",
      unitId: "u1",
      label: "1～5",
      sourceMd: "::::group{id=grp-u1-1}\n…\n::::",
      version: 1,
      updatedAt: "2026-10-24T08:00:00.000Z",
    });
    expect(groupDetail.success).toBe(true);

    expect(
      questionGroupUpdateDataSchema.safeParse({
        id: "grp-u1-1",
        version: 2,
        updatedAt: "2026-10-24T09:00:00.000Z",
        affectedQuestionIds: ["u1-1", "u1-2"],
      }).success,
    ).toBe(true);
    expect(
      questionGroupDeleteDataSchema.safeParse({
        id: "grp-u1-1",
        deletedAt: "2026-10-24T09:00:00.000Z",
        affectedQuestionIds: [],
      }).success,
    ).toBe(true);
  });
});
