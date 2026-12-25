/**
 * Student AI Companion Panel
 *
 * - Focuses purely on per-question formal AI help tasks when `runId` + `questionId` are provided.
 * - Falls back to standalone companion note/question transcripts (`/api/v3/cognitive/chats/*`) otherwise,
 *   honestly indicating record persistence without fake AI reasoning spinners.
 */
import type { OwnClassKernelClient } from "@ownclass/web-sdk";
import {
  MessageSquareText,
  PanelRight,
  Send,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { Link, UNSAFE_LocationContext } from "react-router";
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
  readonly nodeId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly accountId?: string | null | undefined;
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

export function KernelAiCompanionPanel({
  client,
  transcriptId,
  runId,
  nodeId,
  questionId,
  accountId,
  isActive = true,
  readOnly = false,
  externalDraft,
  displayMode: controlledDisplayMode,
  onDisplayModeChange,
  onClose,
}: KernelAiCompanionPanelProps) {
  const isFormalQuestionMode = Boolean(runId);
  const hasRouter = useContext(UNSAFE_LocationContext) !== null;
  const [storedDisplayMode, setStoredDisplayMode] =
    useAiCompanionDisplayMode(accountId);
  const effectiveDisplayMode = controlledDisplayMode ?? storedDisplayMode;
  const handleToggleDisplayMode = () => {
    const next: AiCompanionDisplayMode =
      effectiveDisplayMode === "docked" ? "floating" : "docked";
    if (onDisplayModeChange) onDisplayModeChange(next);
    else setStoredDisplayMode(next);
  };

  const [turns, setTurns] = useState<readonly ChatTurn[]>([]);
  const [promptInput, setPromptInput] = useState(
    () => externalDraft?.text ?? "",
  );
  const appliedDraftSeqRef = useRef<number | null>(externalDraft?.seq ?? null);
  useEffect(() => {
    if (
      externalDraft !== undefined &&
      externalDraft.seq !== appliedDraftSeqRef.current
    ) {
      appliedDraftSeqRef.current = externalDraft.seq;
      if (!isFormalQuestionMode) setPromptInput(externalDraft.text);
    }
  }, [externalDraft, isFormalQuestionMode]);

  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    sessionEpochRef.current += 1;
    const epoch = sessionEpochRef.current;
    setBusy(false);
    setTurns([]);
    setQueuedPrompt(null);
    setStatusMsg(null);
    if (isFormalQuestionMode) return;

    const ac = new AbortController();
    void (async () => {
      const chatRes = await client.getCognitiveChat(transcriptId, ac.signal);
      if (
        ac.signal.aborted ||
        !mountedRef.current ||
        sessionEpochRef.current !== epoch
      ) {
        return;
      }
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

  const persistTurnText = async (
    baseTurns: readonly ChatTurn[],
    textToSend: string,
    capturedEpoch: number,
    capturedTranscriptId: string,
  ): Promise<readonly ChatTurn[] | null> => {
    const nextTurns: readonly ChatTurn[] = [
      ...baseTurns,
      {
        role: "student",
        text: textToSend,
        createdAt: new Date().toISOString(),
      },
    ];
    const res = await client.saveCognitiveChat(capturedTranscriptId, {
      turns: nextTurns,
    });
    if (!mountedRef.current || sessionEpochRef.current !== capturedEpoch) {
      return null;
    }
    if (res.ok) {
      setTurns(nextTurns);
      setStatusMsg(
        "提问已保存至伴学记录（当前为问题记录模式，未触发实时 AI 回复；如需 AI 辅导请进入具体题目使用正式助教通道）",
      );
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
      setStatusMsg("已加入保存队列，上一条记录写入完成后自动保存");
      return;
    }
    const capturedEpoch = sessionEpochRef.current;
    const capturedTranscriptId = transcriptId;
    setBusy(true);
    setStatusMsg(null);
    setPromptInput("");
    try {
      await persistTurnText(
        turns,
        trimmed,
        capturedEpoch,
        capturedTranscriptId,
      );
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
      void persistTurnText(
        turns,
        nextText,
        capturedEpoch,
        capturedTranscriptId,
      ).finally(() => {
        if (mountedRef.current && sessionEpochRef.current === capturedEpoch) {
          setBusy(false);
        }
      });
    }
  }, [busy, isFormalQuestionMode, queuedPrompt, readOnly, transcriptId, turns]);

  return (
    <TutorDrawerSurface
      as="aside"
      aria-label="AI 伴学"
      data-companion-display-mode={effectiveDisplayMode}
      className="space-y-3.5 p-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
        <span className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <Sparkles aria-hidden className="size-4 shrink-0 text-primary" />
          <span>AI 伴学</span>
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
        <TutorStatusBanner tone="neutral" role="status">
          {statusMsg}
        </TutorStatusBanner>
      ) : null}

      {runId ? (
        <KernelFormalQuestionAiSection
          runId={runId}
          nodeId={nodeId}
          questionId={questionId}
          accountId={accountId}
          isActive={isActive}
          externalDraft={externalDraft}
        />
      ) : (
        <div className="space-y-2.5">
          <div
            data-slot="companion-offline-note-notice"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground"
          >
            <span>
              当前为独立伴学记录页：输入的问题仅保存至学习记录，不直接调用在线大模型。如需实时 AI 辅导，请在具体题目中发起正式助教求助。
            </span>
            {hasRouter ? (
              <Link
                to="/s/settings"
                className="inline-flex min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 font-medium text-primary hover:underline"
              >
                <Settings aria-hidden className="size-3" />
                <span>AI 连接设置</span>
              </Link>
            ) : (
              <a
                href="/s/settings"
                className="inline-flex min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 font-medium text-primary hover:underline"
              >
                <Settings aria-hidden className="size-3" />
                <span>AI 连接设置</span>
              </a>
            )}
          </div>

          <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <MessageSquareText aria-hidden className="size-3.5 shrink-0" />
            <span>伴学对话记录（{turns.length}）</span>
          </div>
          {turns.length === 0 ? (
            <div className="rounded-lg bg-[var(--surface-subtle)]/45 px-3 py-2.5 leading-relaxed text-muted-foreground">
              写下当前卡住的步骤或疑问先留存记录，稍后可在题目正式助教通道中整理提问。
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
                排队待存：{queuedPrompt}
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
                placeholder={busy ? "继续输入下一条记录排队…" : "输入伴学提问…"}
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
      )}
    </TutorDrawerSurface>
  );
}
