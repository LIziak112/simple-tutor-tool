import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ListItem } from "mdast";
import { SKIP, visit } from "unist-util-visit";
import { describe, expect, it } from "vitest";
import { parseDocument } from "./parse.ts";
import {
  displayStemMd,
  stemMdLeaksAnswers,
  stripOptionListMd,
  countStemBlankMarkers,
  studentStemMd,
} from "./public-stem.ts";
import {
  normalizeOptionTextForDedup,
  stripDuplicateChoiceOptionsFromStem,
} from "./choice-stem-dedup.ts";
import { mathifyAnswerText } from "./math-delimiters.ts";
import { processor } from "./shared.ts";

/**
 * 学生端题干投影单测（2026-10 选项内嵌泄露修复）：
 * - stripOptionListMd：按 AST 定位 GFM 任务列表项（与解析器 scanStem 同一谓词：
 *   listItem.checked 为布尔）整项剥除——含多行选项的续行，杜绝逐行正则的孤儿行；
 * - studentStemMd：学生端题干唯一入口 = 剥选项（options 另行下发时）+ [[答案]] 脱敏，
 *   投影后题干不得携带任何可判定答案的标记（[x] / 非空 [[…]]）；
 * - samples 语料属性测试：以解析器为 oracle——投影结果重新解析后提取不到任何答案，
 *   新的「秘密嵌进正文」语法一旦被解析器识别即自动纳入本测试守卫。
 */

/** 与解析器 scanStem 同口径：listItem.checked 为布尔即 GFM 任务列表项（选择题选项） */
function isTaskListItem(node: unknown): node is ListItem {
  return (
    typeof node === "object" &&
    node !== null &&
    (node as { type?: unknown }).type === "listItem" &&
    typeof (node as { checked?: unknown }).checked === "boolean"
  );
}

/** 非空填空/判断标记（math/code 子树外才算泄露，与 publicStemMd 同语义） */
const NON_EMPTY_MARKER_RE = /\[\[[^[\]]+\]\]/;

describe("stripOptionListMd（题干选项任务列表结构剥离）", () => {
  it("剥掉任务列表项整行（含正确项 [x]），保留题干与其余内容", () => {
    const stem =
      "一个算法应该具有（）等重要特性。\n\n- [ ] 可维护性\n- [x] 可行性与有穷性\n- [ ] 确定性\n- [ ] 可读性";
    expect(stripOptionListMd(stem)).toBe("一个算法应该具有（）等重要特性。");
  });

  it("多行选项的续行一并剥除（AST 按行区间定位，非逐行正则）", () => {
    const stem =
      "阅读代码：\n\n```c\nint m = 0;\n```\n\n- [x] 复杂度为 $O(n)$\n  当 n 翻倍时\n  运行时间随之翻倍\n- [ ] 复杂度为 $O(1)$";
    expect(stripOptionListMd(stem)).toBe("阅读代码：\n\n```c\nint m = 0;\n```");
  });

  it("有序列表写法 1. [ ] / 2. [x] 同样剥除", () => {
    expect(
      stripOptionListMd("下列正确的是（　）\n\n1. [ ] 甲\n2. [x] 乙"),
    ).toBe("下列正确的是（　）");
  });

  it("选项列表与后续段落之间的空行整理为单个分隔（不残留连续空行）", () => {
    const stem = "题干段。\n\n- [ ] 甲\n- [x] 乙\n\n再说明一句。";
    expect(stripOptionListMd(stem)).toBe("题干段。\n\n再说明一句。");
  });

  it("代码块内的 - [x] 不是任务列表项，不剥", () => {
    const stem = "补全代码：\n\n```\n- [x] 伪代码记号\n```\n\n如上。";
    expect(stripOptionListMd(stem)).toBe(stem);
  });

  it("转义写法与普通方括号列表不是任务列表项，不剥", () => {
    const stem = "已知：\n\n\\- \\[x\\] 转义写法\n\n- [备注] 普通列表项";
    expect(stripOptionListMd(stem)).toBe(stem);
  });

  it("无任务列表时原样返回同一字符串", () => {
    const stem = "计算 $[1,2]$ 的长度。\n\n已知：\n- 甲\n- 乙";
    expect(stripOptionListMd(stem)).toBe(stem);
  });

  it("不误删引用块、容器指令或前文非选项区的正常任务列表行", () => {
    const inBoxAndQuote = [
      "阅读排查清单：",
      "",
      "> - [ ] 检查电源",
      "> - [ ] 检查网线",
      "",
      ":::box{title=\"步骤\"}",
      "- [ ] 第一步",
      "- [ ] 第二步",
      ":::",
      "",
      "请选择首步（）",
      "",
      "- [x] 检查电源",
      "- [ ] 重启设备",
    ].join("\n");
    expect(stripOptionListMd(inBoxAndQuote)).toBe(
      [
        "阅读排查清单：",
        "",
        "> - [ ] 检查电源",
        "> - [ ] 检查网线",
        "",
        ":::box{title=\"步骤\"}",
        "- [ ] 第一步",
        "- [ ] 第二步",
        ":::",
        "",
        "请选择首步（）",
      ].join("\n"),
    );

    const twoTopLists = [
      "小明的待办清单：",
      "",
      "- [ ] 预习课文",
      "- [ ] 完成练习",
      "",
      "共有几项待办？",
      "",
      "- [ ] 1 项",
      "- [x] 2 项",
    ].join("\n");
    expect(stripOptionListMd(twoTopLists)).toBe(
      ["小明的待办清单：", "", "- [ ] 预习课文", "- [ ] 完成练习", "", "共有几项待办？"].join(
        "\n",
      ),
    );
  });
});

describe("studentStemMd（学生端题干唯一投影：剥选项 + 标记脱敏）", () => {
  it("choice：选项列表剥除、[[答案]] 脱敏，题干不含任何可判定答案的标记", () => {
    const projected = studentStemMd({
      stemMd: "若 $a=2$，则 $a^2=$ [[4]]，正确说法是（）\n\n- [ ] 甲\n- [x] 乙",
      options: [{ text: "甲" }, { text: "乙" }],
    });
    expect(projected).toBe("若 $a=2$，则 $a^2=$ [[]]，正确说法是（）");
  });

  it("fill（无 options）：题干完整保留、标记脱敏", () => {
    const stemMd = "计算：$(-3)+7=$ [[4]]；$(-2)+(-5)=$ [[-7]]。";
    expect(studentStemMd({ stemMd })).toBe(
      "计算：$(-3)+7=$ [[]]；$(-2)+(-5)=$ [[]]。",
    );
  });

  it("solve 题干中的合法任务清单（无 options 另行下发）不剥", () => {
    const stemMd = "按步骤排查：\n\n- [ ] 第一步\n- [ ] 第二步\n\n写出结论。";
    expect(studentStemMd({ stemMd })).toBe(stemMd);
  });
});

describe("displayStemMd（显示侧题干：选项另行渲染时剥内嵌列表）", () => {
  it("有 options 剥列表但不脱敏标记（[[答案]] 由 remark-blank 渲染为空框）", () => {
    expect(
      displayStemMd({
        stemMd: "计算 [[4]] 后选择（）\n\n- [ ] 甲\n- [x] 乙",
        options: [{ text: "甲" }, { text: "乙" }],
      }),
    ).toBe("计算 [[4]] 后选择（）");
  });

  it("无 options 原样返回", () => {
    const stemMd = "已知：\n- 甲\n- 乙";
    expect(displayStemMd({ stemMd })).toBe(stemMd);
  });
});

describe("samples 语料属性测试（解析器为 oracle：投影后提取不到任何答案）", () => {
  const corpusRoot = fileURLToPath(
    new URL("../../../../samples/", import.meta.url),
  );
  const files: Array<{ name: string; md: string }> = [];
  for (const dir of ["v2", "lint", "qm"]) {
    for (const entry of readdirSync(join(corpusRoot, dir))) {
      if (!entry.endsWith(".md")) continue;
      files.push({
        name: `${dir}/${entry}`,
        md: readFileSync(join(corpusRoot, dir, entry), "utf8"),
      });
    }
  }

  it("语料非空（练习/混合/讲义 + lint 反例均被属性测试覆盖）", () => {
    expect(files.length).toBeGreaterThanOrEqual(20);
  });

  it("每道题投影后：无任务列表项残留、无非空 [[…]] 标记泄露", () => {
    const violations: string[] = [];
    for (const { name, md } of files) {
      const parsed = parseDocument(md);
      for (const unit of parsed.units) {
        for (const question of unit.questions) {
          const projected = studentStemMd(question);
          if (stemMdLeaksAnswers(projected)) {
            violations.push(`${name} ${question.id}: stemMdLeaksAnswers 为 true`);
          }
          const tree = processor.parse(projected);
          visit(tree, (node) => {
            if (
              node.type === "math" ||
              node.type === "inlineMath" ||
              node.type === "code" ||
              node.type === "inlineCode"
            ) {
              return SKIP; // 公式/代码内的 [[…]] 是记号，与解析器/publicStemMd 同语义
            }
            if (isTaskListItem(node)) {
              violations.push(`${name} ${question.id}: 任务列表项残留`);
            }
            if (node.type === "text") {
              const value = (node as { value?: unknown }).value;
              if (
                typeof value === "string" &&
                NON_EMPTY_MARKER_RE.test(value)
              ) {
                violations.push(
                  `${name} ${question.id}: 非空标记泄露 ${value}`,
                );
              }
            }
            return undefined;
          });
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("行内材料引用的显示投影", () => {
  it("二十空完形真实样例：题号、绑定与原题保留，二十道公开题干均无引用指令", () => {
    const source = readFileSync(
      new URL("../../../../samples/qm/valid-03-二十空完形.md", import.meta.url),
      "utf8",
    );
    const questions = parseDocument(source).units.flatMap(
      (unit) => unit.questions,
    );
    expect(questions).toHaveLength(20);
    for (const [index, question] of questions.entries()) {
      expect(question.materialRefs).toHaveLength(1);
      expect(question.stemMd).toContain("::ref{");
      const projected = studentStemMd(question);
      expect(projected).toContain(`第 ${index + 1} 空`);
      expect(projected).not.toContain("::ref{");
      expect(stemMdLeaksAnswers(projected)).toBe(false);
    }
  });
  it("实体与转义不影响原文偏移，多个引用和带引号的属性均可移除", () => {
    const stemMd =
      '前文 &amp; \\* 第 1 空。::ref{material="mat-1" slot=slot-1} 第 2 空。::ref{material=mat-1 slot=slot-2} 后文。';
    expect(displayStemMd({ stemMd })).toBe(
      "前文 &amp; \\* 第 1 空。 第 2 空。 后文。",
    );
  });
  it("剥离合法引用但保留原文、编号与答案脱敏", () => {
    const question = {
      stemMd: "第 1 空。::ref{material=mat-1 slot=slot-1} 填 [[秘密]]。",
    };
    expect(displayStemMd(question)).toBe("第 1 空。 填 [[秘密]]。");
    expect(studentStemMd(question)).toBe("第 1 空。 填 [[]]。");
    expect(question.stemMd).toContain("::ref");
  });
  it("代码、公式、转义引用及不完整引用按正文保留", () => {
    const stemMd =
      "\u0060::ref{material=mat-1}\u0060\n\n$::ref{material=mat-2}$\n\n\\::ref{material=mat-3}\n\n文字 ::ref{slot=slot-1}";
    expect(displayStemMd({ stemMd })).toBe(stemMd);
  });
});

describe("stripDuplicateChoiceOptionsFromStem & countStemBlankMarkers（包层单源去重与区间填空扫描）", () => {
  it("studentStemMd 与 stripDuplicateChoiceOptionsFromStem 剥除末尾重复 A./B./C./D. 选项且保护代码块与更长清单", () => {
    const opts = [{ text: "$2x + 1$" }, { text: "$2x - 1$" }, { text: "$x^2$" }, { text: "$x - 1$" }];
    const withLettered = [
      "已知函数 $f(x) = 2x + 1$，则表达式为（）",
      "",
      "A. $2x + 1$",
      "B. $2x - 1$",
      "C. $x^2$",
      "D. $x - 1$",
    ].join("\n");
    expect(studentStemMd({ stemMd: withLettered, options: opts })).toBe(
      "已知函数 $f(x) = 2x + 1$，则表达式为（）",
    );
    expect(stripDuplicateChoiceOptionsFromStem(withLettered, opts)).toBe(
      "已知函数 $f(x) = 2x + 1$，则表达式为（）",
    );

    const longerChecklist = [
      "核查以下三项条件：",
      "- [ ] 条件零",
      "- [ ] 条件一",
      "- [ ] 条件二",
    ].join("\n");
    expect(stripDuplicateChoiceOptionsFromStem(longerChecklist, ["条件一", "条件二"])).toBe(
      longerChecklist,
    );
  });

  it("countStemBlankMarkers 借助 scanBlankMarkers 精确识别区间答案 [[[1,2]]] 并跳过公式内 $[[1,2]]$", () => {
    const stem = "设集合 $A = [[1,2]]$，则解集区间为 [[[1,2]]]，左闭右开区间为 [[[1,2)]]，普通空 [[3]]。";
    expect(countStemBlankMarkers(stem)).toBe(3);
  });
});

describe("TLA-ts 形式化审计回归：选项去重包裹符标点幂等与金额+裸 LaTeX 重入幂等", () => {
  it("normalizeOptionTextForDedup 与 stripDuplicateChoiceOptionsFromStem 对外层包裹符后的句末标点严格幂等且不贪婪吞并多段粗体", () => {
    expect(normalizeOptionTextForDedup("A. **$x + 1$**。", 0)).toBe("x + 1");
    expect(normalizeOptionTextForDedup("B. `x + 1`；", 1)).toBe("x + 1");
    expect(normalizeOptionTextForDedup("C. $$x + 1$$。", 2)).toBe("x + 1");
    expect(normalizeOptionTextForDedup("**甲** 与 **乙**。")).toBe("**甲** 与 **乙**");

    for (const raw of ["**$x + 1$**。", "`code`；", "$$2x$$。", "**甲** 与 **乙**。"]) {
      const once = normalizeOptionTextForDedup(raw);
      expect(normalizeOptionTextForDedup(once)).toBe(once);
    }

    const stemWithBoldPunct = [
      "选择正确表达式（）",
      "",
      "A. **$2x + 1$**。",
      "B. **$2x - 1$**；",
    ].join("\n");
    expect(
      stripDuplicateChoiceOptionsFromStem(stemWithBoldPunct, [
        "$2x + 1$",
        "$2x - 1$",
      ]),
    ).toBe("选择正确表达式（）");
  });

  it("mathifyAnswerText 在独立金额紧跟裸 LaTeX 时重入严格幂等，且不破坏合法数字开头行内公式", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["$10 \\frac{1}{2}", "$10 $\\frac{1}{2}$"],
      ["$19.99, x^2 + y_1", "$19.99, $x^2 + y_1$"],
      ["$10, $$x^2$$", "$10, $$x^2$$"],
      ["$10 \\text{ cm}$", "$10 \\text{ cm}$"],
      ["$2x$ = $y$", "$2x$ = $y$"],
      ["$10 - x$ = $20 - y$", "$10 - x$ = $20 - y$"],
    ];
    for (const [raw, expected] of cases) {
      const once = mathifyAnswerText(raw);
      expect(once).toBe(expected);
      expect(mathifyAnswerText(once)).toBe(expected);
    }
  });
});
