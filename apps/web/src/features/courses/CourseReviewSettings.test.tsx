import { REVIEW_TEMPLATE_PRESETS } from "@tutor/contract";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render-with-portal";
import { chooseSelectOption } from "@/test/select-test-utils";
import { CourseReviewSettings } from "./CourseReviewSettings";

const mutate = vi.hoisted(() => vi.fn());
vi.mock("./course-queries", () => ({
  useUpdateCourse: () => ({ isPending: false, isError: false, mutate }),
}));

it("课程考试类型可自填，显式模板和清空传到现有更新接口", async () => {
  const longformTitle =
    REVIEW_TEMPLATE_PRESETS.find((p) => p.id === "longform")?.title ?? "长文";
  render(<CourseReviewSettings courseId="course" />);
  fireEvent.change(screen.getByLabelText("考试类型（可自填）"), {
    target: { value: "自定义考试" },
  });
  await chooseSelectOption("默认复盘模板", longformTitle);
  fireEvent.click(screen.getByRole("button", { name: "保存复盘偏好" }));
  expect(mutate).toHaveBeenLastCalledWith(
    { examType: "自定义考试", reviewTemplateId: "longform" },
    expect.any(Object),
  );
  fireEvent.change(screen.getByLabelText("考试类型（可自填）"), {
    target: { value: "" },
  });
  await chooseSelectOption("默认复盘模板", "按考试类型和题型自动选择");
  fireEvent.click(screen.getByRole("button", { name: "保存复盘偏好" }));
  expect(mutate).toHaveBeenLastCalledWith(
    { examType: null, reviewTemplateId: null },
    expect.any(Object),
  );
});
