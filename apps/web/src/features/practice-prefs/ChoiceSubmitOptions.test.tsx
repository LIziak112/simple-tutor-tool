import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render-with-portal";
import { ChoiceSubmitOptions } from "./ChoiceSubmitOptions";

describe("ChoiceSubmitOptions", () => {
  it("切换单选提交方式并遵守禁用状态", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ChoiceSubmitOptions value={false} onChange={onChange} disabled={false} />,
    );
    fireEvent.click(screen.getByLabelText("选中即提交"));
    expect(onChange).toHaveBeenCalledWith(true);

    rerender(
      <ChoiceSubmitOptions value={true} onChange={onChange} disabled={true} />,
    );
    expect(screen.getByLabelText("点提交按钮")).toBeDisabled();
  });
});
