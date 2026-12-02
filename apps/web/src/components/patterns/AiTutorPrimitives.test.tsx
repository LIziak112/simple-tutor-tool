import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  TutorDrawerSurface,
  TutorMessageBubble,
  TutorStatusBanner,
} from "./AiTutorPrimitives";

describe("AiTutorPrimitives", () => {
  it("renders TutorDrawerSurface with zero backdrop-filter or transform classes", () => {
    render(
      <TutorDrawerSurface aria-label="AI 助教">
        <p>伴学内容</p>
      </TutorDrawerSurface>,
    );
    const aside = screen.getByRole("complementary", { name: "AI 助教" });
    expect(aside.className).toContain("bg-card");
    expect(aside.className).not.toContain("backdrop-blur");
    expect(aside.className).not.toContain("scale-");
  });

  it("renders TutorStatusBanner and TutorMessageBubble tones cleanly", () => {
    render(
      <div>
        <TutorStatusBanner tone="warning" role="status">
          排队处理中
        </TutorStatusBanner>
        <TutorMessageBubble speaker="student" label="我：">
          第一步为什么要配方？
        </TutorMessageBubble>
        <TutorMessageBubble speaker="assistant" label="AI：">
          观察二次项与一次项系数。
        </TutorMessageBubble>
      </div>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("排队处理中");
    expect(screen.getByText("第一步为什么要配方？")).toBeInTheDocument();
    expect(screen.getByText("观察二次项与一次项系数。")).toBeInTheDocument();
  });
});
