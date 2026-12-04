import type { PublicOption } from "@tutor/contract";
import { dispatchBehavior, emptyPublicStructure } from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import { cn } from "cn";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import {
  formatReferenceAnswers,
  letterOf,
} from "@/features/question-display/answer-format";
import type { QuestionCompletion } from "@/features/question-display/question-completion";
import type {
  AnswerKindView,
  PreparedOf,
  ReferenceOfKind,
  StudentAnswerOfKind,
} from "../types";
import { optionRowClass } from "./choice-comparison";
import { AnswerComparisonShell, referenceColumnOf } from "./comparison";

function optionShellClass(selected: boolean, correct?: boolean): string {
  return cn(
    "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-left outline-none transition-colors has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
    correct === true || (correct === false && selected)
      ? optionRowClass("student", {
          isCorrect: correct,
          isPicked: selected,
          released: true,
        })
      : selected
        ? "border-primary bg-primary/5 ring-1 ring-primary"
        : "border-border bg-card hover:border-primary/40 hover:bg-accent/40",
  );
}

function OptionBody({ letter, text }: { letter: string; text: string }) {
  const source = text.replace(/^(\s*\d+)\.(\s*)$/, "$1\\.$2");
  return (
    <>
      <span className="w-5 shrink-0 text-center text-sm leading-7 font-semibold">
        <span className="sr-only">选项</span> {letter}
      </span>
      <RichMarkdown
        source={source}
        className="question-markdown min-w-0 flex-1 text-base leading-[1.75]"
      />
    </>
  );
}

function choiceStemSourceOf(model: {
  readonly stemMd: string;
  readonly options: readonly PublicOption[];
}): string {
  return displayStemMd({
    stemMd: model.stemMd,
    options:
      model.options.length > 0 ? model.options.map((o) => o.text) : undefined,
  });
}

function OptionReviewMark({
  picked,
  correct,
}: {
  picked: boolean;
  correct: boolean | undefined;
}) {
  if (correct === undefined || (!picked && !correct)) return null;
  return (
    <span className="sr-only">
      {correct && picked
        ? "正确项 · 你的选择"
        : correct
          ? "正确项"
          : "你的选择"}
    </span>
  );
}

function optionIsCorrect(
  indexes: readonly number[] | undefined,
  index: number,
) {
  return indexes?.length ? indexes.includes(index) : undefined;
}

function ChoiceControls({
  model,
  answer,
  update,
  disabled = false,
  repeatChoiceSelection = false,
  correctOptionIndexes,
}: {
  model: PreparedOf<"choice">;
  repeatChoiceSelection?: boolean;
  correctOptionIndexes?: readonly number[] | undefined;
  answer: StudentAnswerOfKind<"choice"> | undefined;
  update: (answer: StudentAnswerOfKind<"choice">, defer?: boolean) => void;
  disabled?: boolean;
}) {
  const picked = answer === undefined ? undefined : answer.index;
  const groupName = `choice-${model.scopeId}`;
  return (
    <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="选项">
      {model.options.map((option) => {
        const isPicked = picked === option.index;
        const correct = optionIsCorrect(correctOptionIndexes, option.index);
        return (
          <label
            key={option.key}
            className={optionShellClass(isPicked, correct)}
            data-lr-node={`options/option/${option.index}`}
          >
            <input
              type="radio"
              name={groupName}
              checked={isPicked}
              disabled={disabled}
              onChange={() =>
                update({ kind: "choice", index: option.index }, undefined)
              }
              onClick={
                repeatChoiceSelection && isPicked
                  ? () => update({ kind: "choice", index: option.index })
                  : undefined
              }
              className="sr-only"
            />
            <OptionBody letter={letterOf(option.index)} text={option.text} />
            <OptionReviewMark picked={isPicked} correct={correct} />
          </label>
        );
      })}
    </div>
  );
}

function MultiControls({
  model,
  answer,
  update,
  disabled = false,
  correctOptionIndexes,
}: {
  model: PreparedOf<"multi">;
  correctOptionIndexes?: readonly number[] | undefined;
  answer: StudentAnswerOfKind<"multi"> | undefined;
  update: (answer: StudentAnswerOfKind<"multi">, defer?: boolean) => void;
  disabled?: boolean;
}) {
  const pickedIndexes = answer === undefined ? [] : answer.indexes;
  const toggle = (index: number) => {
    const next = pickedIndexes.includes(index)
      ? pickedIndexes.filter((i) => i !== index)
      : [...pickedIndexes, index];
    update({ kind: "multi", indexes: next }, undefined);
  };
  return (
    <fieldset
      aria-label="多选题选项"
      className="m-0 flex flex-col gap-1.5 border-0 p-0"
    >
      {model.options.map((option) => {
        const isPicked = pickedIndexes.includes(option.index);
        const correct = optionIsCorrect(correctOptionIndexes, option.index);
        return (
          <label
            key={option.key}
            className={optionShellClass(isPicked, correct)}
            data-lr-node={`options/option/${option.index}`}
          >
            <input
              type="checkbox"
              checked={isPicked}
              disabled={disabled}
              onChange={() => toggle(option.index)}
              className="sr-only"
            />
            <OptionBody letter={letterOf(option.index)} text={option.text} />
            <OptionReviewMark picked={isPicked} correct={correct} />
          </label>
        );
      })}
    </fieldset>
  );
}

function choiceCompletion(
  model: PreparedOf<"choice">,
  answer: StudentAnswerOfKind<"choice"> | undefined,
): QuestionCompletion {
  const filled =
    answer !== undefined &&
    answer.index >= 0 &&
    answer.index < model.options.length;
  return filled
    ? { state: "filled", filledSlots: 1, expectedSlots: 1 }
    : { state: "empty", filledSlots: 0, expectedSlots: 1 };
}

function multiCompletion(
  model: PreparedOf<"multi">,
  answer: StudentAnswerOfKind<"multi"> | undefined,
): QuestionCompletion {
  const filled = answer?.indexes.some(
    (index) => index >= 0 && index < model.options.length,
  );
  return filled
    ? { state: "filled", filledSlots: 1, expectedSlots: 1 }
    : { state: "empty", filledSlots: 0, expectedSlots: 1 };
}

export const choiceView: AnswerKindView<
  StudentAnswerOfKind<"choice">,
  PreparedOf<"choice">,
  ReferenceOfKind<"choice">
> = {
  Input: ({
    model,
    answer,
    update,
    disabled = false,
    repeatChoiceSelection = false,
    correctOptionIndexes,
  }) => (
    <>
      <RichMarkdown
        source={choiceStemSourceOf(model)}
        className="question-markdown text-base leading-[1.75]"
        lrNodes
      />
      <ChoiceControls
        repeatChoiceSelection={repeatChoiceSelection}
        correctOptionIndexes={correctOptionIndexes}
        model={model}
        answer={answer}
        update={update}
        disabled={disabled}
      />
    </>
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
      ownColumn={choiceView.ReadOnly({ model, answer })}
      referenceColumn={referenceColumnOf(reference, (ref) =>
        choiceView.Reference({ model, reference: ref }),
      )}
    />
  ),
  completion: choiceCompletion,
};

export const multiView: AnswerKindView<
  StudentAnswerOfKind<"multi">,
  PreparedOf<"multi">,
  ReferenceOfKind<"multi">
> = {
  Input: ({
    model,
    answer,
    update,
    disabled = false,
    correctOptionIndexes,
  }) => (
    <>
      <RichMarkdown
        source={choiceStemSourceOf(model)}
        className="question-markdown text-base leading-[1.75]"
        lrNodes
      />
      <MultiControls
        correctOptionIndexes={correctOptionIndexes}
        model={model}
        answer={answer}
        update={update}
        disabled={disabled}
      />
    </>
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
      ownColumn={multiView.ReadOnly({ model, answer })}
      referenceColumn={referenceColumnOf(reference, (ref) =>
        multiView.Reference({ model, reference: ref }),
      )}
    />
  ),
  completion: multiCompletion,
};
