import { describe, expect, it } from "vitest";
import {
  CORRECTED_FENCE_LECTURE,
  MISPLACED_FENCE_LECTURE,
  MISPLACED_FENCE_POSITIONS,
} from "../../../../test-support/misplaced-fence-lecture.ts";
import { lintDocument } from "./lint";

// Keep the original historical regression and its assertions intact. Missing
// source must fail visibly here without preventing unrelated lint tests loading.
describe("被列表或表格吞掉的结束围栏", () => {
  it.each(["LF", "CRLF"])("9.27 讲义逐行定位误吞的围栏（%s）", (newline) => {
    const markdown =
      newline === "CRLF"
        ? MISPLACED_FENCE_LECTURE.replaceAll("\n", "\r\n")
        : MISPLACED_FENCE_LECTURE;
    const errors = lintDocument(markdown).issues.filter(
      (issue) => issue.level === "error",
    );
    expect(errors).toMatchObject(
      MISPLACED_FENCE_POSITIONS.map((position) => ({
        ...position,
        code: "MISPLACED_CONTAINER_FENCE",
        level: "error",
        fix: expect.any(String),
      })),
    );
    expect(errors[0]?.message).toContain("表格");
    expect(errors[1]?.message).toContain("列表");
  });

  it("修正同一份讲义后可通过校验", () => {
    expect(lintDocument(CORRECTED_FENCE_LECTURE).issues).toEqual([]);
  });
});
