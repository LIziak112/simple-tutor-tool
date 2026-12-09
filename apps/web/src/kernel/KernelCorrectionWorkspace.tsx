/**
 * 干净原题防剧透重做订正工作台 + 跨题复盘上下文桥：
 * - 默认遮蔽原错选、参考答案与解析，配「查看原答案与解析」显隐开关；
 * - 客观题（单选/多选/判断/填空）支持订正台内重选并即时本地核对正误；
 * - 挂载绑定 `/api/v3/scratch-drafts/:runId/:nodeId?phase=correction` 的白名单 `PaperEditor` 订正演算纸；
 * - 集成错因反思笔记保存与按需展开 `GET /api/student/notebook/questions/:questionId` 跨卷历史。
 */
import type { RunId } from '@learning-kernel/core';
import { optionIndexToLetter, type ParsedQuestionMeta } from '@ownclass/web-sdk';
import { QueryClientContext } from '@tanstack/react-query';
import {
  INK_LOGICAL_WIDTH, NOTE_MAX_DELETED_POINTS, NOTE_PAPER_HEIGHT_MAX,
  type InkDoc, type NoteBackground, type NoteDoc, noteDocSchema,
  type QuestionAnswers, type RubricReview, type StudentNotebookData,
  type StudentQuestionReviewFact, studentNotebookDataSchema,
} from '@tutor/contract';
import { Eye, EyeOff, History } from 'lucide-react';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { InkEngine } from '@/features/ink/engine/ink-engine';
import { PaperEditor } from '@/features/ink/PaperEditor';
import { DirectiveSessionProvider } from '@/features/markdown/directives/session-context';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { randomUuid } from '@/lib/uuid';

export interface KernelReviewWorkspaceContextValue {
  readonly runId: RunId;
  readonly reviewAttemptId: string | undefined;
  readonly baseUrl: string;
  readonly readOnly: boolean;
  readonly questionNoByNodeId: ReadonlyMap<string, number>;
  readonly reviewFactByNodeId: ReadonlyMap<string, StudentQuestionReviewFact>;
  readonly rubricByNodeId: ReadonlyMap<string, RubricReview>;
  readonly onCorrectionSaved: (
    nodeId: string,
    correction: { readonly text: string; readonly revision: number; readonly updatedAt: string } | null,
  ) => void;
  readonly onRubricUpdated: (nodeId: string, review: RubricReview) => void;
}

export const KernelReviewWorkspaceContext = createContext<KernelReviewWorkspaceContextValue | null>(null);

export function useKernelReviewWorkspaceContext(): KernelReviewWorkspaceContextValue | null {
  return useContext(KernelReviewWorkspaceContext);
}

const BLANK_CORRECTION_DOC: NoteDoc = {
  version: 1, ink: { width: INK_LOGICAL_WIDTH, strokes: [] }, paperHeightLogical: 400, background: 'grid',
};

const scratchCloudReadSchema = z.object({
  ok: z.literal(true),
  value: z.object({ revision: z.number().int().nonnegative(), document: noteDocSchema.nullable() }),
});
const scratchCloudWriteSchema = z.object({
  ok: z.literal(true),
  value: z.object({ status: z.literal('saved'), newRevision: z.number().int().positive() }),
});

function noteDocToAtrament(doc: NoteDoc): InkDoc {
  return {
    engine: 'atrament', version: 1,
    data: {
      width: INK_LOGICAL_WIDTH, strokes: doc.ink.strokes,
      ...(doc.ink.deleted && doc.ink.deleted.length > 0 ? { deleted: doc.ink.deleted } : {}),
    },
    updatedAt: doc.ink.strokes.length + (doc.ink.deleted?.length ?? 0),
  };
}

function correctionPadStorageKey(runId: string, nodeId: string): string {
  return `ownclass:correction-pad:v1:${JSON.stringify([runId, nodeId])}`;
}

export interface KernelCorrectionWorkspaceProps {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly attemptId?: string | undefined;
  readonly questionId?: string | undefined;
  readonly questionNo: number;
  readonly stemMd: string;
  readonly meta: ParsedQuestionMeta;
  readonly releasedAnswers: QuestionAnswers | null;
  readonly fallbackAnswerText: string | null;
  readonly studentOriginalDisplay: string;
  readonly solutionMarkdowns: readonly { readonly label: string; readonly content: string }[];
  readonly initialFact?: StudentQuestionReviewFact | undefined;
  readonly spoilerVisible: boolean;
  readonly onSpoilerVisibleChange: (visible: boolean) => void;
  readonly baseUrl?: string | undefined;
  readonly onCorrectionSaved?: KernelReviewWorkspaceContextValue['onCorrectionSaved'] | undefined;
}

function checkObjectiveRedo(
  qType: string, releasedAnswers: QuestionAnswers | null, fallbackAnswerText: string | null,
  choicePicked: number | null, multiPicked: ReadonlySet<number>, judgePicked: boolean | null, fillInputs: readonly string[],
): boolean | null {
  if (qType === 'choice' || qType === 'single-choice') {
    if (choicePicked === null) return null;
    if (releasedAnswers?.kind === 'choice') return choicePicked === releasedAnswers.index;
    return fallbackAnswerText ? optionIndexToLetter(choicePicked) === fallbackAnswerText.trim().toUpperCase() : null;
  }
  if (qType === 'multi' || qType === 'multi-choice' || qType === 'multiple-choice') {
    if (multiPicked.size === 0) return null;
    const pickedSorted = [...multiPicked].sort((a, b) => a - b);
    if (releasedAnswers?.kind === 'multi') {
      const target = [...releasedAnswers.indexes].sort((a, b) => a - b);
      return pickedSorted.length === target.length && pickedSorted.every((v, i) => v === target[i]);
    }
    if (!fallbackAnswerText) return null;
    const letters = pickedSorted.map((idx) => optionIndexToLetter(idx)).join('');
    const normRef = fallbackAnswerText.replace(/[^A-Za-z]/g, '').toUpperCase().split('').sort().join('');
    return normRef.length > 0 ? letters === normRef : null;
  }
  if (qType === 'judge' || qType === 'true-false') {
    if (judgePicked === null) return null;
    if (releasedAnswers?.kind === 'judge') return judgePicked === releasedAnswers.value;
    if (!fallbackAnswerText) return null;
    const norm = fallbackAnswerText.trim().toLowerCase();
    if (norm === '对' || norm === '正确' || norm === 'true') return judgePicked === true;
    if (norm === '错' || norm === '错误' || norm === 'false') return judgePicked === false;
    return null;
  }
  if (qType === 'fill') {
    if (fillInputs.every((v) => v.trim() === '')) return null;
    if (releasedAnswers?.kind === 'fill') {
      return releasedAnswers.blanks.every((acceptedList, idx) => acceptedList.some((acc) => acc.trim() === (fillInputs[idx] ?? '').trim()));
    }
    return fallbackAnswerText ? (fillInputs[0] ?? '').trim() === fallbackAnswerText.trim() : null;
  }
  return null;
}

export function KernelCorrectionWorkspace({
  runId, nodeId, attemptId, questionId, questionNo, stemMd, meta,
  releasedAnswers, fallbackAnswerText, studentOriginalDisplay, solutionMarkdowns,
  initialFact, spoilerVisible, onSpoilerVisibleChange, baseUrl = '', onCorrectionSaved,
}: KernelCorrectionWorkspaceProps) {
  const queryClient = useContext(QueryClientContext);
  const qType = meta.questionType;
  const fillBlankCount = releasedAnswers?.kind === 'fill' ? Math.max(1, releasedAnswers.blanks.length) : 1;

  const [choicePicked, setChoicePicked] = useState<number | null>(null);
  const [multiPicked, setMultiPicked] = useState<Set<number>>(() => new Set());
  const [judgePicked, setJudgePicked] = useState<boolean | null>(null);
  const [fillInputs, setFillInputs] = useState<string[]>(() => Array.from({ length: fillBlankCount }, () => ''));
  const [redoResult, setRedoResult] = useState<'correct' | 'incorrect' | null>(null);

  const engineRef = useRef<InkEngine | null>(null);
  const [padDoc, setPadDoc] = useState<NoteDoc>(BLANK_CORRECTION_DOC);
  const padRevisionRef = useRef<number>(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [padStatus, setPadStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'local_only'>('loading');

  const [noteText, setNoteText] = useState<string>(() => initialFact?.correction?.text ?? '');
  const [noteRevision, setNoteRevision] = useState<number>(() => initialFact?.correction?.revision ?? 0);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteStatus, setNoteStatus] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyData, setHistoryData] = useState<StudentNotebookData | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  const correctionScratchUrl = `${baseUrl}/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}?phase=correction`;
  const storageKey = useMemo(() => correctionPadStorageKey(runId, nodeId), [nodeId, runId]);

  useEffect(() => {
    if (!initialFact?.correction) return;
    setNoteText(initialFact.correction.text);
    setNoteRevision(initialFact.correction.revision);
  }, [initialFact?.correction?.revision, initialFact?.correction?.text]);

  useEffect(() => {
    const ac = new AbortController();
    let localDoc: NoteDoc | null = null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const parsed = noteDocSchema.safeParse(JSON.parse(raw));
        if (parsed.success) localDoc = parsed.data;
      }
    } catch { /* ignore storage limits */ }

    void (async () => {
      try {
        const res = await fetch(correctionScratchUrl, { credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal });
        if (ac.signal.aborted) return;
        if (!res.ok) throw new Error('unavailable');
        const parsed = scratchCloudReadSchema.parse(await res.json());
        padRevisionRef.current = parsed.value.revision;
        const resolved = parsed.value.document ?? localDoc ?? BLANK_CORRECTION_DOC;
        setPadDoc(resolved);
        engineRef.current?.load(noteDocToAtrament(resolved));
        setPadStatus('ready');
      } catch {
        if (ac.signal.aborted) return;
        setPadDoc(localDoc ?? BLANK_CORRECTION_DOC);
        setPadStatus('local_only');
      }
    })();

    return () => { ac.abort(); clearTimeout(saveTimerRef.current); };
  }, [correctionScratchUrl, storageKey]);

  async function flushCorrectionPad(docToSave: NoteDoc) {
    setPadStatus('saving');
    try { window.localStorage.setItem(storageKey, JSON.stringify(docToSave)); } catch { /* ignore */ }
    try {
      const res = await fetch(correctionScratchUrl, {
        method: 'PUT', credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-portal': 'student' },
        body: JSON.stringify({ expectedRevision: padRevisionRef.current, mutationId: randomUuid(), document: docToSave }),
      });
      if (!res.ok) { setPadStatus('local_only'); return; }
      const parsed = scratchCloudWriteSchema.safeParse(await res.json());
      if (parsed.success) padRevisionRef.current = parsed.data.value.newRevision;
      setPadStatus('saved');
    } catch {
      setPadStatus('local_only');
    }
  }

  function schedulePadSave(updater: (cur: NoteDoc) => NoteDoc) {
    setPadDoc((cur) => {
      const parsed = noteDocSchema.safeParse(updater(cur));
      if (!parsed.success) return cur;
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => { void flushCorrectionPad(parsed.data); }, 220);
      return parsed.data;
    });
  }

  async function saveCorrectionNote() {
    if (!attemptId) return;
    setNoteBusy(true);
    setNoteError(null);
    setNoteStatus(null);
    const trimmed = noteText.trim();
    try {
      const res = await fetch(
        `${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/review-facts/${encodeURIComponent(nodeId)}`,
        {
          method: 'PUT', credentials: 'include',
          headers: { 'x-portal': 'student', 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'correction', text: trimmed, expectedRevision: noteRevision }),
        },
      );
      if (!res.ok) {
        const errBody: unknown = await res.json().catch(() => null);
        const msg = typeof errBody === 'object' && errBody !== null && 'message' in errBody && typeof errBody.message === 'string'
          ? errBody.message : '保存订正笔记失败，请重试。';
        throw new Error(msg);
      }
      const nextRev = noteRevision + 1;
      setNoteRevision(nextRev);
      setNoteStatus('错因订正笔记已保存');
      onCorrectionSaved?.(nodeId, trimmed.length > 0 ? { text: trimmed, revision: nextRev, updatedAt: new Date().toISOString() } : null);
      if (queryClient) void queryClient.invalidateQueries({ queryKey: ['student', 'attempt-review-facts', attemptId] });
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : '保存订正笔记失败。');
    } finally {
      setNoteBusy(false);
    }
  }

  useEffect(() => {
    if (!historyOpen || !questionId || historyData !== null) return;
    const ac = new AbortController();
    setHistoryLoading(true);
    void (async () => {
      try {
        const res = await fetch(`${baseUrl}/api/student/notebook/questions/${encodeURIComponent(questionId)}`, { credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal });
        if (ac.signal.aborted || !res.ok) return;
        const parsed = z.object({ ok: z.literal(true), data: studentNotebookDataSchema }).safeParse(await res.json());
        if (!ac.signal.aborted && parsed.success) setHistoryData(parsed.data.data);
      } catch { /* ignore */ }
      finally { if (!ac.signal.aborted) setHistoryLoading(false); }
    })();
    return () => ac.abort();
  }, [baseUrl, historyData, historyOpen, questionId]);

  const isChoice = qType === 'choice' || qType === 'single-choice';
  const isMulti = qType === 'multi' || qType === 'multi-choice' || qType === 'multiple-choice';
  const isJudge = qType === 'judge' || qType === 'true-false';
  const isFill = qType === 'fill';
  const isObjectiveRedoSupported = (isChoice && meta.options.length > 0) || (isMulti && meta.options.length > 0) || isJudge || isFill;
  const initialAtrament = useMemo(() => noteDocToAtrament(padDoc), []);

  return (
    <section aria-label={`第 ${questionNo} 题原题重做订正台`} className="space-y-4 rounded-xl border border-primary/35 bg-card p-4 text-xs shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">原题重做订正台</span>
          <Badge variant={spoilerVisible ? 'neutral' : 'info'}>
            {spoilerVisible ? '已展开原答案与解析对照' : '防剧透模式 · 已隐藏原答案与解析'}
          </Badge>
        </div>
        <Button type="button" variant="outline" size="sm" aria-pressed={spoilerVisible} onClick={() => onSpoilerVisibleChange(!spoilerVisible)} className="min-h-11 gap-1.5 text-xs">
          {spoilerVisible ? <EyeOff aria-hidden className="size-3.5" /> : <Eye aria-hidden className="size-3.5" />}
          <span>查看原答案与解析</span>
        </Button>
      </div>

      {stemMd.trim().length > 0 ? (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3 text-sm text-foreground">
          <DirectiveSessionProvider fill={null}><RichMarkdown source={stemMd} /></DirectiveSessionProvider>
        </div>
      ) : null}

      {isObjectiveRedoSupported ? (
        <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] p-3">
          <div className="font-semibold text-foreground">干净重做自测（不覆盖原卷提交记录）</div>

          {isChoice ? (
            <div role="radiogroup" aria-label="订正重选单选项" className="space-y-1.5">
              {meta.options.map((optText, idx) => {
                const active = choicePicked === idx;
                return (
                  <button key={idx} type="button" role="radio" aria-checked={active} onClick={() => { setChoicePicked(idx); setRedoResult(null); }}
                    className={`flex min-h-11 w-full items-start gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors ${active ? 'border-primary bg-[var(--surface-selected)] font-medium text-foreground' : 'border-[var(--border-control)] bg-card hover:bg-[var(--surface-hover)]'}`}>
                    <span className="font-semibold">{optionIndexToLetter(idx)}.</span><span className="min-w-0 flex-1">{optText}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {isMulti ? (
            <div role="group" aria-label="订正重选多选项" className="space-y-1.5">
              {meta.options.map((optText, idx) => {
                const active = multiPicked.has(idx);
                return (
                  <button key={idx} type="button" aria-pressed={active}
                    onClick={() => { setMultiPicked((prev) => { const next = new Set(prev); if (next.has(idx)) next.delete(idx); else next.add(idx); return next; }); setRedoResult(null); }}
                    className={`flex min-h-11 w-full items-start gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors ${active ? 'border-primary bg-[var(--surface-selected)] font-medium text-foreground' : 'border-[var(--border-control)] bg-card hover:bg-[var(--surface-hover)]'}`}>
                    <span className="font-semibold">{optionIndexToLetter(idx)}.</span><span className="min-w-0 flex-1">{optText}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {isJudge ? (
            <div role="group" aria-label="订正重选判断项" className="flex gap-2">
              {([[true, '正确'], [false, '错误']] as const).map(([val, label]) => (
                <button key={String(val)} type="button" aria-pressed={judgePicked === val} onClick={() => { setJudgePicked(val); setRedoResult(null); }}
                  className={`min-h-11 flex-1 rounded-lg border px-3 text-sm font-medium ${judgePicked === val ? 'border-primary bg-[var(--surface-selected)] text-primary' : 'border-[var(--border-control)] bg-card text-foreground'}`}>
                  {label}
                </button>
              ))}
            </div>
          ) : null}

          {isFill ? (
            <div className="space-y-2">
              {fillInputs.map((val, idx) => (
                <input key={idx} type="text" value={val} aria-label={`订正填空第 ${idx + 1} 空`} placeholder={`输入第 ${idx + 1} 空重做答案…`}
                  onChange={(e) => { const v = e.target.value; setFillInputs((prev) => prev.map((item, i) => (i === idx ? v : item))); setRedoResult(null); }}
                  className="min-h-11 w-full rounded-lg border border-[var(--border-control)] bg-card px-3 text-sm text-foreground" />
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <Button type="button" size="sm" className="min-h-11 px-3.5 text-xs font-semibold"
              onClick={() => { const res = checkObjectiveRedo(qType, releasedAnswers, fallbackAnswerText, choicePicked, multiPicked, judgePicked, fillInputs); if (res !== null) setRedoResult(res ? 'correct' : 'incorrect'); }}>
              核对重做答案
            </Button>
            {redoResult === 'correct' ? <span role="status" className="font-semibold text-[var(--status-success-fg)]">订正重做正确！</span> : null}
            {redoResult === 'incorrect' ? <span role="status" className="font-semibold text-[var(--status-danger-fg)]">仍未答对，可继续推敲或点右上角查看原答案与解析</span> : null}
          </div>
        </div>
      ) : null}

      {spoilerVisible ? (
        <div data-slot="correction-spoiler-panel" className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <div><span className="text-[11px] font-semibold text-muted-foreground">原卷作答：</span><div className="mt-0.5 text-sm text-foreground"><RichMarkdown source={studentOriginalDisplay} /></div></div>
            {fallbackAnswerText ? <div><span className="text-[11px] font-semibold text-[var(--status-success-fg)]">参考答案：</span><div className="mt-0.5 text-sm text-foreground"><RichMarkdown source={fallbackAnswerText} /></div></div> : null}
          </div>
          {solutionMarkdowns.map((entry) => (
            <div key={entry.label} className="border-t border-[var(--border-hairline)] pt-2">
              <div className="text-[11px] font-semibold text-muted-foreground">{entry.label}</div>
              <div className="mt-0.5 text-sm text-foreground"><RichMarkdown source={entry.content} /></div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-foreground">独立订正演算纸{padDoc.ink.strokes.length > 0 ? ` · ${padDoc.ink.strokes.length} 笔` : ''}</span>
          <span role="status" className="text-[11px] text-muted-foreground">
            {padStatus === 'saving' ? '正在同步订正演算…' : padStatus === 'saved' ? '订正演算已存云端' : padStatus === 'local_only' ? '订正演算已存本机' : '与原卷封存演草完全隔离'}
          </span>
        </div>
        <PaperEditor
          label="订正演算纸画布" initial={initialAtrament} engineRef={engineRef} inputEnabled allowFingerWriting
          background={padDoc.background} onBackgroundChange={(nextBg: NoteBackground) => schedulePadSave((cur) => ({ ...cur, background: nextBg }))}
          paperHeightLogical={padDoc.paperHeightLogical} maxPaperHeightLogical={NOTE_PAPER_HEIGHT_MAX}
          onPaperHeightLogicalChange={(nextH) => schedulePadSave((cur) => ({ ...cur, paperHeightLogical: Math.min(NOTE_PAPER_HEIGHT_MAX, Math.max(200, Math.round(nextH))) }))}
          maxDeletedPoints={NOTE_MAX_DELETED_POINTS} clearLabel="清空" onClearRequest={() => engineRef.current?.clear()}
          onDocChange={(nextInkDoc, reason) => {
            if (reason === 'load' || nextInkDoc.engine !== 'atrament') return;
            schedulePadSave((cur) => ({
              ...cur,
              ink: {
                width: INK_LOGICAL_WIDTH, strokes: nextInkDoc.data.strokes,
                ...(nextInkDoc.data.deleted && nextInkDoc.data.deleted.length > 0 ? { deleted: nextInkDoc.data.deleted } : {}),
              },
            }));
          }}
        />
      </div>

      {attemptId ? (
        <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] p-3">
          <label className="block space-y-1.5">
            <span className="font-semibold text-foreground">错因反思与订正笔记</span>
            <textarea value={noteText} maxLength={8000} disabled={noteBusy} placeholder="记录这道题卡住的原因、关键步骤或易错点…"
              onChange={(e) => setNoteText(e.target.value)} className="block min-h-20 w-full rounded-lg border border-[var(--border-control)] bg-card p-2.5 text-sm text-foreground" />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs">
              {noteError ? <span role="alert" className="text-destructive">{noteError}</span> : null}
              {noteStatus ? <span role="status" className="text-[var(--status-success-fg)]">{noteStatus}</span> : null}
            </div>
            <Button type="button" size="sm" disabled={noteBusy} onClick={() => void saveCorrectionNote()} className="min-h-11 px-4 text-xs font-semibold">
              {noteBusy ? '正在保存…' : '保存订正笔记'}
            </Button>
          </div>
        </div>
      ) : null}

      {questionId ? (
        <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
          <Button type="button" variant="ghost" size="sm" aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)} className="min-h-11 gap-1.5 text-xs">
            <History aria-hidden className="size-3.5" /><span>{historyOpen ? '收起跨卷同题历史' : '跨卷同题历史'}</span>
          </Button>
          {historyOpen ? (
            historyLoading ? <p role="status" className="text-muted-foreground">正在加载本题历次记录…</p>
            : !historyData || historyData.rounds.length === 0 ? <p className="text-muted-foreground">暂无其他已交卷轮次的同题记录。</p>
            : (
              <ol className="space-y-1.5">
                {historyData.rounds.map((round) => (
                  <li key={`${round.attemptId}-${round.roundOrdinal}`} className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-foreground">
                      <span>第 {round.roundOrdinal} 轮 · {round.sourceLabel}</span>
                      <span className="text-[11px] text-muted-foreground">{round.submittedAt.slice(0, 10)}</span>
                    </div>
                    {round.correctionNote?.text ? <p className="mt-1 whitespace-pre-wrap text-muted-foreground">历史订正：{round.correctionNote.text}</p> : null}
                  </li>
                ))}
              </ol>
            )
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
