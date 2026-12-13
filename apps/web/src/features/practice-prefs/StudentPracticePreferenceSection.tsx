import type { PracticeFeedbackMode, PracticeLayout } from "@tutor/contract";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  savePracticePreference,
  useExtendedPracticePreference,
} from "./practice-preference-store";

function practiceRhythmLabel(mode: PracticeFeedbackMode): string {
  return mode === "per_question" ? "每题提交后查看" : "交卷后查看";
}

/**
 * 学生设置「学习偏好」配置区：
 * - 默认反馈节奏（跟随单元推荐 / 每题提交后查看 / 交卷后查看）；
 * - 默认做题布局（按推荐自动选择 / 单题专注 / 整卷浏览）；
 * - 键盘快捷键开关（单题切题、1–9 选答案、↵ 提交与 ? 速查）；
 * - layout / feedback 为 null 表示未显式指定（storage 键缺省，按单元推荐或默认策略裁决）；
 * - 全部变更先暂存草稿，点击保存统一落盘；后台跨标签修改不覆盖本地草稿，可显式载入已保存值。
 */

const feedbackOptions: readonly {
  readonly value: PracticeFeedbackMode | null;
  readonly title: string;
  readonly description: string;
}[] = [
  {
    value: null,
    title: "跟随单元推荐",
    description: "未设置时，新练习按单元推荐或教师默认策略执行。",
  },
  {
    value: "per_question",
    title: practiceRhythmLabel("per_question"),
    description: "每题提交后即可查看本题对错与参考详解。",
  },
  {
    value: "after_attempt",
    title: practiceRhythmLabel("after_attempt"),
    description: "作答期间不看对错，交卷后统一公布全部反馈。",
  },
];

const layoutOptions: readonly {
  readonly value: PracticeLayout | null;
  readonly title: string;
  readonly description: string;
}[] = [
  {
    value: null,
    title: "按推荐自动选择",
    description: "未固定时优先采用单元推荐做题方式，无推荐时自动连续纵向排布全卷题目。",
  },
  {
    value: "single",
    title: "单题专注",
    description: "一次聚焦一道题，支持键盘方向键切题与数字键快选。",
  },
  {
    value: "list",
    title: "整卷浏览",
    description: "连续纵向浏览全卷题目，便于对照共用阅读材料。",
  },
];

interface DraftSnapshot {
  readonly feedback: PracticeFeedbackMode | null;
  readonly layout: PracticeLayout | null;
  readonly keyboardShortcuts: boolean;
  readonly base: {
    readonly feedback: PracticeFeedbackMode | null;
    readonly layout: PracticeLayout | null;
    readonly keyboardShortcuts: boolean;
  };
  readonly owner: string | null;
}

export function StudentPracticePreferenceSection() {
  const saved = useExtendedPracticePreference();
  const [draft, setDraft] = useState<DraftSnapshot | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(
    null,
  );

  const activeDraft =
    draft && draft.owner === saved.accountId ? draft : null;

  const selectedFeedback = activeDraft ? activeDraft.feedback : saved.feedback;
  const selectedLayout = activeDraft ? activeDraft.layout : saved.layout;
  const selectedShortcuts = activeDraft
    ? activeDraft.keyboardShortcuts
    : saved.keyboardShortcuts;

  const dirty =
    activeDraft !== null &&
    (activeDraft.feedback !== saved.feedback ||
      activeDraft.layout !== saved.layout ||
      activeDraft.keyboardShortcuts !== saved.keyboardShortcuts);

  const baseChanged =
    activeDraft !== null &&
    (activeDraft.base.feedback !== saved.feedback ||
      activeDraft.base.layout !== saved.layout ||
      activeDraft.base.keyboardShortcuts !== saved.keyboardShortcuts);

  const bound = saved.accountId !== null;

  const stagePatch = (patch: {
    readonly feedback?: PracticeFeedbackMode | null;
    readonly layout?: PracticeLayout | null;
    readonly keyboardShortcuts?: boolean;
  }) => {
    const base = activeDraft
      ? activeDraft.base
      : {
          feedback: saved.feedback,
          layout: saved.layout,
          keyboardShortcuts: saved.keyboardShortcuts,
        };
    setDraft({
      feedback:
        patch.feedback !== undefined ? patch.feedback : selectedFeedback,
      layout: patch.layout !== undefined ? patch.layout : selectedLayout,
      keyboardShortcuts:
        patch.keyboardShortcuts !== undefined
          ? patch.keyboardShortcuts
          : selectedShortcuts,
      base,
      owner: saved.accountId,
    });
    setNotice(null);
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="space-y-1">
          <h3 className="font-medium">默认反馈节奏</h3>
          <p className="text-sm text-muted-foreground">
            设置开始课程练习、错题重练或允许自选的作业时的默认反馈查看方式；教师明确限制交卷后公布时以教师规则为准。
          </p>
        </div>
        {!bound ? (
          <p className="text-sm text-muted-foreground">
            登录后可设置默认反馈节奏、做题布局与快捷键偏好。
          </p>
        ) : (
          <fieldset className="grid min-w-0 gap-3 sm:grid-cols-3">
            <legend className="sr-only">选择默认反馈节奏</legend>
            {feedbackOptions.map(({ value, title, description }) => (
              <label
                key={title}
                className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 outline-none has-focus-visible:ring-3 has-focus-visible:ring-ring/50 ${
                  selectedFeedback === value
                    ? "border-primary bg-primary/5"
                    : "border-border hover:bg-muted/40"
                }`}
              >
                <input
                  className="size-4 shrink-0 accent-primary"
                  type="radio"
                  name="practice-default-feedback"
                  value={value ?? "unset"}
                  checked={selectedFeedback === value}
                  onChange={() => stagePatch({ feedback: value })}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block text-sm font-medium">{title}</span>
                  <span className="block text-xs leading-5 text-muted-foreground">
                    {description}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
      </div>

      {bound ? (
        <>
          <div className="space-y-3 border-t border-[var(--border-hairline)] pt-4">
            <div className="space-y-1">
              <h3 className="font-medium">默认做题布局</h3>
              <p className="text-sm text-muted-foreground">
                选择进入课程练习与作业时的默认排布方式；单元开卷前临时切换仅对当次练习生效，不会覆盖此处的默认设置。
              </p>
            </div>
            <div
              role="group"
              aria-label="默认做题布局"
              className="grid min-w-0 gap-3 sm:grid-cols-3"
            >
              {layoutOptions.map(({ value, title, description }) => {
                const active = selectedLayout === value;
                return (
                  <button
                    key={title}
                    type="button"
                    aria-pressed={active}
                    onClick={() => stagePatch({ layout: value })}
                    className={`flex min-h-11 cursor-pointer flex-col items-start justify-center gap-0.5 rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${
                      active
                        ? "border-primary bg-primary/5 text-foreground"
                        : "border-border bg-card hover:bg-muted/40"
                    }`}
                  >
                    <span className="block text-sm font-medium text-foreground">
                      {title}
                    </span>
                    <span className="block text-xs leading-5 text-muted-foreground">
                      {description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border p-3.5">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div
                id="practice-keyboard-shortcuts-label"
                className="text-sm font-medium text-foreground"
              >
                键盘快捷键开关
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                开启后，单题专注模式支持 ← / → 切题、1–9 选择或切换选项、↵ 提交本题与 ? 打开快捷键速查表（输入文字或公式时自动让位）。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={selectedShortcuts}
              aria-labelledby="practice-keyboard-shortcuts-label"
              onClick={() =>
                stagePatch({ keyboardShortcuts: !selectedShortcuts })
              }
              className={`inline-flex min-h-11 min-w-[76px] shrink-0 cursor-pointer items-center justify-between gap-2 rounded-full border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${
                selectedShortcuts
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-muted/55 text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>{selectedShortcuts ? "已开启" : "已关闭"}</span>
              <span
                aria-hidden="true"
                className={`size-3.5 rounded-full transition-colors ${
                  selectedShortcuts ? "bg-primary-foreground" : "bg-foreground/35"
                }`}
              />
            </button>
          </div>
        </>
      ) : null}

      {baseChanged && (
        <p className="text-sm text-muted-foreground">
          其他页面已修改学习偏好，你的选择已保留。
          <Button
            variant="link"
            className="min-h-11"
            onClick={() => {
              setDraft(null);
              setNotice(null);
            }}
          >
            载入已保存值
          </Button>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          className="min-h-11"
          disabled={!dirty}
          onClick={() => {
            try {
              savePracticePreference(
                {
                  feedback: selectedFeedback,
                  layout: selectedLayout,
                  keyboardShortcuts: selectedShortcuts,
                },
                activeDraft?.owner,
              );
              setDraft(null);
              setNotice({ error: false, text: "学习偏好已保存" });
            } catch {
              setNotice({
                error: true,
                text: "未能保存学习偏好，请确认账号和浏览器存储后重试。",
              });
            }
          }}
        >
          保存学习偏好
        </Button>
        {dirty && (
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setDraft(null);
              setNotice(null);
            }}
          >
            取消更改
          </Button>
        )}
        {dirty && (
          <span className="text-sm text-muted-foreground">有未保存更改</span>
        )}
      </div>
      {notice && (
        <p
          role={notice.error ? "alert" : "status"}
          className={`text-sm ${notice.error ? "text-destructive" : "text-muted-foreground"}`}
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}
