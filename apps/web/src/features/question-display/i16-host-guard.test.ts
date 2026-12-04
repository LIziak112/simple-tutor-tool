import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sourceOf(relative: string): string {
  const candidates = [process.cwd(), join(process.cwd(), "apps/web")];
  for (const root of candidates) {
    try {
      return readFileSync(join(root, relative), "utf-8");
    } catch {
      // 试下一候选目录
    }
  }
  throw new Error(`找不到源文件 ${relative}（cwd=${process.cwd()}）`);
}

const ANSWER_KIND_BRANCH =
  /\.kind\s*(?:===|!==)\s*"(?:judge|choice|multi|fill|final)"/;
const QUESTION_TYPE_BRANCH =
  /\.type\s*(?:===|!==)\s*"(?:judge|choice|multi|fill|solve|apply|find-error)"/;

describe("I16 守护：迁移后宿主无答案 kind/题型字面量分支", () => {
  it.each([
    "src/features/question-display/QuestionSurface.tsx",
    "src/features/question-display/question-completion.ts",
    "src/features/student/wrong-questions-ui.tsx",
    "src/features/student/WrongQuestionCard.tsx",
  ])("%s 无 kind/题型判别", (relative) => {
    const source = sourceOf(relative);
    expect(
      ANSWER_KIND_BRANCH.test(source),
      `${relative} 不应出现答案 kind 字面量判别（呈现分支归登记表）`,
    ).toBe(false);
    expect(
      QUESTION_TYPE_BRANCH.test(source),
      `${relative} 不应出现题型字面量判别（呈现分支归登记表）`,
    ).toBe(false);
  });

  it("answer-format 兼容代理无 kind 分支（UA-01 起单行委托）", () => {
    const source = sourceOf("src/features/question-display/answer-format.ts");
    expect(ANSWER_KIND_BRANCH.test(source)).toBe(false);
  });
});
