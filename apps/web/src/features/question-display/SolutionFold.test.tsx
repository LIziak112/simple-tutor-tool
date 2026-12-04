import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render-with-portal";
import { SolutionFold } from "./SolutionFold";

describe("SolutionFold", () => {
  it("展开与收起详解，无详解时展示空提示，未启用时隐藏", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <SolutionFold solutionMd="代入公式可得 $x = 2$。" onToggle={onToggle} />,
    );
    const btn = screen.getByRole("button", { name: "查看详解" });
    expect(btn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledWith("open");
    expect(btn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/代入公式可得/)).toBeInTheDocument();

    rerender(<SolutionFold solutionMd={null} />);
    expect(screen.getByText("这道题没有详解。")).toBeInTheDocument();

    const { container } = render(
      <SolutionFold solutionMd="隐藏内容" enabled={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
