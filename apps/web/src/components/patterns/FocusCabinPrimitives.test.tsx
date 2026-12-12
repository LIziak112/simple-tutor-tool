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
    expect(p1).toHaveAttribute("data-current", "true");
    expect(p1).toHaveAttribute("data-status", "submitted");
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

  it("enforces zero filter classes and 44×44px coarse-pointer targets across QuestionPillStrip and FocusCabinHeader back controls", () => {
    const { rerender } = render(
      <QuestionPillStrip
        size="sm"
        items={[
          { id: "c1", index: 0, ariaLabel: "正确题", status: "correct" },
          { id: "c2", index: 1, ariaLabel: "错误题", status: "incorrect" },
          { id: "c3", index: 2, ariaLabel: "待批题", status: "pending" },
        ]}
      />,
    );

    for (const label of ["正确题", "错误题", "待批题"]) {
      const pill = screen.getByRole("button", { name: label });
      const tokens = pill.className.split(/\s+/);
      expect(pill.className).not.toMatch(/brightness-|backdrop-blur|filter|transform/);
      expect(tokens).toContain("max-md:min-h-11");
      expect(tokens).toContain("max-md:min-w-11");
      expect(tokens).toContain("pointer-coarse:min-h-11");
      expect(tokens).toContain("pointer-coarse:min-w-11");
    }
    expect(screen.getByRole("button", { name: "正确题" }).className).toContain("hover:opacity-90");
    expect(screen.getByRole("button", { name: "错误题" }).className).toContain("hover:opacity-90");

    rerender(
      <QuestionPillStrip
        size="md"
        items={[{ id: "m1", index: 0, ariaLabel: "中号题号", status: "empty" }]}
      />,
    );
    const mdTokens = screen.getByRole("button", { name: "中号题号" }).className.split(/\s+/);
    expect(mdTokens).toContain("max-md:size-11");
    expect(mdTokens).toContain("pointer-coarse:size-11");

    const onBack = vi.fn();
    rerender(
      <MemoryRouter>
        <div>
          <FocusCabinHeader
            title="文字返回态"
            backHref="/s/wrong"
            backLabel="返回错题本"
          />
          <FocusCabinHeader
            title="紧凑图标返回态"
            compactBackIconOnly
            backAriaLabel="紧凑返回按钮"
            onBack={onBack}
          />
        </div>
      </MemoryRouter>,
    );

    const textBackTokens = screen.getByRole("link", { name: "返回错题本" }).className.split(/\s+/);
    expect(textBackTokens).toContain("max-md:min-h-11");
    expect(textBackTokens).toContain("pointer-coarse:min-h-11");
    expect(textBackTokens).not.toContain("max-md:min-h-10");

    const iconBackTokens = screen.getByRole("button", { name: "紧凑返回按钮" }).className.split(/\s+/);
    expect(iconBackTokens).toContain("max-md:size-11");
    expect(iconBackTokens).toContain("pointer-coarse:size-11");
  });

  it("separates current vs answered/verdict semantic tones using unified --brand tokens", () => {
    render(
      <QuestionPillStrip
        items={[
          { id: "r1", index: 0, ariaLabel: "当前正确题", status: "correct", current: true },
          { id: "r2", index: 1, ariaLabel: "当前错误题", status: "incorrect", current: true },
          { id: "r3", index: 2, ariaLabel: "当前已答题", status: "answered", current: true },
          { id: "r4", index: 3, ariaLabel: "其他已答题", status: "answered", current: false },
        ]}
      />,
    );
    const correctPill = screen.getByRole("button", { name: "当前正确题" });
    const incorrectPill = screen.getByRole("button", { name: "当前错误题" });
    const currentAnsweredPill = screen.getByRole("button", { name: "当前已答题" });
    const otherAnsweredPill = screen.getByRole("button", { name: "其他已答题" });

    expect(correctPill.className).toContain("--status-success-bg");
    expect(correctPill.className).toContain("--brand");
    expect(incorrectPill.className).toContain("--status-danger-bg");
    expect(incorrectPill.className).toContain("--brand");
    expect(currentAnsweredPill.className).toContain("bg-[var(--brand");
    expect(otherAnsweredPill.className).toContain("bg-[var(--brand-soft");
  });
});
