import { useQueryClient } from "@tanstack/react-query";
import {
  AI_PROMPT_BODY_MAX_CHARS,
  type AiPromptSettingsData,
  type AiPromptSlotState,
} from "@tutor/contract";
import { ChevronDown, Loader2, RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useSettingsNavigation } from "@/features/teacher-settings/settings-navigation";
import { ApiError } from "@/lib/api-response";

import {
  teacherAiPromptsDraftKey,
  teacherAiPromptsKey,
  useSaveTeacherAiPrompts,
  useTeacherAiPrompts,
} from "./ai-prompt-queries";
import { useAiSettingsSave } from "./ai-settings-save";

/**
 * 教师设置「AI 提示词」区：出题助手开场指令与学情数据包五个任务目标的编辑与恢复默认。
 * - 只改本地草稿（queryClient 缓存，切分类不丢），保存才 PUT 变化槽位；
 * - 保存时正文与默认一致 → 提交 null（删覆盖行 = 恢复默认，不存冗余默认行）；
 * - 409 AI_SETTINGS_STALE 不自动覆盖输入：显示冲突并提供显式「放弃本地
 *   更改并重新加载」；其余失败保留编辑可重试；
 * - 复用设置页离开确认（settings-navigation，id=ai-prompts）。
 */

type VisiblePromptGroup = "content-ai" | "learning-pack";

const GROUP_LABELS: Record<VisiblePromptGroup, string> = {
  "content-ai": "AI 出题助手",
  "learning-pack": "学情数据包",
};

const GROUP_ORDER: ReadonlyArray<VisiblePromptGroup> = [
  "content-ai",
  "learning-pack",
];

type PromptBodies = Record<string, string>;

type PromptsDraft = {
  base: AiPromptSettingsData;
  bodies: PromptBodies;
};

function toBaseline(data: AiPromptSettingsData): {
  bodies: PromptBodies;
  slotsByKey: Record<string, AiPromptSlotState>;
} {
  const bodies: PromptBodies = {};
  const slotsByKey: Record<string, AiPromptSlotState> = {};
  for (const slot of data.slots) {
    if (slot.group !== "content-ai" && slot.group !== "learning-pack") continue;
    bodies[slot.key] = slot.body;
    slotsByKey[slot.key] = slot;
  }
  return { bodies, slotsByKey };
}

export function TeacherAiPromptsSection() {
  const promptsQuery = useTeacherAiPrompts();
  const saveMutation = useSaveTeacherAiPrompts();
  const resetMutationRef = useRef(saveMutation.reset);
  resetMutationRef.current = saveMutation.reset;
  const queryClient = useQueryClient();
  const navigation = useSettingsNavigation();
  const [draft, setDraft] = useState<PromptsDraft | null>(
    () =>
      queryClient.getQueryData<PromptsDraft>(teacherAiPromptsDraftKey) ?? null,
  );
  const [openGroups, setOpenGroups] = useState<
    Partial<Record<VisiblePromptGroup, boolean>>
  >({});
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);

  const data = promptsQuery.data;
  const base = draft?.base ?? data;
  const baseline = useMemo(() => (base ? toBaseline(base) : null), [base]);
  const checked = draft?.bodies ?? baseline?.bodies ?? null;
  const dirty =
    baseline !== null &&
    checked !== null &&
    Object.keys(baseline.bodies).some(
      (key) => checked[key] !== baseline.bodies[key],
    );
  const blankChanged =
    baseline !== null &&
    checked !== null &&
    Object.keys(baseline.bodies).some(
      (key) =>
        checked[key] !== baseline.bodies[key] &&
        (checked[key] ?? "").trim().length === 0,
    );

  useEffect(() => {
    queryClient.setQueryDefaults(teacherAiPromptsDraftKey, {
      gcTime: Infinity,
    });
    queryClient.setQueryData(teacherAiPromptsDraftKey, draft);
  }, [queryClient, draft]);
  const setNavigationDraft = navigation?.setDraft;
  useEffect(() => {
    setNavigationDraft?.("ai-prompts", {
      dirty,
      discard: () => {
        setDraft(null);
        setConflict(false);
        resetMutationRef.current();
        queryClient.removeQueries({ queryKey: teacherAiPromptsDraftKey });
      },
    });
    return () =>
      setNavigationDraft?.("ai-prompts", {
        dirty: false,
        discard: () => {},
      });
  }, [dirty, queryClient, setNavigationDraft]);

  function setSlotDraft(key: string, value: string): void {
    if (base === undefined || baseline === null) return;
    setDraft((previous) => ({
      base: previous?.base ?? base,
      bodies: { ...(previous?.bodies ?? baseline.bodies), [key]: value },
    }));
    setSaved(false);
    setConflict(false);
    if (saveMutation.isError) {
      saveMutation.reset();
    }
  }

  function resetSlot(key: string): void {
    if (baseline === null) return;
    setSlotDraft(key, baseline.slotsByKey[key]?.defaultBody ?? "");
  }

  async function handleSave(): Promise<void> {
    if (baseline === null || checked === null || base === undefined) return;
    const updates = Object.keys(baseline.bodies)
      .filter((key) => checked[key] !== baseline.bodies[key])
      .map((key) => {
        const text = checked[key] ?? "";
        return {
          key: key as AiPromptSlotState["key"],
          body:
            text.trim() === (baseline.slotsByKey[key]?.defaultBody ?? "").trim()
              ? null
              : text,
        };
      });
    if (updates.length === 0) return;
    await saveMutation.mutateAsync(
      { updates, baseUpdatedAt: base.updatedAt },
      {
        onSuccess: () => {
          setDraft(null);
          setConflict(false);
          setSaved(true);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.code === "AI_SETTINGS_STALE") {
            setConflict(true);
          }
        },
      },
    );
  }

  async function handleStandaloneSave(): Promise<void> {
    try {
      await handleSave();
    } catch {
      // 失败与冲突提示已由 saveMutation.isError / conflict 渲染 role="alert"
    }
  }

  const sharedSave = useAiSettingsSave("ai-prompts", {
    dirty,
    blocked: baseline === null || promptsQuery.isError || blankChanged,
    save: handleSave,
  });

  if (promptsQuery.isPending) {
    return (
      <section
        aria-labelledby="teacher-ai-prompts-title"
        className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground"
      >
        <Loader2 aria-hidden className="mr-2 inline size-4 animate-spin" />
        正在加载 AI 提示词…
      </section>
    );
  }
  if (promptsQuery.isError || baseline === null) {
    return (
      <section
        aria-labelledby="teacher-ai-prompts-title"
        className="rounded-xl border border-destructive/30 bg-destructive/5 p-5 text-sm text-destructive"
      >
        <TriangleAlert aria-hidden className="mr-2 inline size-4" />
        AI 提示词加载失败：
        {promptsQuery.error instanceof Error
          ? promptsQuery.error.message
          : "请稍后重试"}
        <Button
          type="button"
          variant="outline"
          className="ml-3 min-h-9 px-3"
          onClick={() => void promptsQuery.refetch()}
        >
          重试
        </Button>
      </section>
    );
  }

  return (
    <section
      aria-labelledby="teacher-ai-prompts-title"
      className="rounded-xl border border-border bg-card"
    >
      <div className="px-4 py-3 sm:px-5">
        <h2 id="teacher-ai-prompts-title" className="font-semibold">
          备课与学情提示词
        </h2>
        <p className="mt-1 text-sm leading-5 text-muted-foreground">
          出题助手与学情数据包（5 个任务目标）交给 AI
          使用的提示词，可按场景自定义；保存后下一次复制或导出立即生效。
        </p>
      </div>
      {GROUP_ORDER.map((group) => {
        const slots = data?.slots.filter((slot) => slot.group === group) ?? [];
        const changedCount = slots.filter(
          (slot) => checked?.[slot.key] !== baseline.bodies[slot.key],
        ).length;
        const customCount = slots.filter((slot) => slot.isCustom).length;
        return (
          <div
            key={group}
            className="group border-t border-border px-4 py-2 sm:px-5"
          >
            <button
              type="button"
              aria-controls={`teacher-ai-prompts-${group}`}
              aria-expanded={openGroups[group] ?? false}
              onClick={() => {
                setOpenGroups((previous) => ({
                  ...previous,
                  [group]: !previous[group],
                }));
              }}
              className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold">
                  {GROUP_LABELS[group]}
                </span>
                <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">
                  {changedCount > 0
                    ? `${changedCount} 项未保存`
                    : customCount > 0
                      ? `${customCount} 项已自定义`
                      : "使用默认提示词"}
                </span>
              </span>
              <ChevronDown
                aria-hidden
                className={`size-4 shrink-0 transition-transform ${openGroups[group] ? "rotate-180" : ""}`}
              />
            </button>
            <div id={`teacher-ai-prompts-${group}`} hidden={!openGroups[group]}>
              {slots.map((slot) => {
                const isChanged =
                  checked !== null &&
                  checked[slot.key] !== baseline.bodies[slot.key];
                return (
                  <div key={slot.key} className="mt-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor={`ai-prompt-${slot.key}`}
                        className="text-sm font-medium"
                      >
                        {slot.title}
                        {slot.isCustom ? (
                          <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
                            已自定义
                          </span>
                        ) : null}
                        {isChanged ? (
                          <span className="ml-2 text-xs font-medium text-primary">
                            未保存
                          </span>
                        ) : null}
                      </label>
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-9 px-3 text-xs"
                        disabled={
                          checked !== null &&
                          checked[slot.key] === slot.defaultBody
                        }
                        onClick={() => resetSlot(slot.key)}
                      >
                        <RotateCcw aria-hidden className="mr-1 size-3.5" />
                        恢复默认
                      </Button>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {slot.description}
                    </p>
                    <textarea
                      id={`ai-prompt-${slot.key}`}
                      value={checked?.[slot.key] ?? ""}
                      onChange={(event) =>
                        setSlotDraft(slot.key, event.target.value)
                      }
                      rows={slot.group === "content-ai" ? 3 : 9}
                      maxLength={AI_PROMPT_BODY_MAX_CHARS}
                      aria-label={`${slot.title}提示词正文`}
                      className="min-h-24 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                    />
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      <div
        hidden={
          sharedSave && !conflict && !saveMutation.isError && !blankChanged
        }
        className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 sm:px-5"
      >
        <div className="space-y-1 text-sm">
          {conflict ? (
            <p role="alert" className="text-destructive">
              <TriangleAlert aria-hidden className="mr-1 inline size-4" />
              提示词已在其他页面被修改。可
              <button
                type="button"
                className="underline underline-offset-2"
                onClick={() => {
                  setDraft(null);
                  setConflict(false);
                  saveMutation.reset();
                  void queryClient.invalidateQueries({
                    queryKey: teacherAiPromptsKey,
                  });
                }}
              >
                放弃本地更改并重新加载
              </button>
              ，或把本页内容复制留底后重试。
            </p>
          ) : null}
          {saveMutation.isError && !conflict ? (
            <p role="alert" className="text-destructive">
              <TriangleAlert aria-hidden className="mr-1 inline size-4" />
              保存失败：
              {saveMutation.error instanceof Error
                ? saveMutation.error.message
                : "请稍后重试"}
              ，已保留编辑可重试。
            </p>
          ) : null}
          {saved && !dirty ? (
            <p role="status" className="text-emerald-700 dark:text-emerald-300">
              已保存。
            </p>
          ) : null}
          {blankChanged ? (
            <p className="text-muted-foreground">
              有槽位正文为空：请填写内容，或用「恢复默认」提交默认值。
            </p>
          ) : null}
        </div>
        {!sharedSave && (
          <Button
            busy={saveMutation.isPending}
            type="button"
            className="min-h-11 px-5"
            disabled={!dirty || blankChanged || saveMutation.isPending}
            onClick={() => void handleStandaloneSave()}
          >
            保存全部改动
          </Button>
        )}
      </div>
    </section>
  );
}
