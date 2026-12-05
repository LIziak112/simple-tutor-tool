import { describe, expect, it } from "vitest";
import { testPortalRoutes } from "@/test/portal-fixture";
import {
  memoAnchorHref,
  memoAnchorLabel,
  splitMemoTagInput,
} from "./memo-format";

/** 随笔界面小工具纯逻辑测试 */

describe("memo-format", () => {
  it("锚的文字与回链：题 → 作答页带 q；讲义 → 讲义页；无锚 → null", () => {
    const question = {
      kind: "question" as const,
      attemptId: "a1",
      questionId: "q 3",
      label: "第 3 题",
    };
    expect(memoAnchorLabel(question)).toBe("第 3 题");
    expect(memoAnchorHref(testPortalRoutes, question)).toBe(
      "/s/attempts/a1?q=q%203",
    );
    const lecture = {
      kind: "lecture" as const,
      lectureId: "l1",
      sectionId: null,
      label: "第二讲",
    };
    expect(memoAnchorLabel(lecture)).toBe("第二讲");
    expect(memoAnchorHref(testPortalRoutes, lecture)).toBe("/s/lectures/l1");
    expect(memoAnchorLabel({ kind: "none" })).toBeNull();
    expect(memoAnchorHref(testPortalRoutes, { kind: "none" })).toBeNull();
  });

  it("标签输入按逗号 / 空格 / 顿号切分并去重", () => {
    expect(splitMemoTagInput("易错, 疑问，待办、易错  疑问")).toEqual([
      "易错",
      "疑问",
      "待办",
    ]);
    expect(splitMemoTagInput("   ")).toEqual([]);
  });
});
