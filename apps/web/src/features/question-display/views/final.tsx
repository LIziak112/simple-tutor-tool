import { dispatchBehavior, emptyPublicStructure } from "@tutor/contract";
import { cn } from "cn";
import { Keyboard, Sigma } from "lucide-react";
import type { MathfieldElement } from "mathlive";
import { useEffect, useRef, useState } from "react";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { formatReferenceAnswers } from "@/features/question-display/answer-format";
import type {
  AnswerKindView,
  PreparedOf,
  ReferenceOfKind,
  StudentAnswerOfKind,
} from "../types";
import { AnswerComparisonShell, referenceColumnOf } from "./comparison";

/**
 * final 呈现（solve/apply/find-error 共用，UA-03 落地）：Input=既有最终答案
 * 输入（FinalAnswerInput，普通输入/数学键盘，mathlive 动态分包不进主包）；
 * 题面（QuestionSurface）的 final 输入区只渲染题干——最终答案输入由纸面
 * 控件区（HandwrittenControls）托管本视图，题面不重复（§10 final 不重复）。
 * 控制器所有权不变：登记表不接管纸面引擎/收笔/落盘（I03，§3 证据层）。
 */

let mathliveLoaded = false;

async function ensureMathfield(): Promise<boolean> {
  if (mathliveLoaded || customElements.get("math-field")) {
    mathliveLoaded = true;
    return true;
  }
  await import("mathlive/fonts.css");
  const { MathfieldElement } = await import("mathlive");
  MathfieldElement.fontsDirectory = null;
  MathfieldElement.soundsDirectory = null;
  customElements.define("math-field", MathfieldElement);
  mathliveLoaded = true;
  return true;
}

function FinalAnswerInput({
  value,
  onChange,
  label = "最终答案",
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
}) {
  const [mode, setMode] = useState<"plain" | "math">("plain");
  const [mathReady, setMathReady] = useState<boolean | null>(null);
  const mathRef = useRef<MathfieldElement | null>(null);

  useEffect(() => {
    if (mode !== "math" || mathReady !== null) return;
    let alive = true;
    ensureMathfield()
      .then((ok) => {
        if (alive) setMathReady(ok);
      })
      .catch(() => {
        if (alive) setMathReady(false);
      });
    return () => {
      alive = false;
    };
  }, [mode, mathReady]);

  useEffect(() => {
    if (mode === "math" && mathRef.current && mathRef.current.value !== value) {
      mathRef.current.value = value;
    }
  }, [mode, value]);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <fieldset
          aria-label="输入方式"
          className="m-0 flex overflow-hidden rounded-lg border border-border p-0"
        >
          {(
            [
              ["plain", "普通输入", Keyboard],
              ["math", "数学键盘", Sigma],
            ] as const
          ).map(([m, text, Icon]) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              disabled={m === "math" && mathReady === false}
              onClick={() => setMode(m)}
              className={cn(
                "flex h-11 items-center gap-1.5 px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                mode === m
                  ? "bg-primary text-primary-foreground"
                  : "bg-background hover:bg-muted",
              )}
            >
              <Icon aria-hidden className="size-4" />
              {text}
            </button>
          ))}
        </fieldset>
      </div>

      {mode === "plain" && (
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="填写最终答案（如计算结果）"
          aria-label={label}
          className="h-11 min-w-0 rounded-md border border-border bg-background px-3 text-base outline-none transition-colors focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50"
        />
      )}

      {mode === "math" && mathReady === null && (
        <p
          aria-live="polite"
          className="flex h-11 items-center rounded-md border border-border bg-muted/40 px-3 text-sm text-muted-foreground"
        >
          数学键盘加载中…
        </p>
      )}
      {mode === "math" && mathReady === false && (
        <div className="flex h-11 items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 text-sm text-destructive">
          <span>数学键盘加载失败，请先用普通输入</span>
          <button
            type="button"
            className="h-11 shrink-0 font-medium underline underline-offset-2"
            onClick={() => setMathReady(null)}
          >
            重试
          </button>
        </div>
      )}
      {mode === "math" && mathReady === true && (
        <math-field
          ref={mathRef}
          aria-label={label}
          class="math-field-final-answer block h-11 w-full rounded-md border border-border bg-background px-3 text-base outline-none"
          onInput={(event) => {
            onChange(event.currentTarget.getValue("plain-text"));
          }}
        />
      )}
    </div>
  );
}

export const finalView: AnswerKindView<
  StudentAnswerOfKind<"final">,
  PreparedOf<"final">,
  ReferenceOfKind<"final">
> = {
  Input: ({ model, answer, update }) => (
    <FinalAnswerInput
      value={answer === undefined ? "" : answer.finalAnswer}
      onChange={(value) => update({ kind: "final", finalAnswer: value }, true)}
      label={model.finalInput.label}
    />
  ),
  ReadOnly: ({ answer }) => (
    <p className="break-words font-medium [overflow-wrap:anywhere]">
      {answer === undefined
        ? "未作答"
        : dispatchBehavior(answer, "display", emptyPublicStructure)}
    </p>
  ),
  Reference: ({ reference }) => (
    <RichMarkdown
      source={formatReferenceAnswers(reference)}
      className="min-w-0 font-medium [&_p]:my-0"
    />
  ),
  Comparison: ({ model, answer, reference }) => (
    <AnswerComparisonShell
      ownColumn={finalView.ReadOnly({ model, answer })}
      referenceColumn={referenceColumnOf(reference, (ref) =>
        finalView.Reference({ model, reference: ref }),
      )}
    />
  ),
  completion: (_model, answer, formalInk) => {
    // QM-09 细项2：旧 solve/apply/find-error 不强制再填单行最终答案——有正式
    // 笔迹即已作答（filled）；正文与笔迹皆无才 empty。I06 旧注（笔迹未填=
    // partial）随本单作废，见决策记录 TT-08b 小节
    const filled =
      (answer !== undefined && answer.finalAnswer.trim() !== "") || formalInk;
    return {
      state: filled ? "filled" : "empty",
      filledSlots: filled ? 1 : 0,
      expectedSlots: 1,
    };
  },
};

/**
 * 最终答案输入的呈现挂点（HandwrittenControls 消费）：按题面标识构造 final
 * 模型并派发 finalView.Input——FinalAnswerInput 的唯一消费出口收归本视图
 * （value/onChange/label 与迁移前逐字一致，defer=true 沿原路径）。锁定由
 * 宿主挂载条件控制（与迁移前一致：已提交只读不挂载手写控件区）。
 */
export function FinalAnswerField({
  questionId,
  stemMd,
  answer,
  onAnswer,
}: {
  questionId: string;
  stemMd: string;
  answer: StudentAnswerOfKind<"final"> | undefined;
  /** 宿主回调（沿用迁移前形态：defer 恒 true 沿原路径透传） */
  onAnswer: (
    answer: { kind: "final"; finalAnswer: string },
    defer: boolean,
  ) => void;
}) {
  const model: PreparedOf<"final"> = {
    kind: "final",
    scopeId: questionId,
    stemMd,
    finalInput: { label: "最终答案" },
  };
  return (
    <>
      {finalView.Input({
        model,
        answer,
        // final 更新沿迁移前路径恒 defer=true（纸面题不即时 flush）
        update: (next, _defer) => onAnswer(next, true),
      })}
    </>
  );
}
