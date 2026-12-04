import type { StudentAnswer } from "@tutor/contract";
import { describe, expect, it, vi } from "vitest";
import {
  EnabledCapabilitiesProvider,
  toEnabledCapabilities,
  useEnabledCapabilities,
} from "@/features/capability/enabled-capabilities";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { prepareQuestion } from "@/features/question-display/prepare-question";
import { finalView } from "@/features/question-display/views/final";
import { fireEvent, render, screen } from "@/test/render-with-portal";

vi.mock("mathlive", () => {
  class FakeMathfield extends HTMLElement {
    static fontsDirectory: string | null = null;
    static soundsDirectory: string | null = null;
    getValue(): string {
      return this.getAttribute("value") ?? "";
    }
  }
  return { MathfieldElement: FakeMathfield };
});
vi.mock("mathlive/fonts.css", () => ({}));

const renderMd = (source: string) => render(<RichMarkdown source={source} />);

const STEPS_MD = `::::steps
:::step{title="第一步"}
先看条件。
:::
:::step{title="第二步"}
再代公式。
:::
:::step{title="第三步"}
得出结论。
:::
::::
`;

function InkCapabilityConsumer({
  onAnswer,
}: {
  onAnswer: (answer: StudentAnswer, defer?: boolean) => void;
}) {
  const { ink } = useEnabledCapabilities();
  const model = prepareQuestion(
    {
      id: "q-solve",
      type: "solve",
      stemMd: "计算题",
      knowledge: [],
      difficulty: 1,
      hintCount: 0,
    },
    "q-solve-scope",
  );
  if (model.kind !== "final") throw new Error("Expected final model");
  return (
    <div>
      {ink && (
        <>
          <button type="button">展开手写区</button>
          <button type="button">全屏作答</button>
        </>
      )}
      <finalView.Input
        model={model}
        answer={undefined}
        update={onAnswer}
        disabled={false}
      />
    </div>
  );
}

describe("enabled-capabilities Context", () => {
  it("toEnabledCapabilities：未提供/null 全启用；空数组全关；单项归一", () => {
    expect(toEnabledCapabilities(undefined)).toEqual({
      steps: true,
      ink: true,
    });
    expect(toEnabledCapabilities(null)).toEqual({ steps: true, ink: true });
    expect(toEnabledCapabilities([])).toEqual({ steps: false, ink: false });
    expect(toEnabledCapabilities(["steps"])).toEqual({
      steps: true,
      ink: false,
    });
    expect(toEnabledCapabilities(["ink"])).toEqual({
      steps: false,
      ink: true,
    });
  });

  it("无 Provider：steps 逐步揭晓照常（按钮在、逐个展开）——教师预览与旧载荷缺省", () => {
    renderMd(STEPS_MD);
    expect(screen.getByRole("button", { name: /显示下一步/ })).toBeTruthy();
    expect(screen.getByText("先看条件。")).toBeTruthy();
    expect(screen.queryByText("再代公式。")).toBeNull();
  });

  it("steps 关闭：全部步骤完整可见、无「显示下一步」按钮（不伪造 reveal）", () => {
    render(
      <EnabledCapabilitiesProvider value={{ steps: false, ink: true }}>
        <RichMarkdown source={STEPS_MD} />
      </EnabledCapabilitiesProvider>,
    );
    expect(screen.getByText("先看条件。")).toBeTruthy();
    expect(screen.getByText("再代公式。")).toBeTruthy();
    expect(screen.getByText("得出结论。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /显示下一步/ })).toBeNull();
  });
});

describe("ink 能力开关与最终答案输入隔离", () => {
  it("无 Provider：手写入口默认启用", () => {
    render(<InkCapabilityConsumer onAnswer={() => {}} />);
    expect(screen.getByRole("button", { name: "展开手写区" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "全屏作答" })).toBeTruthy();
  });

  it("ink 关闭：手写入口隐藏；最终答案输入保留可填写", () => {
    const onAnswer = vi.fn();
    render(
      <EnabledCapabilitiesProvider value={{ steps: true, ink: false }}>
        <InkCapabilityConsumer onAnswer={onAnswer} />
      </EnabledCapabilitiesProvider>,
    );
    expect(screen.queryByRole("button", { name: "展开手写区" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全屏作答" })).toBeNull();
    const input = screen.getByLabelText(/最终答案/);
    expect((input as HTMLInputElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: "42" } });
    expect(onAnswer).toHaveBeenCalledWith(
      { kind: "final", finalAnswer: "42" },
      true,
    );
  });
});
