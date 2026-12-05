import { QueryClientContext } from "@tanstack/react-query";
import { Bot, ChevronDown, Sparkles } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SectionCard } from "@/components/patterns/SectionCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { AiConnectionManager } from "@/features/student-ai/AiConnectionManager";
import { studentAiQueueSummaryKey } from "@/features/student-ai/ai-queue-queries";
import { formatCnTime } from "@/lib/time";

const companionTaskListSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    tasks: z.array(
      z.object({
        id: z.string().min(1),
        prompt: z.string(),
        status: z.enum(["queued", "running", "completed", "failed"]),
        resultText: z.string().nullable().optional(),
        openedAt: z.string().nullable().optional(),
        createdAt: z.string(),
      }),
    ),
  }),
});

type CompanionTaskItem = z.infer<
  typeof companionTaskListSchema
>["data"]["tasks"][number];

const TASK_STATUS_LABEL: Record<CompanionTaskItem["status"], string> = {
  queued: "排队中",
  running: "处理中",
  completed: "已完成",
  failed: "未成功",
};

const TASK_STATUS_VARIANT: Record<
  CompanionTaskItem["status"],
  "neutral" | "info" | "success" | "danger"
> = {
  queued: "neutral",
  running: "info",
  completed: "success",
  failed: "danger",
};

function CompanionMemorySummarySection() {
  const queryClient = useContext(QueryClientContext);
  const [open, setOpen] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<CompanionTaskItem[]>([]);
  const [prompt, setPrompt] = useState("");
  const markedOpenedIdsRef = useRef<Set<string>>(new Set());

  const loadTasks = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/student/ai/companion-tasks", {
        credentials: "include",
        headers: { "x-portal": "student" },
      });
      if (!response.ok) {
        throw new Error(`加载伴学记录失败（HTTP ${response.status}）`);
      }
      const parsed = companionTaskListSchema.parse(await response.json());
      setTasks(parsed.data.tasks);
      setLoadedOnce(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载伴学记录失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || tasks.length === 0) return;
    const unreadCompleted = tasks
      .slice(0, 10)
      .filter(
        (task) =>
          task.status === "completed" &&
          task.openedAt === null &&
          !markedOpenedIdsRef.current.has(task.id),
      );
    if (unreadCompleted.length === 0) return;

    let cancelled = false;
    for (const task of unreadCompleted) {
      markedOpenedIdsRef.current.add(task.id);
    }
    void (async () => {
      let anyMarked = false;
      for (const task of unreadCompleted) {
        try {
          const res = await fetch(
            `/api/student/ai/companion-tasks/${encodeURIComponent(task.id)}/opened`,
            {
              method: "POST",
              credentials: "include",
              headers: { "x-portal": "student" },
            },
          );
          if (res.ok) {
            anyMarked = true;
            const nowIso = new Date().toISOString();
            if (!cancelled) {
              setTasks((prev) =>
                prev.map((item) =>
                  item.id === task.id ? { ...item, openedAt: nowIso } : item,
                ),
              );
            }
          } else {
            markedOpenedIdsRef.current.delete(task.id);
          }
        } catch {
          markedOpenedIdsRef.current.delete(task.id);
        }
      }
      if (anyMarked && queryClient) {
        void queryClient.invalidateQueries({
          queryKey: studentAiQueueSummaryKey,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, queryClient, tasks]);

  const handleToggle = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen && !loadedOnce && !loading) {
      void loadTasks();
    }
  };

  const handleSubmitPrompt = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/student/ai/companion-tasks", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-portal": "student",
        },
        body: JSON.stringify({ prompt: trimmed }),
      });
      if (!response.ok) {
        throw new Error(`提交提问失败（HTTP ${response.status}）`);
      }
      setPrompt("");
      await loadTasks();
      if (queryClient) {
        void queryClient.invalidateQueries({
          queryKey: studentAiQueueSummaryKey,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交提问失败。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SectionCard
      padding="none"
      className="overflow-hidden"
      aria-label="学习记忆与伴学记录"
    >
      <details
        className="group"
        open={open}
        onToggle={(event) => handleToggle(event.currentTarget.open)}
      >
        <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3.5 text-left outline-none transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring sm:px-5 [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden
              className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
            >
              <Sparkles className="size-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-foreground">
                学习记忆与近期伴学记录
              </span>
              <span className="block text-xs text-muted-foreground">
                查看近期向 AI 助教发起的学习提问摘要，或登记一条待复盘问题。
              </span>
            </span>
          </span>
          <ChevronDown
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
          />
        </summary>

        <div className="space-y-3 border-t border-[var(--border-hairline)] px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="text"
              aria-label="登记伴学问题"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="记录一条想让 AI 助教协助梳理的问题…"
              className="min-h-10 min-w-52 flex-1"
            />
            <Button
              type="button"
              variant="outline"
              disabled={submitting || prompt.trim().length === 0}
              onClick={() => void handleSubmitPrompt()}
              className="min-h-10 shrink-0"
            >
              {submitting ? "正在登记…" : "登记问题"}
            </Button>
          </div>

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          {loading ? (
            <p role="status" className="text-xs text-muted-foreground">
              正在读取近期伴学记录…
            </p>
          ) : tasks.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              暂无近期伴学提问记录。在作答或阅读讲义时发起的求助会自动汇总到这里。
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40">
              {tasks.slice(0, 10).map((task) => {
                const unread =
                  task.status === "completed" && task.openedAt === null;
                const replyText = task.resultText?.trim() ?? "";
                return (
                  <li
                    key={task.id}
                    className="space-y-2 px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 break-words font-medium text-foreground">
                        {task.prompt}
                      </span>
                      <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                        <Badge variant={TASK_STATUS_VARIANT[task.status]}>
                          {unread
                            ? `${TASK_STATUS_LABEL[task.status]} · 未读`
                            : TASK_STATUS_LABEL[task.status]}
                        </Badge>
                        <span className="tabular-nums">
                          {formatCnTime(task.createdAt)}
                        </span>
                      </span>
                    </div>
                    {replyText.length > 0 ? (
                      <p className="rounded-md border border-[var(--border-hairline)] bg-card px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                        {replyText}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </details>
    </SectionCard>
  );
}

export default function StudentAiConnectionPage() {
  const { portal } = usePortalRuntime();
  return (
    <PageShellContainer width="reading" className="space-y-6 pb-8">
      <PageHeader
        icon={<Bot className="size-4" />}
        title="连接 AI"
        description="选择顺手的连接方式，在题目与讲义旁随时提问、获取思路启发与错因复盘。"
      />
      <AiConnectionManager />
      {portal === "student" || portal === "personal" ? (
        <CompanionMemorySummarySection />
      ) : null}
    </PageShellContainer>
  );
}
