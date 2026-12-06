import type { PracticeFeedbackMode } from "@tutor/contract";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  savePracticePreference,
  usePracticePreference,
} from "./practice-preference-store";

function practiceRhythmLabel(mode: PracticeFeedbackMode): string {
  return mode === "per_question" ? "每题提交后查看" : "交卷后查看";
}

/**
 * 学生设置「学习偏好 → 默认反馈节奏」配置行：
 * - 反馈节奏三选（未设置跟随单元推荐 / 每题提交后查看 / 交卷后查看），选择暂存、保存生效；
 * - feedback null = 未设置 = storage 键缺省——新练习按单元推荐或默认策略裁决，保存动作不补写未设置字段；
 * - 后台重取（跨标签保存）不覆盖本地编辑，可显式载入已保存值。
 */

const feedbackOptions: {
  value: PracticeFeedbackMode | null;
  title: string;
  description: string;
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

export function StudentPracticePreferenceSection() {
  const saved = usePracticePreference();
  const [draft, setDraft] = useState<{
    feedback: PracticeFeedbackMode | null;
    base: PracticeFeedbackMode | null;
    owner: string | null;
  } | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(
    null,
  );
  const selected = draft ? draft.feedback : saved.feedback;
  const dirty = draft !== null && draft.feedback !== saved.feedback;
  const baseChanged = draft !== null && draft.base !== saved.feedback;
  const bound = saved.accountId !== null;

  const update = (feedback: PracticeFeedbackMode | null) => {
    setDraft({
      feedback,
      base: draft ? draft.base : saved.feedback,
      owner: saved.accountId,
    });
    setNotice(null);
  };

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="font-medium">默认反馈节奏</h3>
        <p className="text-sm text-muted-foreground">
          设置开始课程练习、错题重练或允许自选的作业时的默认反馈查看方式；教师明确限制交卷后公布时以教师规则为准。
        </p>
      </div>
      {!bound ? (
        <p className="text-sm text-muted-foreground">
          登录后可设置默认反馈节奏。
        </p>
      ) : (
        <fieldset className="grid min-w-0 gap-3 sm:grid-cols-3">
          <legend className="sr-only">选择默认反馈节奏</legend>
          {feedbackOptions.map(({ value, title, description }) => (
            <label
              key={title}
              className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 outline-none has-focus-visible:ring-3 has-focus-visible:ring-ring/50 ${
                selected === value
                  ? "border-primary bg-primary/5"
                  : "border-border hover:bg-muted/40"
              }`}
            >
              <input
                className="size-4 shrink-0 accent-primary"
                type="radio"
                name="practice-default-feedback"
                value={value ?? "unset"}
                checked={selected === value}
                onChange={() => update(value)}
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
      {baseChanged && (
        <p className="text-sm text-muted-foreground">
          其他页面已修改默认反馈节奏，你的选择已保留。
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
              savePracticePreference({ feedback: selected }, draft?.owner);
              setDraft(null);
              setNotice({ error: false, text: "默认反馈节奏已保存" });
            } catch {
              setNotice({
                error: true,
                text: "未能保存默认反馈节奏，请确认账号和浏览器存储后重试。",
              });
            }
          }}
        >
          保存默认节奏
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
