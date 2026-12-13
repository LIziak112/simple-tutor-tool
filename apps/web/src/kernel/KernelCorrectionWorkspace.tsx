/**
 * 干净原题防剧透重做订正工作台 + 跨题复盘上下文桥：
 * - 默认遮蔽原错选、参考答案与解析，配「查看原答案与解析」显隐开关；
 * - 客观题（单选/多选/判断/填空）支持订正台内重选并即时本地核对正误；
 * - 挂载绑定 `/api/v3/scratch-drafts/:runId/:nodeId?phase=correction` 的白名单 `PaperEditor` 订正演算纸（按账号作用域隔离本机保险库，离线未同步笔迹重挂载自动合并自愈）；
 * - 集成错因反思笔记保存（未作答或未开放订正时自动关闭云端保存防 409）与按需展开 `GET /api/student/notebook/questions/:questionId` 跨卷历史。
 */
import type { RunId } from '@learning-kernel/core';
import { optionIndexToLetter, type ParsedQuestionMeta } from '@ownclass/web-sdk';
import { QueryClientContext } from '@tanstack/react-query';
import {
  evaluateCorrectionRedo, INK_LOGICAL_WIDTH, type InkDeletedStroke, type InkDoc,
  NOTE_MAX_DELETED_POINTS, NOTE_PAPER_HEIGHT_MAX, type NoteBackground, type NoteDoc,
  noteDocSchema, type QuestionAnswers, resolveCorrectionRedoSpec, type RubricReview,
  type StudentNotebookData, type StudentQuestionReviewFact, studentNotebookDataSchema,
} from '@tutor/contract';
import { Eye, EyeOff, History } from 'lucide-react';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { getInkAccountSwitchEpoch } from '@/features/ink/annotation-brush-preset-store';
import type { InkEngine } from '@/features/ink/engine/ink-engine';
import { getInkProfileAccount, getInkProfileSelection, useInkProfileSelection } from '@/features/ink/ink-profile-store';
import { PaperEditor } from '@/features/ink/PaperEditor';
import { DirectiveSessionProvider } from '@/features/markdown/directives/session-context';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { getExtendedPracticePreference, useExtendedPracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { currentLearnerSession } from '@/lib/learner-session-epoch';
import { randomUuid } from '@/lib/uuid';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';

export interface KernelReviewWorkspaceContextValue {
  readonly runId: RunId;
  readonly localScope?: string | undefined;
  readonly namespaceId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly reviewAttemptId: string | undefined;
  readonly baseUrl: string;
  readonly readOnly: boolean;
  readonly answersReleased?: boolean | undefined;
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

export const CORRECTION_PAD_STORAGE_PREFIX = 'ownclass:correction-pad:v1:';

export interface CorrectionPadScopeInput {
  readonly localScope?: string | null | undefined;
  readonly namespaceId?: string | null | undefined;
  readonly accountId?: string | null | undefined;
}

export interface StoredCorrectionPadRecord {
  readonly document: NoteDoc;
  readonly revision: number;
  readonly dirty: boolean;
  readonly isLegacyRaw: boolean;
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
const storedCorrectionPadEnvelopeSchema = z.object({
  envelopeVersion: z.literal(1),
  revision: z.number().int().nonnegative(),
  dirty: z.boolean(),
  document: noteDocSchema,
});

function normalizeScopePart(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 || trimmed === 'undefined' || trimmed === 'null' ? null : trimmed;
}

function parseLocalScopeIdentity(localScope: string | null | undefined): { readonly namespaceId: string; readonly accountId: string } | null {
  if (typeof localScope !== 'string' || !localScope.startsWith('[')) return null;
  try {
    const parsed: unknown = JSON.parse(localScope);
    if (!Array.isArray(parsed)) return null;
    const ns = normalizeScopePart(typeof parsed[0] === 'string' ? parsed[0] : null);
    const acct = normalizeScopePart(typeof parsed[1] === 'string' ? parsed[1] : null);
    return ns && acct ? { namespaceId: ns, accountId: acct } : null;
  } catch {
    return null;
  }
}

export function resolveCorrectionPadScopeTuple(scope?: CorrectionPadScopeInput | string | null): readonly [string, string] {
  const scopeObj: CorrectionPadScopeInput | undefined =
    typeof scope === 'string' ? (scope.startsWith('[') ? { localScope: scope } : { accountId: scope }) : (scope ?? undefined);
  const parsedLocal = parseLocalScopeIdentity(scopeObj?.localScope);
  const namespaceId = normalizeScopePart(scopeObj?.namespaceId) ?? parsedLocal?.namespaceId ?? 'default';
  const inkBoundAcct = normalizeScopePart(getInkProfileAccount()?.id);
  const inkProfId = normalizeScopePart(getInkProfileSelection().profileId);
  const inkEpoch = getInkAccountSwitchEpoch();
  const accountId =
    normalizeScopePart(scopeObj?.accountId) ??
    parsedLocal?.accountId ??
    normalizeScopePart(currentLearnerSession()?.studentId) ??
    normalizeScopePart(getExtendedPracticePreference().accountId) ??
    inkBoundAcct ??
    (inkProfId ? `ink-profile:${inkProfId}` : null) ??
    (inkEpoch > 0 ? `ink-session:${inkEpoch}` : null) ??
    'anonymous';
  return [namespaceId, accountId] as const;
}

export function correctionPadStorageKey(runId: string, nodeId: string, scope?: CorrectionPadScopeInput | string | null): string {
  const [namespaceId, accountId] = resolveCorrectionPadScopeTuple(scope);
  return `${CORRECTION_PAD_STORAGE_PREFIX}${JSON.stringify([namespaceId, accountId, runId, nodeId])}`;
}

function serializeCorrectionPadEnvelope(document: NoteDoc, revision: number, dirty: boolean): string {
  return JSON.stringify({ envelopeVersion: 1, revision: Math.max(0, Math.trunc(revision)), dirty, document });
}

export function parseStoredCorrectionPadRecord(raw: string): StoredCorrectionPadRecord | null {
  try {
    const json: unknown = JSON.parse(raw);
    const envelope = storedCorrectionPadEnvelopeSchema.safeParse(json);
    if (envelope.success) {
      return { document: envelope.data.document, revision: envelope.data.revision, dirty: envelope.data.dirty, isLegacyRaw: false };
    }
    const legacyDoc = noteDocSchema.safeParse(json);
    return legacyDoc.success ? { document: legacyDoc.data, revision: 0, dirty: false, isLegacyRaw: true } : null;
  } catch {
    return null;
  }
}

export function readStoredCorrectionPadRecord(
  runId: string, nodeId: string, scope?: CorrectionPadScopeInput | string | null,
): StoredCorrectionPadRecord | null {
  const directRaw = inkDraftVault.readSync(correctionPadStorageKey(runId, nodeId, scope));
  if (directRaw !== undefined) return parseStoredCorrectionPadRecord(directRaw);
  const [, accountId] = resolveCorrectionPadScopeTuple(scope);
  for (const entry of inkDraftVault.listEntriesByPrefix(CORRECTION_PAD_STORAGE_PREFIX)) {
    try {
      const tuple: unknown = JSON.parse(entry.suffix);
      if (Array.isArray(tuple) && tuple.length === 4 && tuple[1] === accountId && tuple[2] === runId && tuple[3] === nodeId) {
        const parsed = parseStoredCorrectionPadRecord(entry.rawValue);
        if (parsed) return parsed;
      }
    } catch { /* ignore malformed key */ }
  }
  return null;
}

function strokeSignature(stroke: NoteDoc['ink']['strokes'][number]): string {
  if (stroke.id) return `id:${stroke.id}`;
  const first = stroke.points[0];
  const last = stroke.points[stroke.points.length - 1];
  return `geom:${stroke.tool}|${stroke.color}|${stroke.weight}|${stroke.points.length}|${first?.x ?? 0},${first?.y ?? 0}|${last?.x ?? 0},${last?.y ?? 0}`;
}

function hasUnconfirmedLegacyMutations(localDoc: NoteDoc, cloudDoc: NoteDoc): boolean {
  const cloudStrokeSigs = new Set(cloudDoc.ink.strokes.map(strokeSignature));
  const cloudDeletedIds = new Set((cloudDoc.ink.deleted ?? []).map((d) => d.id));
  for (const s of localDoc.ink.strokes) {
    if (Reflect.get(s, 'deleted') === true || (s.id && cloudDeletedIds.has(s.id))) continue;
    if (!cloudStrokeSigs.has(strokeSignature(s))) return true;
  }
  return (localDoc.ink.deleted ?? []).some((del) => cloudDoc.ink.strokes.some((s) => s.id === del.id));
}

function isAnonymousLineageContinuation(anonRecord: StoredCorrectionPadRecord, cloudDoc: NoteDoc): boolean {
  if (cloudDoc.ink.strokes.length === 0) return false;
  const anonSigs = new Set(anonRecord.document.ink.strokes.map(strokeSignature));
  for (const cs of cloudDoc.ink.strokes) {
    if (!anonSigs.has(strokeSignature(cs))) return false;
  }
  return anonRecord.dirty || (anonRecord.isLegacyRaw && hasUnconfirmedLegacyMutations(anonRecord.document, cloudDoc));
}

function compactDeletedStrokes(deleted: readonly InkDeletedStroke[]): InkDeletedStroke[] {
  let totalPoints = 0;
  for (const s of deleted) totalPoints += s.points?.length ?? 0;
  if (totalPoints <= NOTE_MAX_DELETED_POINTS) return [...deleted];
  const sorted = [...deleted].sort((a, b) => a.deletedAt - b.deletedAt);
  let idx = 0;
  while (idx < sorted.length && totalPoints > NOTE_MAX_DELETED_POINTS) {
    totalPoints -= sorted[idx]?.points?.length ?? 0;
    idx += 1;
  }
  return sorted.slice(idx);
}

export function mergeCorrectionPadNoteDocs(localDoc: NoteDoc, remoteDoc: NoteDoc): NoteDoc {
  const tombstoneIds = new Set<string>();
  const deletedById = new Map<string, InkDeletedStroke>();

  for (const del of remoteDoc.ink.deleted ?? []) {
    tombstoneIds.add(del.id);
    deletedById.set(del.id, del);
  }
  for (const del of localDoc.ink.deleted ?? []) {
    tombstoneIds.add(del.id);
    const existing = deletedById.get(del.id);
    if (!existing || del.deletedAt >= existing.deletedAt) deletedById.set(del.id, del);
  }
  for (const candidate of [...remoteDoc.ink.strokes, ...localDoc.ink.strokes]) {
    if (Reflect.get(candidate, 'deleted') === true && candidate.id) {
      tombstoneIds.add(candidate.id);
      if (!deletedById.has(candidate.id)) {
        deletedById.set(candidate.id, { ...candidate, id: candidate.id, deletedAt: Date.now(), deletedBy: 'eraser' });
      }
    }
  }

  const seenSignatures = new Set<string>();
  const mergedStrokes: NoteDoc['ink']['strokes'] = [];
  for (const stroke of [...remoteDoc.ink.strokes, ...localDoc.ink.strokes]) {
    if (Reflect.get(stroke, 'deleted') === true || (stroke.id && tombstoneIds.has(stroke.id))) continue;
    const sig = strokeSignature(stroke);
    if (seenSignatures.has(sig)) continue;
    seenSignatures.add(sig);
    mergedStrokes.push(stroke);
  }

  const compactedDeleted = compactDeletedStrokes([...deletedById.values()]);
  const candidateDoc: NoteDoc = {
    version: 1,
    ink: { width: INK_LOGICAL_WIDTH, strokes: mergedStrokes, ...(compactedDeleted.length > 0 ? { deleted: compactedDeleted } : {}) },
    paperHeightLogical: Math.min(NOTE_PAPER_HEIGHT_MAX, Math.max(remoteDoc.paperHeightLogical, localDoc.paperHeightLogical)),
    background: localDoc.background,
  };
  const parsed = noteDocSchema.safeParse(candidateDoc);
  return parsed.success ? parsed.data : localDoc;
}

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

export interface KernelCorrectionWorkspaceProps {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly localScope?: string | undefined;
  readonly namespaceId?: string | undefined;
  readonly accountId?: string | undefined;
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
  readonly canSaveCorrectionNote?: boolean | undefined;
  readonly spoilerVisible: boolean;
  readonly onSpoilerVisibleChange: (visible: boolean) => void;
  readonly baseUrl?: string | undefined;
  readonly onCorrectionSaved?: KernelReviewWorkspaceContextValue['onCorrectionSaved'] | undefined;
}

export function KernelCorrectionWorkspace({
  runId, nodeId, localScope, namespaceId, accountId, attemptId, questionId, questionNo,
  stemMd, meta, releasedAnswers, fallbackAnswerText, studentOriginalDisplay, solutionMarkdowns,
  initialFact, canSaveCorrectionNote, spoilerVisible, onSpoilerVisibleChange, baseUrl = '', onCorrectionSaved,
}: KernelCorrectionWorkspaceProps) {
  const queryClient = useContext(QueryClientContext);
  const reviewCtx = useKernelReviewWorkspaceContext();
  const runtime = useOptionalPortalRuntime();
  const extendedPref = useExtendedPracticePreference();
  const inkProfileSel = useInkProfileSelection();

  const redoSpec = useMemo(
    () => resolveCorrectionRedoSpec(meta.questionType, meta.options.length, releasedAnswers),
    [meta.options.length, meta.questionType, releasedAnswers],
  );

  const [choicePicked, setChoicePicked] = useState<number | null>(null);
  const [multiPicked, setMultiPicked] = useState<Set<number>>(() => new Set());
  const [judgePicked, setJudgePicked] = useState<boolean | null>(null);
  const [fillInputs, setFillInputs] = useState<string[]>(() => Array.from({ length: redoSpec.blankCount }, () => ''));
  const [redoResult, setRedoResult] = useState<'correct' | 'incorrect' | null>(null);

  const engineRef = useRef<InkEngine | null>(null);
  const [padDoc, setPadDoc] = useState<NoteDoc>(BLANK_CORRECTION_DOC);
  const latestPadDocRef = useRef<NoteDoc>(BLANK_CORRECTION_DOC);
  const padRevisionRef = useRef<number>(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const userEditedSinceMountRef = useRef(false);
  const [padStatus, setPadStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'local_only'>('loading');

  const [noteText, setNoteText] = useState<string>(() => initialFact?.correction?.text ?? '');
  const [noteRevision, setNoteRevision] = useState<number>(() => initialFact?.correction?.revision ?? 0);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteStatus, setNoteStatus] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyData, setHistoryData] = useState<StudentNotebookData | null>(null);
  const [historyKey, setHistoryKey] = useState<string | undefined>(() => questionId);
  const [historyLoading, setHistoryLoading] = useState(false);

  if (historyKey !== questionId) {
    setHistoryKey(questionId);
    if (historyData !== null) setHistoryData(null);
  }

  const activeHistoryData = historyKey === questionId ? historyData : null;
  const allowCloudCorrectionSave = Boolean(attemptId) && (canSaveCorrectionNote ?? initialFact?.canCorrect ?? true);
  const correctionScratchUrl = `${baseUrl}/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}?phase=correction`;
  const effectiveLocalScope = localScope ?? reviewCtx?.localScope;
  const effectiveNamespaceId = namespaceId ?? reviewCtx?.namespaceId;
  const inkBoundAccountId = getInkProfileAccount()?.id;
  const effectiveAccountId =
    accountId ?? reviewCtx?.accountId ?? runtime?.subject?.id ?? extendedPref.accountId ?? inkBoundAccountId ?? undefined;
  const inkEpoch = getInkAccountSwitchEpoch();
  const padScope = useMemo<CorrectionPadScopeInput>(
    () => ({ localScope: effectiveLocalScope, namespaceId: effectiveNamespaceId, accountId: effectiveAccountId }),
    [effectiveAccountId, effectiveLocalScope, effectiveNamespaceId],
  );
  const storageKey = useMemo(
    () => correctionPadStorageKey(runId, nodeId, padScope),
    [inkBoundAccountId, inkEpoch, inkProfileSel.profileId, nodeId, padScope, runId],
  );

  useEffect(() => {
    if (!initialFact?.correction) return;
    setNoteText(initialFact.correction.text);
    setNoteRevision(initialFact.correction.revision);
  }, [initialFact?.correction?.revision, initialFact?.correction?.text]);

  async function flushCorrectionPadCloud(docToSave: NoteDoc) {
    setPadStatus('saving');
    try {
      const sendPut = (expectedRevision: number, documentPayload: NoteDoc) =>
        fetch(correctionScratchUrl, {
          method: 'PUT', credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-portal': 'student' },
          body: JSON.stringify({ expectedRevision, mutationId: randomUuid(), document: documentPayload }),
        });

      const res = await sendPut(padRevisionRef.current, docToSave);
      if (res.status === 409) {
        const conflictBody: unknown = await res.json().catch(() => null);
        if (typeof conflictBody === 'object' && conflictBody !== null && Reflect.get(conflictBody, 'error') === 'DRAFT_LOCKED') {
          setPadStatus('local_only');
          return;
        }
        const latestRes = await fetch(correctionScratchUrl, { credentials: 'include', headers: { 'x-portal': 'student' } });
        if (!latestRes.ok) { setPadStatus('local_only'); return; }
        const latestParsed = scratchCloudReadSchema.safeParse(await latestRes.json());
        if (!latestParsed.success) { setPadStatus('local_only'); return; }
        const remoteRevision = latestParsed.data.value.revision;
        const remoteDoc = latestParsed.data.value.document ?? BLANK_CORRECTION_DOC;
        const mergedDoc = mergeCorrectionPadNoteDocs(latestPadDocRef.current ?? docToSave, remoteDoc);
        padRevisionRef.current = remoteRevision;
        latestPadDocRef.current = mergedDoc;
        setPadDoc(mergedDoc);
        engineRef.current?.load(noteDocToAtrament(mergedDoc));
        void inkDraftVault.write(storageKey, serializeCorrectionPadEnvelope(mergedDoc, remoteRevision, true));

        const retryRes = await sendPut(remoteRevision, mergedDoc);
        if (!retryRes.ok) { setPadStatus('local_only'); return; }
        const retryParsed = scratchCloudWriteSchema.safeParse(await retryRes.json());
        if (retryParsed.success) padRevisionRef.current = retryParsed.data.value.newRevision;
        void inkDraftVault.write(
          storageKey,
          serializeCorrectionPadEnvelope(latestPadDocRef.current, padRevisionRef.current, latestPadDocRef.current !== mergedDoc),
        );
        setPadStatus('saved');
        return;
      }
      if (!res.ok) { setPadStatus('local_only'); return; }
      const parsed = scratchCloudWriteSchema.safeParse(await res.json());
      if (parsed.success) padRevisionRef.current = parsed.data.value.newRevision;
      void inkDraftVault.write(
        storageKey,
        serializeCorrectionPadEnvelope(latestPadDocRef.current, padRevisionRef.current, latestPadDocRef.current !== docToSave),
      );
      setPadStatus('saved');
    } catch {
      setPadStatus('local_only');
    }
  }

  useEffect(() => {
    const ac = new AbortController();
    userEditedSinceMountRef.current = false;

    void (async () => {
      await inkDraftVault.ensureHydrated().catch(() => {});
      if (ac.signal.aborted) return;
      const localRecord = readStoredCorrectionPadRecord(runId, nodeId, padScope);

      try {
        const res = await fetch(correctionScratchUrl, {
          credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal,
        });
        if (ac.signal.aborted || userEditedSinceMountRef.current) return;
        if (!res.ok) throw new Error('unavailable');
        const parsed = scratchCloudReadSchema.parse(await res.json());
        const cloudRevision = parsed.value.revision;
        const cloudDoc = parsed.value.document;
        padRevisionRef.current = cloudRevision;

        let effectiveLocal = localRecord;
        if (effectiveLocal === null && cloudDoc !== null && cloudDoc.ink.strokes.length > 0) {
          const anonCandidate = readStoredCorrectionPadRecord(runId, nodeId, {
            namespaceId: effectiveNamespaceId,
            accountId: 'anonymous',
          });
          if (anonCandidate && isAnonymousLineageContinuation(anonCandidate, cloudDoc)) {
            effectiveLocal = anonCandidate;
          }
        }

        let resolved: NoteDoc;
        let needsSync = false;
        if (cloudDoc !== null) {
          const hasUnsyncedLocal =
            effectiveLocal !== null &&
            (effectiveLocal.dirty || (effectiveLocal.isLegacyRaw && hasUnconfirmedLegacyMutations(effectiveLocal.document, cloudDoc)));
          if (hasUnsyncedLocal && effectiveLocal) {
            resolved = mergeCorrectionPadNoteDocs(effectiveLocal.document, cloudDoc);
            needsSync = true;
          } else {
            resolved = cloudDoc;
          }
        } else {
          const canKeepLocal =
            effectiveLocal !== null &&
            (effectiveLocal.dirty ||
              (cloudRevision === 0 && effectiveLocal.isLegacyRaw &&
                (effectiveLocal.document.ink.strokes.length > 0 || (effectiveLocal.document.ink.deleted?.length ?? 0) > 0)));
          if (canKeepLocal && effectiveLocal) {
            resolved = effectiveLocal.document;
            needsSync = true;
          } else {
            resolved = BLANK_CORRECTION_DOC;
          }
        }

        latestPadDocRef.current = resolved;
        setPadDoc(resolved);
        engineRef.current?.load(noteDocToAtrament(resolved));
        if (needsSync || effectiveLocal !== null || resolved.ink.strokes.length > 0 || cloudRevision > 0) {
          void inkDraftVault.write(storageKey, serializeCorrectionPadEnvelope(resolved, cloudRevision, needsSync));
        }
        setPadStatus('ready');
        if (needsSync) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = setTimeout(() => { if (!ac.signal.aborted) void flushCorrectionPadCloud(resolved); }, 220);
        }
      } catch {
        if (ac.signal.aborted || userEditedSinceMountRef.current) return;
        const resolved = localRecord?.document ?? BLANK_CORRECTION_DOC;
        padRevisionRef.current = localRecord?.revision ?? 0;
        latestPadDocRef.current = resolved;
        setPadDoc(resolved);
        engineRef.current?.load(noteDocToAtrament(resolved));
        setPadStatus('local_only');
      }
    })();

    return () => {
      inkDraftVault.flushSyncOnTeardown(storageKey);
      ac.abort();
      clearTimeout(saveTimerRef.current);
    };
  }, [correctionScratchUrl, effectiveNamespaceId, nodeId, padScope, runId, storageKey]);

  function schedulePadSave(updater: (cur: NoteDoc) => NoteDoc) {
    setPadDoc((cur) => {
      const parsed = noteDocSchema.safeParse(updater(cur));
      if (!parsed.success) return cur;
      userEditedSinceMountRef.current = true;
      latestPadDocRef.current = parsed.data;
      void inkDraftVault.write(storageKey, serializeCorrectionPadEnvelope(parsed.data, padRevisionRef.current, true));
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => { void flushCorrectionPadCloud(parsed.data); }, 220);
      return parsed.data;
    });
  }

  async function saveCorrectionNote() {
    if (!attemptId || !allowCloudCorrectionSave) return;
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
        const msg =
          typeof errBody === 'object' && errBody !== null && 'message' in errBody && typeof errBody.message === 'string'
            ? errBody.message
            : '保存订正笔记失败，请重试。';
        throw new Error(msg);
      }
      const nextRev = noteRevision + 1;
      setNoteRevision(nextRev);
      setNoteStatus('错因订正笔记已保存');
      onCorrectionSaved?.(
        nodeId,
        trimmed.length > 0 ? { text: trimmed, revision: nextRev, updatedAt: new Date().toISOString() } : null,
      );
      if (queryClient) void queryClient.invalidateQueries({ queryKey: ['student', 'attempt-review-facts', attemptId] });
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : '保存订正笔记失败。');
    } finally {
      setNoteBusy(false);
    }
  }

  useEffect(() => {
    if (!historyOpen || !questionId || activeHistoryData !== null) return;
    const ac = new AbortController();
    setHistoryLoading(true);
    void (async () => {
      try {
        const res = await fetch(`${baseUrl}/api/student/notebook/questions/${encodeURIComponent(questionId)}`, {
          credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal,
        });
        if (ac.signal.aborted || !res.ok) return;
        const parsed = z.object({ ok: z.literal(true), data: studentNotebookDataSchema }).safeParse(await res.json());
        if (!ac.signal.aborted && parsed.success) setHistoryData(parsed.data.data);
      } catch { /* ignore */ }
      finally { if (!ac.signal.aborted) setHistoryLoading(false); }
    })();
    return () => ac.abort();
  }, [activeHistoryData, baseUrl, historyOpen, questionId]);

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

      {redoSpec.widget !== 'none' ? (
        <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] p-3">
          <div className="font-semibold text-foreground">干净重做自测（不覆盖原卷提交记录）</div>

          {redoSpec.widget === 'single_option' ? (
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

          {redoSpec.widget === 'multi_option' ? (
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

          {redoSpec.widget === 'boolean_judge' ? (
            <div role="group" aria-label="订正重选判断项" className="flex gap-2">
              {([[true, '正确'], [false, '错误']] as const).map(([val, label]) => (
                <button key={String(val)} type="button" aria-pressed={judgePicked === val} onClick={() => { setJudgePicked(val); setRedoResult(null); }}
                  className={`min-h-11 flex-1 rounded-lg border px-3 text-sm font-medium ${judgePicked === val ? 'border-primary bg-[var(--surface-selected)] text-primary' : 'border-[var(--border-control)] bg-card text-foreground'}`}>
                  {label}
                </button>
              ))}
            </div>
          ) : null}

          {redoSpec.widget === 'blank_inputs' ? (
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
              onClick={() => {
                const res = evaluateCorrectionRedo(redoSpec.widget, releasedAnswers, fallbackAnswerText, {
                  choicePicked, multiPicked, judgePicked, fillInputs,
                });
                if (res !== null) setRedoResult(res ? 'correct' : 'incorrect');
              }}>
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
          <span
            role="status"
            data-correction-pad-status={padStatus === 'saved' ? 'synced' : padStatus}
            data-correction-pad-revision={padRevisionRef.current}
            className="text-[11px] text-muted-foreground"
          >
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

      {allowCloudCorrectionSave ? (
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
            : !activeHistoryData || activeHistoryData.rounds.length === 0 ? <p className="text-muted-foreground">暂无其他已交卷轮次的同题记录。</p>
            : (
              <ol className="space-y-1.5">
                {activeHistoryData.rounds.map((round) => (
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
