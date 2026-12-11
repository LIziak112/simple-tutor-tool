import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type LintIssue, lintIssueSchema } from "@tutor/contract";
import { describe, expect, it } from "vitest";
import { lintDocument } from "./lint";

/**
 * T1.5 linter 测试（测试先行：先于 lint/ 实现编写）。
 * 夹具：samples/lint/ 每条规则一个反例文件；samples/v2/ 三份合法样例 0 issue（夹具质量回归）。
 */

const lintDir = "../../../../samples/lint/";
const sampleDir = "../../../../samples/v2/";

function load(...segments: string[]): string {
  return readFileSync(
    fileURLToPath(new URL([...segments].join("/"), import.meta.url)),
    "utf8",
  );
}

const codes = (issues: readonly LintIssue[]): string[] =>
  issues.map((i) => i.code);
const issueOf = (
  issues: readonly LintIssue[],
  code: string,
): LintIssue | undefined => issues.find((i) => i.code === code);

/** 行数组拼 md，便于按行号断言 */
const md = (lines: readonly string[]): string => lines.join("\n");

describe("lintDocument：samples/lint/ 反例夹具", () => {
  it("01 缺 frontmatter：MISSING_FRONTMATTER @1，无误报", () => {
    const { issues } = lintDocument(load(lintDir, "01-missing-frontmatter.md"));
    expect(codes(issues)).toEqual(["MISSING_FRONTMATTER"]);
    expect(issueOf(issues, "MISSING_FRONTMATTER")).toMatchObject({
      level: "error",
      line: 1,
    });
  });

  it("02 缺 kind：MISSING_KIND @2（围栏行+1），无误报", () => {
    const { issues } = lintDocument(load(lintDir, "02-missing-kind.md"));
    expect(codes(issues)).toEqual(["MISSING_KIND"]);
    expect(issueOf(issues, "MISSING_KIND")).toMatchObject({
      level: "error",
      line: 2,
    });
  });

  it("03 未知题型：透传 INVALID_QUESTION_ATTRS 与 UNKNOWN_QUESTION_TYPE，均在题目开栏行", () => {
    const { issues } = lintDocument(
      load(lintDir, "03-unknown-question-type.md"),
    );
    expect(codes(issues)).toEqual([
      "INVALID_QUESTION_ATTRS",
      "UNKNOWN_QUESTION_TYPE",
    ]);
    for (const issue of issues) {
      expect(issue.line).toBe(7);
      expect(issue.level).toBe("error");
    }
  });

  it("04 选择题正确项：CHOICE_NO_CORRECT @8/@24，CHOICE_MULTIPLE_CORRECT @16", () => {
    const { issues } = lintDocument(load(lintDir, "04-choice-correct.md"));
    expect(issues).toHaveLength(3);
    expect(issueOf(issues, "CHOICE_NO_CORRECT")).toMatchObject({
      line: 7,
      level: "error",
    });
    expect(issueOf(issues, "CHOICE_MULTIPLE_CORRECT")).toMatchObject({
      line: 15,
      level: "error",
    });
    const lines = codes(issues);
    expect(lines.filter((c) => c === "CHOICE_NO_CORRECT")).toHaveLength(2);
    expect(issueOf(issues.slice(1), "CHOICE_NO_CORRECT")?.line).toBe(23);
    // 多个 [x] 的 message 列出行号，方便「复制错误给 AI」修正
    expect(issueOf(issues, "CHOICE_MULTIPLE_CORRECT")?.message).toContain("18");
  });

  it("05 填空无空：FILL_NO_BLANK @8", () => {
    const { issues } = lintDocument(load(lintDir, "05-fill-no-blank.md"));
    expect(codes(issues)).toEqual(["FILL_NO_BLANK"]);
    expect(issues[0]).toMatchObject({ level: "error", line: 7 });
    expect(issues[0]?.fix).toBeDefined();
  });

  it("06 判断题：JUDGE_INVALID_ANSWER @9（[[对]]），JUDGE_MULTIPLE_MARKERS @18（第二个标记）", () => {
    const { issues } = lintDocument(
      load(lintDir, "06-judge-invalid-answer.md"),
    );
    expect(issues).toHaveLength(2);
    expect(issueOf(issues, "JUDGE_INVALID_ANSWER")).toMatchObject({
      level: "error",
      line: 8,
    });
    expect(issueOf(issues, "JUDGE_INVALID_ANSWER")?.fix).toContain("[[正确]]");
    expect(issueOf(issues, "JUDGE_MULTIPLE_MARKERS")).toMatchObject({
      level: "warning",
      line: 17,
    });
  });

  it("07 题目 id 重复：DUPLICATE_QUESTION_ID @12（后出现的题），message 指出首次出现行", () => {
    const { issues } = lintDocument(
      load(lintDir, "07-duplicate-question-id.md"),
    );
    expect(codes(issues)).toEqual(["DUPLICATE_QUESTION_ID"]);
    expect(issues[0]).toMatchObject({ level: "error", line: 11 });
    expect(issues[0]?.message).toContain("q1");
    expect(issues[0]?.message).toContain("7");
  });

  it("08 hint/solution/answer 在题目外：@12/@16/@20，均 error", () => {
    const { issues } = lintDocument(
      load(lintDir, "08-hint-solution-outside.md"),
    );
    expect(codes(issues)).toEqual([
      "HINT_OUTSIDE_QUESTION",
      "SOLUTION_OUTSIDE_QUESTION",
      "ANSWER_OUTSIDE_QUESTION",
    ]);
    expect(issues[0]?.line).toBe(11);
    expect(issues[1]?.line).toBe(15);
    expect(issues[2]?.line).toBe(19);
    for (const issue of issues) expect(issue.level).toBe("error");
  });

  it("09 未注册指令：@11/@16/@18 均 warning，近似名建议 tps→tip、hints→hint、boxx→box", () => {
    const { issues } = lintDocument(load(lintDir, "09-unknown-directive.md"));
    expect(issues).toHaveLength(3);
    expect(issueOf(issues, "UNKNOWN_DIRECTIVE")).toMatchObject({
      level: "warning",
      line: 10,
    });
    expect(issueOf(issues, "UNKNOWN_DIRECTIVE")?.message).toContain(":::tip");
    const second = issues.find((i) => i.line === 15);
    expect(second?.code).toBe("UNKNOWN_DIRECTIVE");
    expect(second?.message).toContain("::hint");
    const third = issues.find((i) => i.line === 17);
    expect(third?.code).toBe("UNKNOWN_DIRECTIVE");
    expect(third?.message).toContain(":::box");
  });

  it("10 属性校验：image 缺 src @9 为 error；fold 未知属性 titel @11 为 warning 且建议 title", () => {
    const { issues } = lintDocument(
      load(lintDir, "10-invalid-directive-attrs.md"),
    );
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      code: "INVALID_DIRECTIVE_ATTRS",
      level: "error",
      line: 8,
    });
    expect(issues[0]?.message).toContain("src");
    expect(issues[1]).toMatchObject({
      code: "INVALID_DIRECTIVE_ATTRS",
      level: "warning",
      line: 10,
    });
    expect(issues[1]?.message).toContain("titel");
    expect(issues[1]?.message).toContain("title");
  });

  it("11 未闭合容器：UNCLOSED_CONTAINER @8，error", () => {
    const { issues } = lintDocument(load(lintDir, "11-unclosed-container.md"));
    expect(codes(issues)).toEqual(["UNCLOSED_CONTAINER"]);
    expect(issues[0]).toMatchObject({ level: "error", line: 8 });
    expect(issues[0]?.message).toContain("warning");
    expect(issues[0]?.fix).toBeDefined();
  });

  it("12 指令位置：example 出现在 question 内 → DIRECTIVE_NOT_ALLOWED_HERE @11 warning", () => {
    const { issues } = lintDocument(
      load(lintDir, "12-directive-not-allowed-here.md"),
    );
    expect(codes(issues)).toEqual(["DIRECTIVE_NOT_ALLOWED_HERE"]);
    expect(issues[0]).toMatchObject({ level: "warning", line: 10 });
    expect(issues[0]?.message).toContain("example");
  });

  it("13 公式 \\left/\\right 跨段不配对：MATH_LEFT_RIGHT_UNBALANCED @11 ×2 error，无误报", () => {
    const { issues } = lintDocument(load(lintDir, "13-math-left-right.md"));
    expect(codes(issues)).toEqual([
      "MATH_LEFT_RIGHT_UNBALANCED",
      "MATH_LEFT_RIGHT_UNBALANCED",
    ]);
    for (const issue of issues) {
      expect(issue.level).toBe("error");
      expect(issue.line).toBe(11);
    }
  });

  it("14 折叠/逐步揭晓容器内的 H2/H3：HEADING_IN_CONTAINER @11 与 @21 error，H4 与容器外不报", () => {
    const { issues } = lintDocument(
      load(lintDir, "14-heading-in-container.md"),
    );
    expect(codes(issues)).toEqual([
      "HEADING_IN_CONTAINER",
      "HEADING_IN_CONTAINER",
    ]);
    expect(issues[0]).toMatchObject({ level: "error", line: 11 });
    expect(issues[0]?.message).toContain("fold");
    expect(issues[1]).toMatchObject({ level: "error", line: 21 });
    expect(issues[1]?.message).toContain("step");
    for (const issue of issues) expect(issue.fix).toBeDefined();
  });

  it("14b question/columns 内的 H2/H3 不报（题目容器内容另行抽取、始终渲染）", () => {
    const { issues } = lintDocument(
      md([
        "---",
        "kind: practice",
        "---",
        "",
        "::::question{type=solve}",
        "计算。",
        "",
        ":::columns",
        "## 列内标题（columns 始终渲染，不报）",
        ":::",
        "::::",
      ]),
    );
    expect(codes(issues).filter((c) => c === "HEADING_IN_CONTAINER")).toEqual(
      [],
    );
  });

  it("18 原始 HTML：RAW_HTML @8（块级 table 连同后续行）与 @20（行内 <u> 开闭聚合为一条），均 warning", () => {
    const { issues } = lintDocument(load(lintDir, "18-raw-html.md"));
    expect(codes(issues)).toEqual(["RAW_HTML", "RAW_HTML"]);
    expect(issueOf(issues, "RAW_HTML")).toMatchObject({
      level: "warning",
      line: 8,
    });
    const inline = issues[1];
    expect(inline).toMatchObject({ level: "warning", line: 20 });
    // message 列出该行涉及的标签（行内 <u>/</u> 两个节点聚合去重）
    expect(issueOf(issues, "RAW_HTML")?.message).toContain("table");
    expect(inline?.message).toContain("u");
    expect(inline?.fix).toContain("管道");
  });

  it("全部夹具的 issue 均符合 LintIssue 契约（level/line/column/code/message）", () => {
    for (const name of [
      "01-missing-frontmatter.md",
      "02-missing-kind.md",
      "03-unknown-question-type.md",
      "04-choice-correct.md",
      "05-fill-no-blank.md",
      "06-judge-invalid-answer.md",
      "07-duplicate-question-id.md",
      "08-hint-solution-outside.md",
      "09-unknown-directive.md",
      "10-invalid-directive-attrs.md",
      "11-unclosed-container.md",
      "12-directive-not-allowed-here.md",
      "13-math-left-right.md",
      "14-heading-in-container.md",
      "15-math-spacing-outside.md",
      "16-table-pipe-split.md",
      "17-blank-marker-dollar.md",
      "18-raw-html.md",
    ]) {
      const { issues } = lintDocument(load(lintDir, name));
      for (const issue of issues) {
        expect(
          lintIssueSchema.safeParse(issue).success,
          `${name} ${issue.code}`,
        ).toBe(true);
      }
    }
  });
});

describe("lintDocument：合法样例 0 issue（夹具质量回归）", () => {
  it.each([
    ["练习样例.md", "practice"],
    ["讲义样例.md", "lecture"],
    ["混合样例.md", "mixed"],
  ] as const)("samples/v2/%s（kind=%s）issues 为空", (name, kind) => {
    const { parsed, issues } = lintDocument(load(sampleDir, name));
    expect(issues).toEqual([]);
    expect(parsed.frontmatter?.kind).toBe(kind);
  });
});

describe("lintDocument：空练习守卫（PRACTICE_NO_QUESTIONS，决策 10 后补）", () => {
  it("显式声明 kind: practice 但正文没有任何 ::::question 容器 → error（防止静默空导入）", () => {
    const result = lintDocument(
      md([
        "---",
        "kind: practice",
        "unit: 练习四",
        "---",
        "",
        "只有一段普通正文。",
      ]),
    );
    expect(codes(result.issues)).toContain("PRACTICE_NO_QUESTIONS");
    const issue = issueOf(result.issues, "PRACTICE_NO_QUESTIONS");
    expect(issue?.level).toBe("error");
    expect(issue?.line).toBe(1);
  });

  it("旧版 v1 正文被补上 frontmatter 后（决策 10 删除转换后的现实路径）→ 报 PRACTICE_NO_QUESTIONS 而非静默空导入", () => {
    const result = lintDocument(
      md([
        "---",
        "kind: practice",
        "unit: 练习四",
        "---",
        "",
        "#### 题 1（★）",
        "【题型】判断",
        "判断：1+1=2。",
        "",
        "<!-- ANSWER: 正确 -->",
      ]),
    );
    expect(codes(result.issues)).toContain("PRACTICE_NO_QUESTIONS");
  });

  it("lecture / mixed 不受影响；无 frontmatter 文档不重复报（MISSING_FRONTMATTER 已拦）", () => {
    const lecture = lintDocument(
      md(["---", "kind: lecture", "---", "", "# 第1讲", "", "正文。"]),
    );
    expect(codes(lecture.issues)).not.toContain("PRACTICE_NO_QUESTIONS");
    const noFrontmatter = lintDocument("#### 题 1（★）\n【题型】判断\n");
    expect(codes(noFrontmatter.issues)).toEqual(["MISSING_FRONTMATTER"]);
  });
});

describe("lintDocument：解析层 issue 透传与合并", () => {
  it("透传不重复报：未知题型只出现一次 UNKNOWN_QUESTION_TYPE / INVALID_QUESTION_ATTRS", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=essay}",
      "写一篇作文。",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(
      codes(issues).filter((c) => c === "UNKNOWN_QUESTION_TYPE"),
    ).toHaveLength(1);
    expect(
      codes(issues).filter((c) => c === "INVALID_QUESTION_ATTRS"),
    ).toHaveLength(1);
  });

  it("解析层与规则层 issue 合并后按（行、列、code）稳定排序", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      ":::hint",
      "游离提示",
      ":::",
      "",
      "::::question{type=essay}",
      "作文题",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    // 规则层的 HINT_OUTSIDE_QUESTION（第 6 行）排在解析层 issue（第 10 行）之前
    expect(codes(issues)).toEqual([
      "HINT_OUTSIDE_QUESTION",
      "INVALID_QUESTION_ATTRS",
      "UNKNOWN_QUESTION_TYPE",
    ]);
    expect(issues[0]?.line).toBe(6);
  });

  it("parsed.issues 与顶层 issues 同步为完整合并结果", () => {
    const text = load(lintDir, "04-choice-correct.md");
    const { parsed, issues } = lintDocument(text);
    expect(parsed.issues).toEqual(issues);
  });

  it("纯函数：同输入重复调用结果一致", () => {
    const text = load(lintDir, "06-judge-invalid-answer.md");
    expect(lintDocument(text)).toEqual(lintDocument(text));
  });
});

describe("lintDocument：ParseOptions 透传（导入分析传入文件名场景，方案 §7 第 3 步）", () => {
  const noUnit = md([
    "---",
    "kind: practice",
    "---",
    "",
    "::::question{type=judge difficulty=1}",
    "$0$ 是正数。[[错误]]",
    "::::",
  ]);

  it("lintDocument(md, {fallbackUnitId}) 的 options 透传到 parseDocument：单元锚定文件名并出现 UNIT_FROM_FALLBACK", () => {
    const { parsed, issues } = lintDocument(noUnit, {
      fallbackUnitId: "有理数练习",
    });
    expect(parsed.units[0]?.id).toBe("有理数练习");
    expect(codes(issues)).toContain("UNIT_FROM_FALLBACK");
    expect(issueOf(issues, "UNIT_FROM_FALLBACK")?.level).toBe("warning");
  });

  it("不传 options：行为与现状一致（兜底字面量、无 UNIT_FROM_FALLBACK）", () => {
    const { parsed, issues } = lintDocument(noUnit);
    expect(parsed.units[0]?.id).toBe("unit");
    expect(issues).toEqual([]);
  });
});

describe("lintDocument：题目规则补充", () => {
  it("选择题题干完全没有选项：CHOICE_NO_CORRECT，message 提示补任务列表", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=choice difficulty=1}",
      "选一个最合适的。",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["CHOICE_NO_CORRECT"]);
    expect(issues[0]?.line).toBe(6);
    expect(issues[0]?.message).toContain("选项");
  });

  it("多选题多个正确项合法：0 issue", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=multi difficulty=2}",
      "选。",
      "",
      "- [x] 甲",
      "- [x] 乙",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(issues).toEqual([]);
  });

  it("填空题只写了空标记 [[ ]]：解析层已报 INVALID_BLANK_MARKER，linter 不再重复报 FILL_NO_BLANK", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=fill}",
      "补全：[[ ]]。",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["INVALID_BLANK_MARKER"]);
  });

  it("判断题只写了空标记 [[ ]]：同上不重复报 JUDGE_INVALID_ANSWER", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=judge}",
      "判断。[[ ]]",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["INVALID_BLANK_MARKER"]);
  });

  it("判断题完全没有标记：JUDGE_INVALID_ANSWER 报在题目开栏行", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=judge difficulty=1}",
      "$1$ 是正数。",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["JUDGE_INVALID_ANSWER"]);
    expect(issues[0]?.line).toBe(6);
  });

  it("显式 id 与缺省 id 冲突：DUPLICATE_QUESTION_ID 报在后一题（缺省生成那题）", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=judge id=练习-2}",
      "一。[[正确]]",
      "::::",
      "",
      "::::question{type=judge}",
      "二。[[正确]]",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["DUPLICATE_QUESTION_ID"]);
    expect(issues[0]?.line).toBe(10);
    expect(issues[0]?.message).toContain("练习-2");
    expect(issues[0]?.message).toContain("6");
  });
});

describe("lintDocument：指令规则补充", () => {
  it("无相近候选的未知指令：提示查规范文档，不给 fix", () => {
    const text = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::zzzzzz",
      "x",
      ":::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["UNKNOWN_DIRECTIVE"]);
    expect(issues[0]?.message).toContain("规范");
    expect(issues[0]?.message).not.toContain("你是不是想用");
    expect(issues[0]?.fix).toBeUndefined();
  });

  it("step 出现在 steps 之外：DIRECTIVE_NOT_ALLOWED_HERE", () => {
    const text = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ':::step{title="第 1 步"}',
      "内容",
      ":::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["DIRECTIVE_NOT_ALLOWED_HERE"]);
    expect(issues[0]).toMatchObject({ level: "warning", line: 7 });
    expect(issues[0]?.message).toContain("steps");
  });

  it("col 出现在 columns 之外：DIRECTIVE_NOT_ALLOWED_HERE", () => {
    const text = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::col",
      "内容",
      ":::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["DIRECTIVE_NOT_ALLOWED_HERE"]);
    expect(issues[0]?.line).toBe(7);
  });

  it(":mark 出现在 :::steps 内：祖先链命中 lecture，合法（0 issue）", () => {
    const text = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      "::::steps",
      ':::step{title="第 1 步"}',
      "看 :mark[这里]{color=red}。",
      ":::",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(issues).toEqual([]);
  });

  it("hint / solution 在讲义正文合法（0 issue）；answer 在讲义报 ANSWER_OUTSIDE_QUESTION", () => {
    const hintInLecture = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::hint",
      "提示内容",
      ":::",
    ]);
    expect(lintDocument(hintInLecture).issues).toEqual([]);

    const solutionInLecture = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::solution",
      "解析内容",
      ":::",
    ]);
    expect(lintDocument(solutionInLecture).issues).toEqual([]);

    const answerInLecture = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::answer",
      "42",
      ":::",
    ]);
    const { issues } = lintDocument(answerInLecture);
    expect(codes(issues)).toEqual(["ANSWER_OUTSIDE_QUESTION"]);
    expect(issues[0]).toMatchObject({ level: "error", line: 7 });
  });

  it("mixed 讲义段落中的 solution 合法（0 issue）", () => {
    const text = md([
      "---",
      "kind: mixed",
      "unit: 随堂练习",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::solution",
      "解析内容",
      ":::",
    ]);
    expect(lintDocument(text).issues).toEqual([]);
  });

  it("fold 出现在 question 内：DIRECTIVE_NOT_ALLOWED_HERE（fold 仅讲义正文可用）", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=solve difficulty=3}",
      "计算。",
      "",
      ':::fold{title="拓展"}',
      "内容",
      ":::",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["DIRECTIVE_NOT_ALLOWED_HERE"]);
    expect(issues[0]?.line).toBe(9);
  });

  it("lesson 讲练页：题目嵌套在版式容器内 → error QUESTION_NESTED_IN_LESSON（嵌套题不入题库，原文含答案/详解会随 md 段下发学生端，安全红线）；mixed 同写法维持既有 warning", () => {
    const lessonText = md([
      "---",
      "kind: lesson",
      "unit: 随堂练习",
      "---",
      "",
      "# 第1讲 正数与负数",
      "",
      ":::box",
      "边栏说明。",
      "",
      "::::question{type=choice difficulty=1}",
      "$-5$ 的相反数是（　）",
      "",
      "- [x] $5$",
      "- [ ] $-5$",
      "",
      ":::solution",
      "只有符号不同，故相反数是 $5$。",
      ":::",
      "::::",
      ":::",
    ]);
    const lesson = lintDocument(lessonText);
    const issue = issueOf(lesson.issues, "QUESTION_NESTED_IN_LESSON");
    expect(issue?.level).toBe("error");
    expect(issue?.line).toBe(11);

    // mixed 同构写法：既有 warning 行为零变化（存量文档兼容，DSL 只增不改）
    const mixed = lintDocument(
      lessonText.replace("kind: lesson", "kind: mixed"),
    );
    expect(codes(mixed.issues)).not.toContain("QUESTION_NESTED_IN_LESSON");
    expect(issueOf(mixed.issues, "DIRECTIVE_NOT_ALLOWED_HERE")?.level).toBe(
      "warning",
    );
  });

  it("lesson/mixed：材料/组嵌套在版式容器内 → error MATERIAL/GROUP_NESTED_IN_CONTAINER（嵌套容器不抽取、不剔除，原文含 [[答案]]/槽位标记会随讲义段落原样下发学生端，安全红线）；practice 同写法零新增 issue；顶层材料/组不误报", () => {
    const nested = md([
      "---",
      "kind: lesson",
      "unit: 随堂练习",
      "---",
      "",
      "# 第1讲 资料分析",
      "",
      // 嵌套写法：外层容器围栏比内层长（remark-directive 语义，同 question 包 options）
      ":::::box",
      "边栏里的长材料。",
      "",
      '::::material{id=mat-1 title="嵌套材料"}',
      "正文含答案。第 {{slot-1}} 空。",
      "",
      "[[参考答案甲]]",
      "::::",
      "",
      "::::group{id=grp-1}",
      "::ref{question=q1}",
      "::::",
      ":::::",
      "",
      "::::question{type=judge id=q1}",
      "$0$ 是最小的正整数。[[错误]]",
      "::::",
    ]);
    const lesson = lintDocument(nested);
    expect(
      issueOf(lesson.issues, "MATERIAL_NESTED_IN_CONTAINER"),
    ).toMatchObject({ level: "error", line: 11 });
    expect(issueOf(lesson.issues, "GROUP_NESTED_IN_CONTAINER")).toMatchObject({
      level: "error",
      line: 17,
    });

    // mixed 同构写法同样 error（两 kind 都覆盖：mixed 讲义段落学生同样可读）
    const mixed = lintDocument(nested.replace("kind: lesson", "kind: mixed"));
    expect(issueOf(mixed.issues, "MATERIAL_NESTED_IN_CONTAINER")?.level).toBe(
      "error",
    );
    expect(issueOf(mixed.issues, "GROUP_NESTED_IN_CONTAINER")?.level).toBe(
      "error",
    );

    // practice 无讲义正文学生下发面，维持既有行为（零新增 code）
    const practice = lintDocument(
      nested.replace("kind: lesson", "kind: practice"),
    );
    expect(codes(practice.issues)).not.toContain(
      "MATERIAL_NESTED_IN_CONTAINER",
    );
    expect(codes(practice.issues)).not.toContain("GROUP_NESTED_IN_CONTAINER");

    // 顶层材料/组（DSL 支持的唯一形态）不误报
    const topLevel = lintDocument(
      md([
        "---",
        "kind: lesson",
        "unit: 随堂练习",
        "---",
        "",
        "# 第1讲 资料分析",
        "",
        '::::material{id=mat-1 title="某省粮食生产"}',
        "粮食总产量三千万吨。",
        "::::",
        "",
        "::::group{id=grp-1}",
        "::ref{question=q1}",
        "::::",
        "",
        "::::question{type=judge id=q1}",
        "$0$ 是最小的正整数。[[错误]]",
        "::::",
      ]),
    );
    expect(
      codes(topLevel.issues).filter((c) => c.endsWith("_NESTED_IN_CONTAINER")),
    ).toEqual([]);
  });

  it("lesson/mixed：讲义正文（题块外）裸 [[…]] → error BLANK_MARKER_OUTSIDE_QUESTION（答案原文随 md 段下发学生端，UI 空框不抵消 API 级泄露）；题目内不误报；材料内由 MATERIAL_CONTAINS_ANSWER 单报；lecture/practice 不加严", () => {
    const lessonText = md([
      "---",
      "kind: lesson",
      "unit: 随堂练习",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      "正文讲解。请填 [[参考答案]]。",
      "",
      ":::fold",
      "折叠讲解里的 [[提示答案]]。",
      ":::",
      "",
      "::::question{type=fill id=q1}",
      "$|-5|=$ [[5]]",
      "::::",
    ]);
    const lesson = lintDocument(lessonText);
    const markers = lesson.issues.filter(
      (i) => i.code === "BLANK_MARKER_OUTSIDE_QUESTION",
    );
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({ level: "error", line: 8 });
    expect(markers[1]?.line).toBe(11);
    // 题目内 [[…]] 是合法判分标记（fill 识别到空位），零误报
    expect(issueOf(lesson.issues, "FILL_NO_BLANK")).toBeUndefined();

    // mixed 同口径：讲义段落学生同样可读，泄露机理与 lesson 完全一致
    const mixed = lintDocument(
      lessonText.replace("kind: lesson", "kind: mixed"),
    );
    expect(issueOf(mixed.issues, "BLANK_MARKER_OUTSIDE_QUESTION")?.level).toBe(
      "error",
    );

    // 材料内 [[…]] 由 MATERIAL_CONTAINS_ANSWER 单报（error），不双报
    const material = lintDocument(
      md([
        "---",
        "kind: lesson",
        "unit: 随堂练习",
        "---",
        "",
        "# 第1讲 资料分析",
        "",
        '::::material{id=mat-1 title="材料"}',
        "材料正文 [[材料内答案]]。",
        "::::",
      ]),
    );
    expect(issueOf(material.issues, "MATERIAL_CONTAINS_ANSWER")?.level).toBe(
      "error",
    );
    expect(codes(material.issues)).not.toContain(
      "BLANK_MARKER_OUTSIDE_QUESTION",
    );

    // lecture 不加严：无题目语境，正文标记不构成未交卷答案泄露（显示层空框属渲染降级）
    const lecture = lintDocument(
      md([
        "---",
        "kind: lecture",
        "---",
        "",
        "# 第1讲 有理数",
        "",
        "正文讲解。请填 [[参考答案]]。",
      ]),
    );
    expect(codes(lecture.issues)).toEqual([]);
  });

  it("question 嵌套在 question 内：DIRECTIVE_NOT_ALLOWED_HERE；外层判断题同时报多标记 warning", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=judge}",
      "外层题。[[正确]]",
      "",
      "::::question{type=judge}",
      "内层题。[[错误]]",
      "::::",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toContain("DIRECTIVE_NOT_ALLOWED_HERE");
    expect(issueOf(issues, "DIRECTIVE_NOT_ALLOWED_HERE")?.line).toBe(9);
    expect(issueOf(issues, "JUDGE_MULTIPLE_MARKERS")?.line).toBe(10);
  });

  it("属性补充：graph 缺 fn error；mark color 非法 warning；image src 空串 error；fold title 空串 error", () => {
    const graphMissingFn = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      '::graph{range="-3,3"}',
    ]);
    const graphIssues = lintDocument(graphMissingFn).issues;
    expect(codes(graphIssues)).toEqual(["INVALID_DIRECTIVE_ATTRS"]);
    expect(graphIssues[0]).toMatchObject({ level: "error", line: 7 });
    expect(graphIssues[0]?.message).toContain("fn");

    const markBadColor = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      '看 :mark[这里]{color="purple"}。',
    ]);
    const markIssues = lintDocument(markBadColor).issues;
    expect(codes(markIssues)).toEqual(["INVALID_DIRECTIVE_ATTRS"]);
    expect(markIssues[0]?.level).toBe("warning");

    const imageEmptySrc = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      '::image{src=""}',
    ]);
    const imageIssues = lintDocument(imageEmptySrc).issues;
    expect(codes(imageIssues)).toEqual(["INVALID_DIRECTIVE_ATTRS"]);
    expect(imageIssues[0]?.level).toBe("error");

    const foldEmptyTitle = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      ":::fold{title}",
      "内容",
      ":::",
    ]);
    const foldIssues = lintDocument(foldEmptyTitle).issues;
    expect(codes(foldIssues)).toEqual(["INVALID_DIRECTIVE_ATTRS"]);
    expect(foldIssues[0]?.level).toBe("error");
  });
});

describe("lintDocument：image src 前缀校验（IMAGE_SRC_NOT_BLOBS，媒体管线第一单）", () => {
  const lectureImage = (src: string): string =>
    md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      `::image{src="${src}"}`,
    ]);

  it("外链 URL：warning，报在指令行，message/fix 指引上传并使用 blobs/media/ 路径", () => {
    const { issues } = lintDocument(
      lectureImage("https://cdn.example.com/fig.png"),
    );
    expect(codes(issues)).toEqual(["IMAGE_SRC_NOT_BLOBS"]);
    expect(issues[0]).toMatchObject({ level: "warning", line: 7, column: 1 });
    expect(issues[0]?.message).toContain("blobs/media/");
    expect(issues[0]?.message).toContain("外链");
    expect(issues[0]?.fix).toContain("blobs/media/");
  });

  it("非 blobs/ 开头的相对散路径：同样 warning", () => {
    const { issues } = lintDocument(lectureImage("images/fig-1.png"));
    expect(codes(issues)).toEqual(["IMAGE_SRC_NOT_BLOBS"]);
    expect(issues[0]?.level).toBe("warning");
  });

  it("blobs/ 前缀不触发：旧式 blobs/fig-1.png 与新式 blobs/media/<64 位哈希>.png 均 0 issue", () => {
    expect(lintDocument(lectureImage("blobs/fig-1.png")).issues).toEqual([]);
    expect(
      lintDocument(lectureImage(`blobs/media/${"9af3".padEnd(64, "0")}.png`))
        .issues,
    ).toEqual([]);
  });

  it("缺 src 只报 INVALID_DIRECTIVE_ATTRS error，不双报 IMAGE_SRC_NOT_BLOBS", () => {
    const { issues } = lintDocument(
      md([
        "---",
        "kind: lecture",
        "---",
        "",
        "# 第1讲 有理数",
        "",
        '::image{width="60%"}',
      ]),
    );
    expect(codes(issues)).toEqual(["INVALID_DIRECTIVE_ATTRS"]);
    expect(issues[0]?.level).toBe("error");
  });

  it("题目内（question 语境）的 image 同样受校验", () => {
    const { issues } = lintDocument(
      md([
        "---",
        "kind: practice",
        "unit: 练习",
        "---",
        "",
        "::::question{type=solve}",
        '::image{src="https://example.com/a.png"}',
        "::::",
      ]),
    );
    expect(codes(issues)).toEqual(["IMAGE_SRC_NOT_BLOBS"]);
    expect(issues[0]?.level).toBe("warning");
  });
});

describe("lintDocument：未闭合容器补充", () => {
  it("未闭合 question 会吞掉后续内容：栈内每个未闭合容器各报一条 UNCLOSED_CONTAINER", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=fill}",
      "计算：$1+1=$ [[2]]",
      "",
      ":::hint",
      "先想想。",
    ]);
    const { issues, parsed } = lintDocument(text);
    expect(codes(issues)).toEqual(["UNCLOSED_CONTAINER", "UNCLOSED_CONTAINER"]);
    expect(issues[0]?.line).toBe(6);
    expect(issues[1]?.line).toBe(9);
    // 解析层「尽量产出」：未闭合的 question 仍是顶层节点，题被解析（含其内部 hint；
    // 注意未闭合容器的最后一行内容会被既有切片逻辑截去，属 T1.3 行为，本 error 已阻断导入）
    expect(parsed.units[0]?.questions).toHaveLength(1);
    expect(parsed.units[0]?.questions[0]?.hints).toHaveLength(1);
  });

  it("代码块里的 ::: 不误报未闭合", () => {
    const text = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      "示例写法：",
      "",
      "```",
      ":::tip",
      "```",
      "",
      ':::tip{title="真容器"}',
      "内容",
      ":::",
    ]);
    const { issues } = lintDocument(text);
    expect(issues).toEqual([]);
  });
});

describe("lintDocument：原始 HTML 补充（RAW_HTML）", () => {
  it("代码块与行内代码里的 HTML 是代码内容，不报 RAW_HTML", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "::::question{type=fill id=q3}",
      "看下面的 HTML：",
      "",
      "```html",
      "<table><tr><td>data</td></tr></table>",
      "```",
      "",
      "行内代码 `<div>` 也不算。标签名是 [[div]]",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(issues).toEqual([]);
  });

  it("块级 HTML 节点跨多行时只报起始行；同一行多个开闭标签聚合并去重", () => {
    const text = md([
      "---",
      "kind: lecture",
      "unit: 讲义",
      "---",
      "",
      "# 第1讲 结构",
      "",
      "<table>",
      "<tr><td>a</td><td>b</td></tr>",
      "</table>",
      "",
      "下一段。",
    ]);
    const { issues } = lintDocument(text);
    // 块级 HTML 从 <table> 行起到空行前是一个节点；起始行 8，message 聚合 table、tr、td
    expect(codes(issues)).toEqual(["RAW_HTML"]);
    expect(issues[0]).toMatchObject({ level: "warning", line: 8, column: 1 });
    expect(issues[0]?.message).toContain("table");
    expect(issues[0]?.message).toContain("td");
  });

  it("HTML 注释不报：注释本就不该渲染，是作者注记而非渲染错误", () => {
    const text = md([
      "---",
      "kind: lecture",
      "unit: 讲义",
      "---",
      "",
      "# 第1讲 结构",
      "",
      "<!-- 待补充例题 -->",
      "",
      "正文。",
    ]);
    const { issues } = lintDocument(text);
    expect(issues).toEqual([]);
  });
});

describe("lintDocument：frontmatter practice 推荐（M5-D1）", () => {
  it("kind: lecture 带 practice → warning PRACTICE_NOT_APPLICABLE @2（围栏行+1），无其他 issue", () => {
    const text = md([
      "---",
      "kind: lecture",
      "practice:",
      "  layout: single",
      "---",
      "",
      "# 第1讲 讲义",
      "",
      "正文。",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["PRACTICE_NOT_APPLICABLE"]);
    expect(issueOf(issues, "PRACTICE_NOT_APPLICABLE")).toMatchObject({
      level: "warning",
      line: 2,
      column: 1,
    });
    expect(issueOf(issues, "PRACTICE_NOT_APPLICABLE")?.message).toContain(
      "practice/mixed",
    );
  });

  it("kind: lesson 带 practice → 同款 warning（讲练页不生效）", () => {
    const text = md([
      "---",
      "kind: lesson",
      "practice:",
      "  feedback: after_attempt",
      "---",
      "",
      "# 第1讲 讲练",
      "",
      "::::question{type=judge}",
      "[[正确]]",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["PRACTICE_NOT_APPLICABLE"]);
    expect(issueOf(issues, "PRACTICE_NOT_APPLICABLE")?.level).toBe("warning");
  });

  it("kind: practice / mixed 带 practice → 0 issue；空对象也合法", () => {
    const practice = md([
      "---",
      "kind: practice",
      "unit: 推荐练习",
      "practice:",
      "  layout: single",
      "  feedback: per_question",
      "---",
      "",
      "::::question{type=judge}",
      "[[正确]]",
      "::::",
    ]);
    expect(lintDocument(practice).issues).toEqual([]);
    const mixed = md([
      "---",
      "kind: mixed",
      "unit: 推荐混合",
      "practice: {}",
      "---",
      "",
      "# 第1讲 混合",
      "",
      "::::question{type=judge}",
      "[[正确]]",
      "::::",
    ]);
    expect(lintDocument(mixed).issues).toEqual([]);
  });

  it("practice 枚举非法 → 既有 schema error 路径 INVALID_FRONTMATTER（阻断导入）", () => {
    const text = md([
      "---",
      "kind: practice",
      "unit: 坏推荐",
      "practice:",
      "  feedback: immediate",
      "---",
      "",
      "::::question{type=judge}",
      "[[正确]]",
      "::::",
    ]);
    const { issues } = lintDocument(text);
    expect(codes(issues)).toEqual(["INVALID_FRONTMATTER"]);
    expect(issueOf(issues, "INVALID_FRONTMATTER")?.level).toBe("error");
    expect(issueOf(issues, "INVALID_FRONTMATTER")?.message).toContain(
      "practice.feedback",
    );
  });
});

describe("被列表或表格吞掉的结束围栏", () => {
  it("代码、数学块、行内代码、正常表格和实际闭合围栏不误报", () => {
    const markdown = md([
      "---",
      "kind: lecture",
      "---",
      "",
      "# 结束围栏示例",
      "",
      "::::box",
      "- 列表内的代码：",
      "",
      "  ```text",
      "  :::",
      "  ```",
      "",
      "  $$",
      "  :::",
      "  $$",
      "",
      "  `第一行",
      "  :::",
      "  最后一行`",
      "",
      "  :::tip",
      "  合法的列表内指令。",
      "  :::",
      "",
      "| 语法 | 说明 |",
      "| --- | --- |",
      "| `:::` | |",
      "| ::: | 结束标记 |",
      "",
      "::::",
      "",
    ]);
    expect(codes(lintDocument(markdown).issues)).not.toContain(
      "MISPLACED_CONTAINER_FENCE",
    );
  });
});

it("列表里的表格吞掉围栏时，只在原位报一条表格错误", () => {
  const markdown = md([
    "---",
    "kind: lecture",
    "---",
    "",
    "# 列表里的表格",
    "",
    ":::box",
    "10. 列表项",
    "",
    "    | 表头 | 说明 |",
    "    | --- | --- |",
    "    | 数据 | 说明 |",
    "    :::",
    "",
    ":::",
    "",
  ]);
  expect(lintDocument(markdown).issues).toMatchObject([
    {
      level: "error",
      code: "MISPLACED_CONTAINER_FENCE",
      line: 13,
      column: 5,
      message: expect.stringContaining("表格"),
    },
  ]);
});

describe("PR-6 回归：lesson 自动补 id 查重与假数学块未闭合围栏", () => {
  it("kind: lesson 首题无 id + 后两题同 id=dup 必报 DUPLICATE_QUESTION_ID", () => {
    const markdown = md([
      "---",
      "kind: lesson",
      "unit: 讲练单元",
      "---",
      "",
      "# 第1讲 有理数",
      "",
      "::::question{type=judge}",
      "第一题无显式 id。[[正确]]",
      "::::",
      "",
      "::::question{type=judge id=dup}",
      "第二题显式 dup。[[正确]]",
      "::::",
      "",
      "::::question{type=judge id=dup}",
      "第三题重复 dup。[[错误]]",
      "::::",
    ]);
    const { issues } = lintDocument(markdown);
    const dupIssues = issues.filter((i) => i.code === "DUPLICATE_QUESTION_ID");
    expect(dupIssues).toHaveLength(1);
    expect(dupIssues[0]).toMatchObject({
      level: "error",
      code: "DUPLICATE_QUESTION_ID",
      line: 16,
    });
    expect(dupIssues[0]?.message).toContain("dup");
    expect(dupIssues[0]?.message).toContain("12");
  });

  it("$$1+1=2$$。 后未闭合 ::::question 必报 UNCLOSED_CONTAINER 且解析不截断末行", () => {
    const markdown = md([
      "---",
      "kind: practice",
      "unit: 练习",
      "---",
      "",
      "$$1+1=2$$。",
      "",
      "::::question{type=judge}",
      "第一行题干",
      "末行正文不截断 [[正确]]",
    ]);
    const result = lintDocument(markdown);
    expect(codes(result.issues)).toContain("UNCLOSED_CONTAINER");
    expect(result.parsed.units[0]?.questions[0]?.stemMd).toBe(
      "第一行题干\n末行正文不截断 [[正确]]",
    );
  });
});
