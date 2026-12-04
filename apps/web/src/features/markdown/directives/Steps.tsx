import type { FoldDirectiveAttrs, StepDirectiveAttrs } from "@tutor/contract";
import { BookOpen, ChevronDown, KeyRound, Lightbulb } from "lucide-react";
import { Children, createContext, useContext, useState } from "react";
import { QuestionDslContext } from "@/features/question-display/question-render-context";
import { useEnabledCapabilities } from "@/features/capability/enabled-capabilities";
import { useDirectiveTelemetry } from "./session-context";
import { LabeledFold } from "./LabeledFold";
import type { DirectiveBaseProps, DirectiveProps } from "./types";

/**
 * 讲义互动指令：steps/step 逐步揭晓、fold 通用折叠、hint/answer/solution 预览折叠。
 * 教师端预览视角（T1.8 设计决策 3）；学生端的交互上报（T2.10 lecture_expand →
 * T4.0b directive_interact）经 DirectiveTelemetryContext 收集（无回调时 no-op，
 * 不影响 T1.8 行为）。index 一律用文档全局指令序号 docIndex（§4.3.3：展示编号
 * 按语义计数，区分不出同文档的多个同名指令个体）。
 */

/** 当前 steps 已揭晓到第几步；脱离 steps 使用时视为全部可见（兜底） */
const StepsRevealContext = createContext<number>(Number.POSITIVE_INFINITY);

/** 折叠类指令（fold/hint/solution）的开合遥测封装 */
function useFoldTelemetry(
  name: string,
  docIndex: number,
): ((action: "open" | "close") => void) | undefined {
  const report = useDirectiveTelemetry();
  if (report === null) return undefined;
  return (action: "open" | "close") => {
    report({ name, index: docIndex, action });
  };
}

/** ::::steps 逐步揭晓容器：第一步默认可见，「显示下一步」逐个展开（触控目标 ≥44px）。
 *  T7.7：教师关闭 steps 辅助能力时完整展开全部步骤、不渲染揭晓按钮——
 *  按钮（及其 reveal 遥测）不存在即无从触发，不伪造事件。 */
export function StepsDirective({ children, docIndex }: DirectiveBaseProps) {
  const [revealedCount, setRevealedCount] = useState(1);
  const { steps: stepsEnabled } = useEnabledCapabilities();
  const questionVersion = useContext(QuestionDslContext);
  const total = Children.count(children);
  const revealed =
    questionVersion === 4 || !stepsEnabled
      ? Number.POSITIVE_INFINITY
      : revealedCount;
  const remaining =
    questionVersion !== 4 && stepsEnabled ? total - revealedCount : 0;
  const reportTelemetry = useDirectiveTelemetry();
  const reveal = (): void => {
    // T4.0b（§4.3.3 修订）：reveal 的 payload 带容器身份 + 步序号两套编号
    // ——index=容器自己的文档全局序号（docIndex），step=容器内第几步（从 1 起）
    reportTelemetry?.({
      name: "steps",
      index: docIndex,
      step: revealedCount + 1,
      action: "reveal",
    });
    setRevealedCount((n) => n + 1);
  };
  return (
    <div data-slot="steps" className="my-4">
      <ol className="flex list-none flex-col gap-3 pl-0">
        <StepsRevealContext.Provider value={revealed}>
          {children}
        </StepsRevealContext.Provider>
      </ol>
      {remaining > 0 ? (
        <button
          type="button"
          disabled={questionVersion !== null}
          onClick={reveal}
          className="mt-3 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-border bg-background px-3 text-sm font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDown aria-hidden className="size-4" />
          显示下一步{remaining > 1 ? `（还剩 ${remaining} 步）` : ""}
        </button>
      ) : null}
    </div>
  );
}

/** :::step steps 中的一个步骤；title 缺省空串，按顺序显示「第 N 步」 */
export function StepDirective({
  index,
  attrs,
  children,
}: DirectiveProps<StepDirectiveAttrs>) {
  const revealed = useContext(StepsRevealContext);
  if (revealed < index) return null;
  const title = attrs.title.trim();
  return (
    <li
      data-slot="step"
      className="rounded-xl border border-border bg-background p-3"
    >
      <p className="mb-1.5 flex items-center gap-2 text-sm font-semibold">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
          {index}
        </span>
        {title || `第 ${index} 步`}
      </p>
      <div className="text-sm leading-7">{children}</div>
    </li>
  );
}

/** :::fold 通用折叠块，title 缺省「详情」（schema 缺省；trim 后为空的书写值同落缺省） */
export function FoldDirective({
  attrs,
  docIndex,
  children,
}: DirectiveProps<FoldDirectiveAttrs>) {
  const onToggle = useFoldTelemetry("fold", docIndex);
  const questionVersion = useContext(QuestionDslContext);
  return (
    <LabeledFold
      label={attrs.title.trim() || "详情"}
      onToggle={onToggle}
      fixed={
        questionVersion === null
          ? undefined
          : questionVersion === 4
            ? "open"
            : "closed"
      }
    >
      {children}
    </LabeledFold>
  );
}

/** :::hint 提示：题目内带序号（提示 N），讲义内不编号 */
export function HintDirective({
  index,
  docIndex,
  children,
}: DirectiveBaseProps) {
  const onToggle = useFoldTelemetry("hint", docIndex);
  const questionVersion = useContext(QuestionDslContext);
  return (
    <LabeledFold
      label={index > 0 ? `提示 ${index}` : "提示"}
      icon={<Lightbulb aria-hidden className="size-4 shrink-0 text-sky-500" />}
      onToggle={onToggle}
      fixed={questionVersion === null ? undefined : "closed"}
    >
      {children}
    </LabeledFold>
  );
}

/** :::answer 手写题最终答案（教师侧机密）：预览折叠 + 琥珀色标识（不上报，机密内容学生端不下发） */
export function AnswerDirective({ children }: DirectiveBaseProps) {
  const questionVersion = useContext(QuestionDslContext);
  return (
    <LabeledFold
      label="最终答案"
      tone="secret"
      fixed={questionVersion === null ? undefined : "closed"}
      icon={<KeyRound aria-hidden className="size-4 shrink-0 text-amber-600" />}
    >
      {children}
    </LabeledFold>
  );
}

/** :::solution 详解：预览折叠，交卷后才下发属学生端语义（本层不处理） */
export function SolutionDirective({ docIndex, children }: DirectiveBaseProps) {
  const onToggle = useFoldTelemetry("solution", docIndex);
  const questionVersion = useContext(QuestionDslContext);
  return (
    <LabeledFold
      label="详解"
      icon={
        <BookOpen
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground"
        />
      }
      onToggle={onToggle}
      fixed={questionVersion === null ? undefined : "closed"}
    >
      {children}
    </LabeledFold>
  );
}
