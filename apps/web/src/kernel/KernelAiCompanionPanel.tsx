/**
 * Student AI Companion & Learning Memory Panel
 *
 * - Supports per-question formal AI help tasks when `runId` + `questionId` are provided.
 * - Falls back to standalone cognitive companion transcripts (`/api/v3/cognitive/*`) otherwise.
 * - Reads & manages derived learning memories (`GET / PUT /api/v3/cognitive/memories*`).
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
  PanelRight,
  Pencil,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  TutorDrawerSurface,
  TutorMessageBubble,
  TutorStatusBanner,
} from "@/components/patterns/AiTutorPrimitives";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import {
  type AiCompanionDisplayMode,
  useAiCompanionDisplayMode,
} from "./KernelAiCompanionDock";
import { KernelFormalQuestionAiSection } from "./KernelFormalQuestionAiSection";

export interface KernelAiCompanionPanelProps {
  readonly client: OwnClassKernelClient;
  readonly transcriptId: string;
  readonly runId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly isActive?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly externalDraft?:
    | { readonly text: string; readonly seq: number }
    | undefined;
  readonly displayMode?: AiCompanionDisplayMode | undefined;
  readonly onDisplayModeChange?:
    | ((mode: AiCompanionDisplayMode) => void)
    | undefined;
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

function formatMemoryContent(raw: string): string {
  const delMatch = /^derived:delivery:del_(\w+)$/.exec(raw.trim());
  if (delMatch) return `近期练习作答沉淀 · 记录 #${delMatch[1]}`;
  const vrdMatch = /^derived:verdict:vrd_(\w+)$/.exec(raw.trim());
  if (vrdMatch) return `历次判分结果沉淀 · 记录 #${vrdMatch[1]}`;
  return raw;
}

export function KernelAiCompanionPanel({
  client,
  transcriptId,
  runId,
  questionId,
  isActive = true,
  readOnly = false,
  externalDraft,
  displayMode: controlledDisplayMode,
  onDisplayModeChange,
  onClose,
}: KernelAiCompanionPanelProps) {
  const isFormalQuestionMode = Boolean(runId && questionId);
  const [storedDisplayMode, setStoredDisplayMode] = useAiCompanionDisplayMode();
  const effectiveDisplayMode = controlledDisplayMode ?? storedDisplayMode;
  const handleToggleDisplayMode = () => {
    const next: AiCompanionDisplayMode =
      effectiveDisplayMode === "docked" ? "floating" : "docked";
    if (onDisplayModeChange) onDisplayModeChange(next);
    else setStoredDisplayMode(next);
  };

  const [memories, setMemories] = useState<readonly ResolvedCognitiveMemory[]>([]);
  const [turns, setTurns] = useState<readonly ChatTurn[]>([]);
  const [sectionFilter, setSectionFilter] = useState<PanelSectionFilter>("all");
  const [promptInput, setPromptInput] = useState(() => externalDraft?.text ?? "");
  const appliedDraftSeqRef = useRef<number | null>(externalDraft?.seq ?? null);
  useEffect(() => {
    if (externalDraft !== undefined && externalDraft.seq !== appliedDraftSeqRef.current) {
      appliedDraftSeqRef.current = externalDraft.seq;
      setSectionFilter("all");
      if (!isFormalQuestionMode) setPromptInput(externalDraft.text);
    }
  }, [externalDraft, isFormalQuestionMode]);
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [lastDeleted, setLastDeleted] = useState<DeletedMemorySnapshot | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [warmBusy, setWarmBusy] = useState(false);
  const warmTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
    };
  }, []);

  const reloadMemories = async (expectedEpoch: number, signal?: AbortSignal) => {
    const res = await client.getCognitiveMemories(signal);
    if (signal?.aborted || !mountedRef.current || sessionEpochRef.current !== expectedEpoch) return;
    if (res.ok) {
      setMemories(res.value.memories);
    } else {
      setStatusMsg(res.error.message);
    }
  };

  useEffect(() => {
    sessionEpochRef.current += 1;
    const epoch = sessionEpochRef.current;
    setBusy(false);
    setTurns([]);
    setEditingId(null);
    setEditDraft("");
    setQueuedPrompt(null);
    setLastDeleted(null);
    setStatusMsg(null);
    const ac = new AbortController();
    void (async () => {
      await reloadMemories(epoch, ac.signal);
      if (
        isFormalQuestionMode ||
        ac.signal.aborted ||
        !mountedRef.current ||
        sessionEpochRef.current !== epoch
      ) {
        return;
      }
      const chatRes = await client.getCognitiveChat(transcriptId, ac.signal);
      if (ac.signal.aborted || !mountedRef.current || sessionEpochRef.current !== epoch) return;
      if (
        chatRes.ok &&
        chatRes.value.content &&
        typeof chatRes.value.content === "object"
      ) {
        const rawTurns = (chatRes.value.content as { turns?: unknown }).turns;
        if (Array.isArray(rawTurns)) setTurns(rawTurns as ChatTurn[]);
      } else if (!chatRes.ok && chatRes.error.code !== "NOT_FOUND") {
        setStatusMsg(chatRes.error.message);
      }
    })();
    return () => ac.abort();
  }, [client, isFormalQuestionMode, transcriptId]);

  useEffect(() => {
    if (!busy) {
      setWarmBusy(false);
      if (warmTimerRef.current !== null) {
        window.clearTimeout(warmTimerRef.current);
        warmTimerRef.current = null;
      }
      return;
    }
    warmTimerRef.current = window.setTimeout(() => setWarmBusy(true), 10_000);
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
    const capturedEpoch = sessionEpochRef.current;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await client.overrideCognitiveMemory({
        memoryId,
        kind: "user_edit",
        editedContent: trimmed,
      });
      if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return;
      if (res.ok) {
        setEditingId(null);
        setEditDraft("");
        await reloadMemories(capturedEpoch);
        if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return;
        setStatusMsg("已保存学习记忆修订");
      } else {
        setStatusMsg(res.error.message);
      }
    } finally {
      if (mountedRef.current && sessionEpochRef.current === capturedEpoch) {
        setBusy(false);
      }
    }
  };

  const handleDeleteMemory = async (memory: ResolvedCognitiveMemory) => {
    if (readOnly || busy) return;
    const capturedEpoch = sessionEpochRef.current;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await client.overrideCognitiveMemory({
        memoryId: memory.memoryId,
        kind: "user_delete_tombstone",
      });
      if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return;
      if (res.ok) {
        setLastDeleted({ memoryId: memory.memoryId, content: memory.content });
        await reloadMemories(capturedEpoch);
        if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return;
        setStatusMsg("已删除该条学习记忆");
      } else {
        setStatusMsg(res.error.message);
      }
    } finally {
      if (mountedRef.current && sessionEpochRef.current === capturedEpoch) {
        setBusy(false);
      }
    }
  };

  const handleUndoDelete = async () => {
    if (!lastDeleted || readOnly || busy) return;
    const snapshot = lastDeleted;
    const capturedEpoch = sessionEpochRef.current;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await client.overrideCognitiveMemory({
        memoryId: snapshot.memoryId,
        kind: "user_edit",
        editedContent: snapshot.content,
      });
      if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return;
      if (res.ok) {
        setLastDeleted(null);
        await reloadMemories(capturedEpoch);
        if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return;
        setStatusMsg("已撤销删除并恢复学习记忆");
      } else {
        setStatusMsg(res.error.message);
      }
    } finally {
      if (mountedRef.current && sessionEpochRef.current === capturedEpoch) {
        setBusy(false);
      }
    }
  };

  const persistTurnText = async (
    baseTurns: readonly ChatTurn[],
    textToSend: string,
    capturedEpoch: number,
    capturedTranscriptId: string,
  ): Promise<readonly ChatTurn[] | null> => {
    const nextTurns: readonly ChatTurn[] = [
      ...baseTurns,
      { role: "student", text: textToSend, createdAt: new Date().toISOString() },
    ];
    const res = await client.saveCognitiveChat(capturedTranscriptId, { turns: nextTurns });
    if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) return null;
    if (res.ok) {
      setTurns(nextTurns);
      setStatusMsg("提问已保存至伴学记录");
      return nextTurns;
    }
    setStatusMsg(res.error.message);
    return null;
  };

  const handleSubmitPrompt = async () => {
    const trimmed = promptInput.trim();
    if (!trimmed || readOnly) return;
    if (busy) {
      setQueuedPrompt(trimmed);
      setPromptInput("");
      setStatusMsg("已加入发送队列，当前请求完成后自动发出");
      return;
    }
    const capturedEpoch = sessionEpochRef.current;
    const capturedTranscriptId = transcriptId;
    setBusy(true);
    setStatusMsg(null);
    setPromptInput("");
    try {
      await persistTurnText(turns, trimmed, capturedEpoch, capturedTranscriptId);
    } finally {
      if (mountedRef.current && sessionEpochRef.current === capturedEpoch) {
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    if (!isFormalQuestionMode && !busy && queuedPrompt && !readOnly) {
      const nextText = queuedPrompt;
      const capturedEpoch = sessionEpochRef.current;
      const capturedTranscriptId = transcriptId;
      setQueuedPrompt(null);
      setBusy(true);
      void persistTurnText(turns, nextText, capturedEpoch, capturedTranscriptId).finally(() => {
        if (mountedRef.current && sessionEpochRef.current === capturedEpoch) {
          setBusy(false);
        }
      });
    }
  }, [busy, isFormalQuestionMode, queuedPrompt, readOnly, transcriptId, turns]);

  const showMemories = sectionFilter === "all" || sectionFilter === "memory";
  const showChat = sectionFilter === "all" || sectionFilter === "chat";

  return (
    <TutorDrawerSurface
      as="aside"
      aria-label="AI 伴学与学习记忆"
      data-companion-display-mode={effectiveDisplayMode}
      className="space-y-3.5 p-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
        <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <Sparkles aria-hidden className="size-4 shrink-0 text-primary" />
          <span>AI 伴学与学习记忆</span>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-pressed={effectiveDisplayMode === "docked"}
            onClick={handleToggleDisplayMode}
            title={
              effectiveDisplayMode === "docked"
                ? "切换为浮层面板"
                : "切换为右侧并排对照"
            }
            className={`hidden min-h-7 items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors xl:inline-flex ${
              effectiveDisplayMode === "docked"
                ? "border-primary bg-[var(--surface-selected)] text-primary"
                : "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground hover:text-foreground"
            }`}
          >
            <PanelRight aria-hidden className="size-3.5 shrink-0" />
            <span>
              {effectiveDisplayMode === "docked" ? "右侧并排对照" : "浮层面板"}
            </span>
          </button>
          <div
            role="tablist"
            aria-label="伴学面板分区"
            className="flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5 text-[11px]"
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
                className={`min-h-7 rounded-md px-2.5 font-medium transition-colors ${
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
              className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <X aria-hidden className="size-4" />
            </button>
          ) : null}
        </div>
      </div>

      {statusMsg ? (
        <TutorStatusBanner
          tone="neutral"
          role="status"
          action={
            lastDeleted && !readOnly ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleUndoDelete()}
                className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 font-medium text-foreground hover:bg-[var(--surface-hover)] disabled:opacity-50"
              >
                <RotateCcw aria-hidden className="size-3" />
                <span>撤销删除</span>
              </button>
            ) : null
          }
        >
          {statusMsg}
        </TutorStatusBanner>
      ) : null}

      {busy && warmBusy ? (
        <TutorStatusBanner
          tone="warning"
          role="status"
          icon={<Clock3 aria-hidden className="size-3.5 shrink-0" />}
        >
          伴学推理耗时较长，你可以先在下方输入下一问排队…
        </TutorStatusBanner>
      ) : null}

      {showMemories ? (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <Brain aria-hidden className="size-3.5 shrink-0" />
            <span>学习记忆（{memories.length}）</span>
          </div>
          {memories.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 px-3 py-2.5 text-muted-foreground">
              暂无学习记忆，完成练习或错题归纳后会自动沉淀薄弱点提示。
            </div>
          ) : (
            <ul
              className={`space-y-2 ${sectionFilter === "all" ? "max-h-36 overflow-y-auto pr-1" : ""}`}
            >
              {memories.map((m) => (
                <li
                  key={m.memoryId}
                  className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3"
                >
                  {editingId === m.memoryId ? (
                    <div className="space-y-2">
                      <textarea
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={2}
                        className="w-full rounded-lg border border-[var(--border-control)] bg-card p-2 text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSaveEdit(m.memoryId)}
                          className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-primary px-2.5 py-1 font-medium text-primary-foreground disabled:opacity-50"
                        >
                          <Check aria-hidden className="size-3.5" />
                          <span>保存</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 hover:bg-[var(--surface-hover)]"
                        >
                          <span>取消</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="leading-relaxed text-foreground">
                          {formatMemoryContent(m.content)}
                        </div>
                        {m.userEdited ? (
                          <span className="inline-block rounded-md bg-[var(--surface-selected)] px-1.5 py-0.5 text-[10px] font-medium text-primary">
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
                            className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 py-1 text-primary hover:bg-[var(--surface-hover)]"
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

      {showChat && runId && questionId ? (
        <KernelFormalQuestionAiSection
          runId={runId}
          questionId={questionId}
          isActive={isActive}
          externalDraft={externalDraft}
          className={showMemories ? "border-t border-[var(--border-hairline)] pt-3" : undefined}
        />
      ) : showChat ? (
        <div
          className={`space-y-2.5 ${showMemories ? "border-t border-[var(--border-hairline)] pt-3" : ""}`}
        >
          <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <MessageSquareText aria-hidden className="size-3.5 shrink-0" />
            <span>伴学对话记录（{turns.length}）</span>
          </div>
          {turns.length === 0 ? (
            <div className="rounded-lg bg-[var(--surface-subtle)]/45 px-3 py-2.5 leading-relaxed text-muted-foreground">
              写下当前卡住的步骤或划选题干句子提问，伴学对话会自动保存在本机。
            </div>
          ) : (
            <div className="max-h-56 space-y-2 overflow-y-auto pr-0.5">
              {turns.map((t, i) => (
                <TutorMessageBubble
                  key={`${t.createdAt}_${i}`}
                  speaker={t.role}
                  label={t.role === "student" ? "我：" : "AI："}
                >
                  <RichMarkdown
                    source={t.text}
                    className="inline min-w-0 break-words [&_p]:my-0 [&_p+p]:mt-1.5"
                  />
                </TutorMessageBubble>
              ))}
            </div>
          )}

          {queuedPrompt ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-[var(--border-control)] bg-[var(--surface-subtle)]/50 px-2.5 py-1.5">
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
            <div className="flex gap-2 pt-0.5">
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
                className="min-h-10 flex-1 rounded-xl border border-[var(--border-control)] bg-card px-3 py-1.5 text-foreground shadow-2xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
              />
              <button
                type="button"
                disabled={!promptInput.trim()}
                onClick={() => void handleSubmitPrompt()}
                className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 font-medium text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                <Send aria-hidden className="size-3.5" />
                <span>{busy ? "排队" : "发送"}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </TutorDrawerSurface>
  );
}
