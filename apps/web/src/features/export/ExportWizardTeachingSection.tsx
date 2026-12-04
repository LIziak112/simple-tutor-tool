import { LEARNING_PACK_MAX_LECTURES } from "@tutor/contract";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { useState } from "react";
import { ErrorRetry } from "@/components/ErrorRetry";
import { Button } from "@/components/ui/button";
import { QUESTION_LEVEL_OPTIONS } from "@/features/export/export-wizard-options";
import type { useLibraryLectures } from "@/features/library/library-queries";
import type { OutlineItem } from "@/features/markdown/outline";
import { useLectureOutline } from "./export-queries";
import { errorMessageOf, type QuestionLevelValue } from "./export-wizard-model";

const EMPTY_SET: ReadonlySet<number> = new Set();

export interface ExportWizardTeachingSectionProps {
  lecturesQuery: ReturnType<typeof useLibraryLectures>;
  lecturePicks: ReadonlyMap<string, Set<number>>;
  questionLevel: QuestionLevelValue;
  onToggleLecture: (lectureId: string, picked: boolean) => void;
  onToggleSection: (lectureId: string, index: number, checked: boolean) => void;
  onSetAllSections: (
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ) => void;
  onQuestionLevelChange: (level: QuestionLevelValue) => void;
}

export function ExportWizardTeachingSection({
  lecturesQuery,
  lecturePicks,
  questionLevel,
  onToggleLecture,
  onToggleSection,
  onSetAllSections,
  onQuestionLevelChange,
}: ExportWizardTeachingSectionProps) {
  const lectures = lecturesQuery.data?.lectures ?? [];
  const atLectureLimit = lecturePicks.size >= LEARNING_PACK_MAX_LECTURES;

  return (
    <fieldset className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <legend className="px-1 text-xs font-semibold text-foreground">
        教学内容
      </legend>

      <div className="flex flex-col gap-1.5">
        <p className="text-xs text-muted-foreground">
          讲义（候选集为资源库全部讲义；勾选 = 纳入导出，小节不勾 = 仅大纲）
        </p>
        {lecturesQuery.isPending ? (
          <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="size-4 animate-spin" />
            正在加载讲义列表…
          </p>
        ) : lecturesQuery.isError ? (
          <ErrorRetry
            message={errorMessageOf(
              lecturesQuery.error,
              "讲义列表加载失败，请稍后重试",
            )}
            onRetry={() => void lecturesQuery.refetch()}
          />
        ) : lectures.length === 0 ? (
          <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-sm text-muted-foreground">
            资源库还没有讲义，可不勾选本项。
          </p>
        ) : (
          <ul
            aria-label="讲义候选列表"
            className="flex max-h-80 flex-col divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/30"
          >
            {lectures.map((lecture) => (
              <LectureRow
                key={lecture.id}
                lectureId={lecture.id}
                title={lecture.title}
                picked={lecturePicks.has(lecture.id)}
                sections={lecturePicks.get(lecture.id) ?? EMPTY_SET}
                pickDisabled={atLectureLimit && !lecturePicks.has(lecture.id)}
                onToggleLecture={onToggleLecture}
                onToggleSection={onToggleSection}
                onSetAllSections={onSetAllSections}
              />
            ))}
          </ul>
        )}
      </div>

      <QuestionLevelFieldset
        questionLevel={questionLevel}
        onQuestionLevelChange={onQuestionLevelChange}
      />
    </fieldset>
  );
}

function QuestionLevelFieldset({
  questionLevel,
  onQuestionLevelChange,
}: {
  questionLevel: QuestionLevelValue;
  onQuestionLevelChange: (level: QuestionLevelValue) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1.5 pt-1">
      <legend className="text-xs font-medium text-muted-foreground">
        题目（三层递进，单选）
      </legend>
      <div className="flex flex-col gap-2 sm:grid sm:grid-cols-2">
        {QUESTION_LEVEL_OPTIONS.map((option) => {
          const value = option.value === "none" ? null : option.value;
          const selected = questionLevel === value;
          return (
            <label
              key={option.value}
              className={`flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
                selected
                  ? "border-primary bg-accent/60 font-medium text-accent-foreground"
                  : "border-[var(--border-control)] bg-background hover:bg-muted/50"
              }`}
            >
              <input
                type="radio"
                name="export-question-level"
                className="size-4 shrink-0 accent-[var(--color-primary)]"
                checked={selected}
                onChange={() => onQuestionLevelChange(value)}
              />
              <span className="min-w-0 text-xs">{option.label}</span>
            </label>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        题目取范围内作答的交卷时快照；层级越高包含越多（answer 含题干与
        参考答案，solution 再加详解）。
      </p>
    </fieldset>
  );
}

function LectureRow({
  lectureId,
  title,
  picked,
  sections,
  pickDisabled,
  onToggleLecture,
  onToggleSection,
  onSetAllSections,
}: {
  lectureId: string;
  title: string;
  picked: boolean;
  sections: ReadonlySet<number>;
  pickDisabled: boolean;
  onToggleLecture: (lectureId: string, picked: boolean) => void;
  onToggleSection: (lectureId: string, index: number, checked: boolean) => void;
  onSetAllSections: (
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const outlineQuery = useLectureOutline(expanded ? lectureId : null);

  return (
    <li>
      <div className="flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-2 pr-1.5">
        <label
          className={`flex min-h-10 flex-1 cursor-pointer items-center gap-3 px-3 py-2 text-sm outline-none select-none hover:bg-muted/50 ${
            pickDisabled ? "cursor-not-allowed opacity-50" : ""
          }`}
        >
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-primary"
            checked={picked}
            disabled={pickDisabled}
            onChange={(e) => onToggleLecture(lectureId, e.target.checked)}
          />
          <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
          {picked && (
            <span className="shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-xs text-primary">
              {sections.size > 0 ? `已选 ${sections.size} 节全文` : "仅大纲"}
            </span>
          )}
        </label>
        <Button
          type="button"
          variant="ghost"
          className="size-9 shrink-0 max-md:size-11 pointer-coarse:size-11"
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"} ${title} 的小节目录`}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <ChevronDown aria-hidden className="size-4" />
          ) : (
            <ChevronRight aria-hidden className="size-4" />
          )}
        </Button>
      </div>

      {expanded && (
        <LectureOutlineDrawer
          lectureId={lectureId}
          outlineQuery={outlineQuery}
          sections={sections}
          onToggleSection={onToggleSection}
          onSetAllSections={onSetAllSections}
        />
      )}
    </li>
  );
}

function LectureOutlineDrawer({
  lectureId,
  outlineQuery,
  sections,
  onToggleSection,
  onSetAllSections,
}: {
  lectureId: string;
  outlineQuery: ReturnType<typeof useLectureOutline>;
  sections: ReadonlySet<number>;
  onToggleSection: (lectureId: string, index: number, checked: boolean) => void;
  onSetAllSections: (
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ) => void;
}) {
  const outline = outlineQuery.data ?? [];
  const allChecked = outline.length > 0 && sections.size >= outline.length;

  return (
    <div className="mx-3 mb-2 flex flex-col gap-1 rounded-lg border border-[var(--border-hairline)] bg-card p-2">
      {outlineQuery.isPending ? (
        <p className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden className="size-4 animate-spin" />
          正在加载目录…
        </p>
      ) : outlineQuery.isError ? (
        <ErrorRetry
          className="flex flex-col items-start gap-2 px-2 py-2"
          message={errorMessageOf(
            outlineQuery.error,
            "目录加载失败，请稍后重试",
          )}
          onRetry={() => void outlineQuery.refetch()}
        />
      ) : outline.length === 0 ? (
        <p className="px-2 py-2 text-xs text-muted-foreground">
          这篇讲义没有 H2/H3 小节，导出时只有标题与大纲。
        </p>
      ) : (
        <>
          <div className="flex items-center justify-between px-2">
            <p className="text-xs text-muted-foreground">
              勾选需要全文的小节（不勾 = 仅大纲；勾选自动纳入本篇讲义）
            </p>
            <Button
              type="button"
              variant="ghost"
              className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 px-2 text-xs"
              onClick={() => onSetAllSections(lectureId, outline, !allChecked)}
            >
              {allChecked ? "清空小节" : "全选小节"}
            </Button>
          </div>
          <ul className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
            {outline.map((item, index) => (
              <li key={item.id}>
                <label
                  className={`flex min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs outline-none select-none hover:bg-muted/60 ${
                    item.depth === 3 ? "pl-7" : "pl-2"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-primary"
                    checked={sections.has(index)}
                    onChange={(e) =>
                      onToggleSection(lectureId, index, e.target.checked)
                    }
                  />
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    H{item.depth}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.text}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
