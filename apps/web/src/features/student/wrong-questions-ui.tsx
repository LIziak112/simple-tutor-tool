/**
 * 错题本顶栏筛选器、分区/分组切换与批量选题操作栏组件；
 * 纯数据模型见 `./wrong-questions-model`，单题卡片见 `./WrongQuestionCard`。
 */
import { cn } from "cn";
import { CheckCircle2, Circle, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  parseBoundedInt,
  WRONG_DAYS_LABELS,
  WRONG_DAYS_OPTIONS,
  WRONG_MIN_LABELS,
  WRONG_MIN_OPTIONS,
  type WrongDaysFilter,
  type WrongGroupMode,
  type WrongMinFilter,
  type WrongTab,
  wrongDaysLabel,
  wrongMinLabel,
} from "./wrong-questions-model";

export {
  DEFAULT_WRONG_QUESTIONS_URL_STATE,
  filterWrongQuestions,
  filterWrongQuestionsByCourse,
  groupCountLabel,
  groupWrongQuestions,
  parseWrongDaysFilter,
  parseWrongKnowledgeFilter,
  parseWrongMinFilter,
  parseWrongQuestionsUrl,
  type WrongDaysFilter,
  type WrongGroupMode,
  type WrongMinFilter,
  type WrongQuestionGroup,
  type WrongQuestionsUrlState,
  type WrongTab,
  wrongDaysLabel,
  wrongKnowledgeOptions,
  wrongMinLabel,
  wrongQuestionsUrlQuery,
} from "./wrong-questions-model";
export { WrongQuestionItem, WrongQuestionRow } from "./WrongQuestionCard";

export function WrongPracticeButton({
  label,
  count,
  loading = false,
  compact = false,
  onPractice,
}: {
  label: string;
  count: number;
  loading?: boolean;
  compact?: boolean;
  onPractice: () => void;
}) {
  return (
    <Button
      variant={compact ? "ghost" : "default"}
      size={compact ? "sm" : "default"}
      className={compact ? "min-h-9 px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground" : "min-h-10 px-4 text-sm"}
      disabled={count === 0 || loading}
      aria-label={count === 0 ? `${label}（当前没有可重练的题）` : `${label}（${count} 题）`}
      onClick={onPractice}
    >
      <RotateCcw aria-hidden className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
      {loading ? "正在组卷…" : `${label}（${count} 题）`}
    </Button>
  );
}

function segmentClass(active: boolean): string {
  return cn(
    "flex min-h-9 items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring sm:text-sm",
    active ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
  );
}

export function WrongTabSwitch({
  tab,
  pendingCount,
  conqueredCount,
  onSelect,
}: {
  tab: WrongTab;
  pendingCount: number;
  conqueredCount: number;
  onSelect: (tab: WrongTab) => void;
}) {
  return (
    <fieldset
      aria-label="错题分区"
      className="flex items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5"
    >
      <button type="button" className={segmentClass(tab === "pending")} aria-pressed={tab === "pending"} onClick={() => onSelect("pending")}>
        待复习 {pendingCount} 题
      </button>
      <button type="button" className={segmentClass(tab === "conquered")} aria-pressed={tab === "conquered"} onClick={() => onSelect("conquered")}>
        已攻克 {conqueredCount} 题
      </button>
    </fieldset>
  );
}

export function WrongGroupSwitch({
  group,
  onSelect,
}: {
  group: WrongGroupMode;
  onSelect: (group: WrongGroupMode) => void;
}) {
  const options: Array<{ value: WrongGroupMode; label: string }> = [
    { value: "unit", label: "按练习" },
    { value: "time", label: "按时间" },
    { value: "knowledge", label: "按考点" },
  ];
  return (
    <fieldset
      aria-label="分组维度"
      className="flex items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5"
    >
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={segmentClass(group === option.value)}
          aria-pressed={group === option.value}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

const FILTER_INPUT_CLASS =
  "min-h-10 min-w-28 max-w-52 rounded-lg border border-[var(--border-control)] bg-card px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring";

function KnowledgeFilterInput({
  selected,
  options,
  onChange,
}: {
  selected: string[];
  options: Array<{ name: string; count: number }>;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const addSelected = (raw: string): void => {
    const name = raw.trim();
    setDraft("");
    if (name === "" || selected.includes(name)) return;
    onChange([...selected, name]);
  };
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor="wrong-knowledge-filter" className="shrink-0 text-xs font-medium text-muted-foreground">
        考点
      </label>
      <input
        id="wrong-knowledge-filter"
        list="wrong-knowledge-options"
        type="text"
        className={FILTER_INPUT_CLASS}
        placeholder="输入考点，回车添加"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            addSelected(draft);
          }
        }}
      />
      <datalist id="wrong-knowledge-options">
        {options
          .filter((option) => !selected.includes(option.name))
          .map((option) => (
            <option key={option.name} value={option.name}>
              {option.name}（{option.count}）
            </option>
          ))}
      </datalist>
    </div>
  );
}

function FilterNumberInput({
  id,
  label,
  placeholder,
  value,
  min,
  max,
  listId,
  presets,
  onChange,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: number | null;
  min: number;
  max: number;
  listId: string;
  presets: Array<{ value: string; label: string }>;
  onChange: (value: number | null) => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor={id} className="shrink-0 text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        list={listId}
        className={FILTER_INPUT_CLASS}
        placeholder={placeholder}
        value={value === null ? "" : String(value)}
        onChange={(e) => onChange(parseBoundedInt(e.target.value, min, max))}
      />
      <datalist id={listId}>
        {presets.map((preset) => (
          <option key={preset.value} value={preset.value}>
            {preset.label}
          </option>
        ))}
      </datalist>
    </div>
  );
}

export function WrongFilterBar({
  knowledge,
  days,
  wrongMin,
  knowledgeOptions,
  onChange,
  onClearAll,
}: {
  knowledge: string[];
  days: WrongDaysFilter | null;
  wrongMin: WrongMinFilter | null;
  knowledgeOptions: Array<{ name: string; count: number }>;
  onChange: (patch: { knowledge?: string[]; days?: WrongDaysFilter | null; wrongMin?: WrongMinFilter | null }) => void;
  onClearAll: () => void;
}) {
  const hasActive = knowledge.length > 0 || days !== null || wrongMin !== null;
  return (
    <div className="flex flex-col gap-2.5 border-t border-[var(--border-hairline)] pt-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <KnowledgeFilterInput selected={knowledge} options={knowledgeOptions} onChange={(next) => onChange({ knowledge: next })} />
        <FilterNumberInput
          id="wrong-days-filter"
          label="时间"
          placeholder="全部时间"
          value={days}
          min={1}
          max={3650}
          listId="wrong-days-presets"
          presets={WRONG_DAYS_OPTIONS.map((d) => ({ value: String(d), label: WRONG_DAYS_LABELS[d] }))}
          onChange={(next) => onChange({ days: next })}
        />
        <FilterNumberInput
          id="wrong-wrong-min-filter"
          label="错次"
          placeholder="错次不限"
          value={wrongMin}
          min={1}
          max={99}
          listId="wrong-wrong-min-presets"
          presets={WRONG_MIN_OPTIONS.map((m) => ({ value: String(m), label: WRONG_MIN_LABELS[m] }))}
          onChange={(next) => onChange({ wrongMin: next })}
        />
      </div>
      {hasActive && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">已筛选：</span>
          {knowledge.map((name) => (
            <Chip
              key={name}
              label={name}
              onClearLabel={`清除考点「${name}」`}
              onClear={() => onChange({ knowledge: knowledge.filter((item) => item !== name) })}
            />
          ))}
          {days !== null && <Chip label={wrongDaysLabel(days)} onClearLabel="清除时间筛选" onClear={() => onChange({ days: null })} />}
          {wrongMin !== null && (
            <Chip label={wrongMinLabel(wrongMin)} onClearLabel="清除错次筛选" onClear={() => onChange({ wrongMin: null })} />
          )}
          <Button variant="ghost" size="sm" className="min-h-8 px-2 text-xs text-muted-foreground" onClick={onClearAll}>
            清除全部筛选
          </Button>
        </div>
      )}
    </div>
  );
}

function Chip({ label, onClearLabel, onClear }: { label: string; onClearLabel: string; onClear: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-card py-0.5 pl-2.5 pr-1 text-xs text-foreground">
      {label}
      <button
        type="button"
        aria-label={onClearLabel}
        className="relative flex size-6 items-center justify-center rounded outline-none transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClear}
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}

export function WrongGroupSelectAll({ count, allSelected, onToggle }: { count: number; allSelected: boolean; onToggle: () => void }) {
  return (
    <Button variant="outline" size="sm" className="min-h-9 px-3 text-xs" aria-pressed={allSelected} onClick={onToggle}>
      {allSelected ? <CheckCircle2 aria-hidden className="size-3.5" /> : <Circle aria-hidden className="size-3.5" />}
      {allSelected ? `取消全选（${count} 题）` : `全选本组（${count} 题）`}
    </Button>
  );
}

export function WrongSelectionBar({
  selectedCount,
  otherTabCount,
  allVisibleSelected,
  visibleCount,
  loading = false,
  onToggleSelectAllVisible,
  onPractice,
  onCancel,
}: {
  selectedCount: number;
  otherTabCount: number;
  allVisibleSelected: boolean;
  visibleCount: number;
  loading?: boolean;
  onToggleSelectAllVisible: () => void;
  onPractice: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      aria-label="选题重练操作栏"
      className="sticky bottom-4 z-20 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--border-strong)] bg-popover p-3 text-popover-foreground shadow-[var(--popover-shadow)]"
    >
      <p className="min-w-0 text-sm font-medium" role="status">
        已选 {selectedCount} 题
        {otherTabCount > 0 && <span className="ml-1 text-xs font-normal text-muted-foreground">（另有 {otherTabCount} 题不在当前列表）</span>}
      </p>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-9 px-3 text-xs text-muted-foreground"
        aria-pressed={allVisibleSelected}
        disabled={visibleCount === 0}
        onClick={onToggleSelectAllVisible}
      >
        {allVisibleSelected ? "取消全选" : `全选当前列表（${visibleCount} 题）`}
      </Button>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        <Button variant="outline" className="min-h-10 px-4 text-sm" disabled={loading} onClick={onCancel}>
          取消选题
        </Button>
        <Button className="min-h-10 px-5 text-sm" disabled={selectedCount === 0 || loading} onClick={onPractice}>
          <RotateCcw aria-hidden className={loading ? "size-4 animate-spin" : "size-4"} />
          {loading ? "正在组卷…" : selectedCount === 0 ? "重练已选（0 题）" : `重练已选（${selectedCount} 题）`}
        </Button>
      </div>
    </section>
  );
}

export function WrongCourseSelect({
  courseId,
  courses,
  coursesPending,
  onChange,
}: {
  courseId: string | null;
  courses: { id: string; name: string }[];
  coursesPending: boolean;
  onChange: (courseId: string | null) => void;
}) {
  const unknownSelected = courseId !== null && !courses.some((course) => course.id === courseId);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor="wrong-course-filter" className="shrink-0 text-xs font-medium text-muted-foreground">
        课程
      </label>
      <Select value={courseId ?? ""} onValueChange={(val) => onChange(val === "" ? null : val)}>
        <SelectTrigger id="wrong-course-filter" aria-label="课程" className="min-h-10 min-w-36 max-w-52 bg-card">
          <SelectValue placeholder="全部课程" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="">全部课程</SelectItem>
          {courses.map((course) => (
            <SelectItem key={course.id} value={course.id}>
              {course.name}
            </SelectItem>
          ))}
          {unknownSelected ? (
            <SelectItem value={courseId}>{coursesPending ? "课程加载中…" : "已不在我的课程"}</SelectItem>
          ) : null}
        </SelectContent>
      </Select>
    </div>
  );
}
