/**
 * Plane 2 Cognitive AI Companion & Memory Panel (Backed by `cognitive.db` via `/api/v3/cognitive/*`)
 *
 * - Reads deterministic OutboxEnvelopeV2-derived memories (`GET /api/v3/cognitive/memories`).
 * - Supports authoritative `user_edit` and `user_delete_tombstone` overrides (`PUT /api/v3/cognitive/memories/:id/override`) with tombstone undo.
 * - Persists authoritative student AI chat transcripts (`POST /api/v3/cognitive/chats/:transcriptId`) with message queueing while in-flight.
 */
import type {
  OwnClassKernelClient,
  ResolvedCognitiveMemory,
} from "@ownclass/web-sdk";
import {
  Brain,
  Check,
  Clock3,
  MessageSquareText,
  Pencil,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface KernelAiCompanionPanelProps {
  readonly client: OwnClassKernelClient;
  readonly transcriptId: string;
  readonly readOnly?: boolean | undefined;
  readonly externalDraft?: { readonly text: string; readonly seq: number } | undefined;
  readonly onClose?: (() => void) | undefined;
}

interface ChatTurn {
  readonly role: "student" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

interface DeletedMemorySnapshot {
  readonly memoryId: string;
  readonly content: string;
}

type PanelSectionFilter = "all" | "chat" | "memory";

export function KernelAiCompanionPanel({
  client,
  transcriptId,
  readOnly = false,
  externalDraft,
  onClose,
}: KernelAiCompanionPanelProps) {
  const [memories, setMemories] = useState<readonly ResolvedCognitiveMemory[]>(
    [],
  );
  const [turns, setTurns] = useState<readonly ChatTurn[]>([]);
  const [sectionFilter, setSectionFilter] = useState<PanelSectionFilter>("all");
  const [promptInput, setPromptInput] = useState(() => externalDraft?.text ?? "");
  const appliedDraftSeqRef = useRef<number | null>(externalDraft?.seq ?? null);
  useEffect(() => {
    if (
      externalDraft !== undefined &&
      externalDraft.seq !== appliedDraftSeqRef.current
    ) {
      appliedDraftSeqRef.current = externalDraft.seq;
      setSectionFilter("all");
      setPromptInput(externalDraft.text);
    }
  }, [externalDraft]);
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [lastDeleted, setLastDeleted] = useState<DeletedMemorySnapshot | null>(
    null,
  );
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [warmBusy, setWarmBusy] = useState(false);
  const warmTimerRef = useRef<number | null>(null);

  const reloadMemories = async (signal?: AbortSignal) => {
    const res = await client.getCognitiveMemories(signal);
    if (signal?.aborted) return;
    if (res.ok) {
      setMemories(res.value.memories);
    } else {
      setStatusMsg(res.error.message);
    }
  };

  useEffect(() => {
    setTurns([]);
    setEditingId(null);
    setEditDraft("");
    setQueuedPrompt(null);
    setLastDeleted(null);
    setStatusMsg(null);
    const ac = new AbortController();
    void (async () => {
      await reloadMemories(ac.signal);
      const chatRes = await client.getCognitiveChat(transcriptId, ac.signal);
      if (ac.signal.aborted) return;
      if (
        chatRes.ok &&
        chatRes.value.content &&
        typeof chatRes.value.content === "object"
      ) {
        const rawTurns = (chatRes.value.content as { turns?: unknown }).turns;
        if (Array.isArray(rawTurns)) {
          setTurns(rawTurns as ChatTurn[]);
        }
      } else if (!chatRes.ok && chatRes.error.code !== "NOT_FOUND") {
        setStatusMsg(chatRes.error.message);
      }
    })();
    return () => ac.abort();
  }, [client, transcriptId]);

  useEffect(() => {
    if (!busy) {
      setWarmBusy(false);
      if (warmTimerRef.current !== null) {
        window.clearTimeout(warmTimerRef.current);
        warmTimerRef.current = null;
      }
      return;
    }
    warmTimerRef.current = window.setTimeout(() => {
      setWarmBusy(true);
    }, 10_000);
    return () => {
      if (warmTimerRef.current !== null) {
        window.clearTimeout(warmTimerRef.current);
        warmTimerRef.current = null;
      }
    };
  }, [busy]);

  const handleSaveEdit = async (memoryId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed || readOnly || busy) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await client.overrideCognitiveMemory({
        memoryId,
        kind: "user_edit",
        editedContent: trimmed,
      });
      if (res.ok) {
        setEditingId(null);
        setEditDraft("");
        await reloadMemories();
        setStatusMsg("已保存记忆修订（权威覆写）");
      } else {
        setStatusMsg(res.error.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMemory = async (memory: ResolvedCognitiveMemory) => {
    if (readOnly || busy) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await client.overrideCognitiveMemory({
        memoryId: memory.memoryId,
        kind: "user_delete_tombstone",
      });
      if (res.ok) {
        setLastDeleted({
          memoryId: memory.memoryId,
          content: memory.content,
        });
        await reloadMemories();
        setStatusMsg("已写入删除墓碑（重建后不再复活）");
      } else {
        setStatusMsg(res.error.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUndoDelete = async () => {
    if (!lastDeleted || readOnly || busy) return;
    const snapshot = lastDeleted;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await client.overrideCognitiveMemory({
        memoryId: snapshot.memoryId,
        kind: "user_edit",
        editedContent: snapshot.content,
      });
      if (res.ok) {
        setLastDeleted(null);
        await reloadMemories();
        setStatusMsg("已撤销删除并恢复认知记忆");
      } else {
        setStatusMsg(res.error.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const persistTurnText = async (
    baseTurns: readonly ChatTurn[],
    textToSend: string,
  ): Promise<readonly ChatTurn[] | null> => {
    const nextTurns: readonly ChatTurn[] = [
      ...baseTurns,
      {
        role: "student",
        text: textToSend,
        createdAt: new Date().toISOString(),
      },
    ];
    const res = await client.saveCognitiveChat(transcriptId, {
      turns: nextTurns,
    });
    if (res.ok) {
      setTurns(nextTurns);
      setStatusMsg("已持久化至认知伴学对话仓");
      return nextTurns;
    }
    setStatusMsg(res.error.message);
    return null;
  };

  const handleSubmitPrompt = async () => {
    const trimmed = promptInput.trim();
    if (!trimmed || readOnly) return;

    // 流式/请求处理中允许先排队下一问（Claude Code 消息排队交互范式）
    if (busy) {
      setQueuedPrompt(trimmed);
      setPromptInput("");
      setStatusMsg("已加入发送队列，当前请求完成后自动发出");
      return;
    }

    setBusy(true);
    setStatusMsg(null);
    setPromptInput("");
    try {
      await persistTurnText(turns, trimmed);
    } finally {
      setBusy(false);
    }
  };

  // 当前请求落盘完成后自动消化排队中的追问
  useEffect(() => {
    if (!busy && queuedPrompt && !readOnly) {
      const nextText = queuedPrompt;
      setQueuedPrompt(null);
      setBusy(true);
      void persistTurnText(turns, nextText).finally(() => {
        setBusy(false);
      });
    }
  }, [busy, queuedPrompt, readOnly, turns]);

  const showMemories = sectionFilter === "all" || sectionFilter === "memory";
  const showChat = sectionFilter === "all" || sectionFilter === "chat";

  return (
    <aside className="space-y-3.5 rounded-xl border border-border/80 bg-card p-4 text-xs shadow-sm">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2.5">
        <span className="flex items-center gap-1.5 font-semibold text-foreground">
          <Sparkles aria-hidden className="size-4 shrink-0 text-primary" />
          <span>认知伴学与记忆（Plane 2）</span>
        </span>
        <div className="flex items-center gap-1">
          <div
            role="tablist"
            aria-label="伴学面板分区"
            className="flex rounded-lg bg-muted p-0.5 text-[11px]"
          >
            {(
              [
                ["all", "全部"],
                ["chat", "对话"],
                ["memory", "记忆"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={sectionFilter === id}
                onClick={() => setSectionFilter(id)}
                className={`min-h-7 rounded-md px-2 font-medium transition-colors ${
                  sectionFilter === id
                    ? "bg-card text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X aria-hidden className="size-4" />
            </button>
          ) : null}
        </div>
      </div>

      {statusMsg ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/70 px-2.5 py-2 text-muted-foreground">
          <span>{statusMsg}</span>
          {lastDeleted && !readOnly ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleUndoDelete()}
              className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 font-medium text-foreground hover:bg-accent disabled:opacity-50"
            >
              <RotateCcw aria-hidden className="size-3" />
              <span>撤销删除</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {busy && warmBusy ? (
        <div className="flex items-center gap-1.5 rounded-lg bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-[var(--status-warning-fg)]">
          <Clock3 aria-hidden className="size-3.5 shrink-0" />
          <span>伴学推理耗时较长，你可以先在下方输入下一问排队…</span>
        </div>
      ) : null}

      {showMemories ? (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <Brain aria-hidden className="size-3.5 shrink-0" />
            <span>确定性学习记忆（{memories.length}）</span>
          </div>
          {memories.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 px-3 py-2.5 text-muted-foreground">
              暂无记忆投影。
            </div>
          ) : (
            <ul className="space-y-2">
              {memories.map((m) => (
                <li
                  key={m.memoryId}
                  className="rounded-lg border border-border/60 bg-background/50 p-2.5"
                >
                  {editingId === m.memoryId ? (
                    <div className="space-y-2">
                      <textarea
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={2}
                        className="w-full rounded-md border border-border bg-background p-2 text-foreground"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSaveEdit(m.memoryId)}
                          className="inline-flex min-h-8 items-center gap-1 rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground disabled:opacity-50"
                        >
                          <Check aria-hidden className="size-3.5" />
                          <span>保存</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="inline-flex min-h-8 items-center gap-1 rounded-md border border-border px-2.5 py-1 hover:bg-muted"
                        >
                          <span>取消</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="leading-relaxed text-foreground">
                          {m.content}
                        </div>
                        {m.userEdited ? (
                          <span className="inline-block rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            已人工修订
                          </span>
                        ) : null}
                      </div>
                      {!readOnly ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(m.memoryId);
                              setEditDraft(m.content);
                            }}
                            className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 py-1 text-primary hover:bg-muted"
                          >
                            <Pencil aria-hidden className="size-3" />
                            <span>编辑</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteMemory(m)}
                            className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 py-1 text-destructive hover:bg-destructive/10"
                          >
                            <Trash2 aria-hidden className="size-3" />
                            <span>删除</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {showChat ? (
        <div
          className={`space-y-2 ${showMemories ? "border-t border-border/60 pt-3" : ""}`}
        >
          <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <MessageSquareText aria-hidden className="size-3.5 shrink-0" />
            <span>伴学对话记录（{turns.length}）</span>
          </div>
          <div className="max-h-48 space-y-1.5 overflow-y-auto">
            {turns.map((t, i) => (
              <div
                key={`${t.createdAt}_${i}`}
                className="rounded-lg bg-muted/50 px-2.5 py-2 leading-relaxed"
              >
                <span className="font-semibold text-foreground">
                  {t.role === "student" ? "我：" : "AI："}
                </span>
                <span>{t.text}</span>
              </div>
            ))}
          </div>

          {queuedPrompt ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-2.5 py-1.5">
              <span className="truncate text-muted-foreground">
                排队待发：{queuedPrompt}
              </span>
              <button
                type="button"
                onClick={() => {
                  setPromptInput(queuedPrompt);
                  setQueuedPrompt(null);
                }}
                className="shrink-0 font-medium text-primary hover:underline"
              >
                撤回编辑
              </button>
            </div>
          ) : null}

          {!readOnly ? (
            <div className="flex gap-2">
              <input
                type="text"
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSubmitPrompt();
                  }
                }}
                placeholder={busy ? "继续输入下一问排队…" : "输入伴学提问…"}
                className="min-h-9 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <button
                type="button"
                disabled={!promptInput.trim()}
                onClick={() => void handleSubmitPrompt()}
                className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
              >
                <Send aria-hidden className="size-3.5" />
                <span>{busy ? "排队" : "发送"}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
