import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptStickyActionBar } from "./AttemptStickyActionBar";
import { FocusCabinHeader } from "./FocusCabinHeader";
import { QuestionPillStrip } from "./QuestionPillStrip";

afterEach(() => {
  cleanup();
});

describe("Wave 2 Focus Cabin pure presentational primitives", () => {
  it("renders QuestionPillStrip buttons and anchor links with current location & flag markers", () => {
    const onSelect = vi.fn();
    render(
      <QuestionPillStrip
        onSelect={onSelect}
        items={[
          {
            id: "q1",
            index: 0,
            ariaLabel: "第 1 题（已提交）",
            status: "submitted",
            current: true,
          },
          {
            id: "q2",
            index: 1,
            ariaLabel: "第 2 题（未作答）",
            status: "empty",
            flagged: true,
            href: "#node-q2",
          },
          {
            id: "q3",
            index: 2,
            ariaLabel: "第 3 题（回答正确）",
            status: "correct",
          },
        ]}
      />,
    );

    const p1 = screen.getByRole("button", { name: "第 1 题（已提交）" });
    expect(p1).toHaveAttribute("aria-current", "location");
    fireEvent.click(p1);
    expect(onSelect).toHaveBeenCalledWith("q1");

    const p2 = screen.getByRole("link", { name: "第 2 题（未作答）" });
    expect(p2).toHaveAttribute("href", "#node-q2");
    fireEvent.click(p2);
    expect(onSelect).toHaveBeenCalledWith("q2");
  });

  it("renders FocusCabinHeader with back link, center pill strip, save status, and subbar", () => {
    render(
      <MemoryRouter>
        <FocusCabinHeader
          title="周中作业：绝对值几何意义与零点分段"
          subtitle="进度 2 / 8"
          backHref="/s/assignments"
          backLabel="返回作业"
          saveStatus={{ tone: "saved", label: "已保存" }}
          centerSlot={
            <QuestionPillStrip
              items={[
                {
                  id: "n1",
                  index: 0,
                  ariaLabel: "第 1 题",
                  status: "answered",
                  current: true,
                },
              ]}
            />
          }
          actionsSlot={<button type="button">AI 助教</button>}
          subbarSlot={<span>左右分栏</span>}
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByRole("heading", { name: "周中作业：绝对值几何意义与零点分段" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回作业" })).toHaveAttribute(
      "href",
      "/s/assignments",
    );
    expect(screen.getByRole("status")).toHaveTextContent("已保存");
    expect(screen.getByText("左右分栏")).toBeInTheDocument();
  });

  it("renders AttemptStickyActionBar in both fixed-bottom and inline-card variants without backdrop-filter", () => {
    const { container, rerender } = render(
      <AttemptStickyActionBar
        variant="fixed-bottom"
        progressText="已填写 5 / 8 题"
        progressRatio={5 / 8}
        noticesSlot={<span>离线中，已作答内容保存在本机</span>}
        actionsSlot={<button type="button">整卷交卷</button>}
      />,
    );

    const footer = container.querySelector("footer");
    expect(footer?.className).not.toContain("backdrop-blur");
    expect(screen.getByText("已填写 5 / 8 题")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("离线中");

    rerender(
      <AttemptStickyActionBar
        variant="inline-card"
        progressText="已交卷"
        actionsSlot={<button type="button">查看解析</button>}
      />,
    );
    expect(screen.getByRole("button", { name: "查看解析" })).toBeInTheDocument();
  });
});
