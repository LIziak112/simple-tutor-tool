import { useCallback, useEffect, useRef, useState } from 'react';
import { useExtendedPracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import type { AiMaterialSelection } from './capture-ai-question-materials.js';

export const DEFAULT_AI_MATERIAL_SELECTION: AiMaterialSelection = {
  annotation: false,
  draft: false,
  formalInk: false,
};

export interface QuestionAiDraftEntry {
  readonly questionInput: string;
  readonly materialSelection: AiMaterialSelection;
}

const DEFAULT_DRAFT_ENTRY: QuestionAiDraftEntry = {
  questionInput: '',
  materialSelection: DEFAULT_AI_MATERIAL_SELECTION,
};

const DRAFT_STORAGE_PREFIX = 'ownclass:ai-question-draft:v1:';

export function buildQuestionAiDraftKey(
  accountId: string | null | undefined,
  runOrAttemptId: string,
  questionId: string,
): string {
  const normalizedAccount = accountId?.trim() || 'anonymous';
  return `${DRAFT_STORAGE_PREFIX}${JSON.stringify([normalizedAccount, runOrAttemptId, questionId])}`;
}

function isDefaultEntry(entry: QuestionAiDraftEntry): boolean {
  return (
    entry.questionInput === '' &&
    !entry.materialSelection.annotation &&
    !entry.materialSelection.draft &&
    !entry.materialSelection.formalInk
  );
}

function readSessionDraft(key: string): QuestionAiDraftEntry | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const questionInput = typeof rec['questionInput'] === 'string' ? rec['questionInput'] : '';
    const rawSel =
      typeof rec['materialSelection'] === 'object' && rec['materialSelection'] !== null
        ? (rec['materialSelection'] as Record<string, unknown>)
        : null;
    const materialSelection: AiMaterialSelection = {
      annotation: Boolean(rawSel?.['annotation']),
      draft: Boolean(rawSel?.['draft']),
      formalInk: Boolean(rawSel?.['formalInk']),
    };
    return { questionInput, materialSelection };
  } catch {
    return null;
  }
}

function writeSessionDraft(key: string, entry: QuestionAiDraftEntry): void {
  if (typeof window === 'undefined') return;
  try {
    if (isDefaultEntry(entry)) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(entry));
    }
  } catch {
    // Ignore restricted sessionStorage
  }
}

export interface UseQuestionAiDraftMapOptions {
  readonly accountId?: string | null | undefined;
  readonly attemptId: string;
  readonly questionId: string;
  readonly externalDraft?: { readonly text: string; readonly seq: number } | undefined;
}

export interface UseQuestionAiDraftMapResult {
  readonly draftKey: string;
  readonly questionInput: string;
  readonly materialSelection: AiMaterialSelection;
  readonly setQuestionInput: (next: string | ((prev: string) => string)) => void;
  readonly setMaterialSelection: (
    next: AiMaterialSelection | ((prev: AiMaterialSelection) => AiMaterialSelection),
  ) => void;
  readonly clearDraftForKey: (targetKey: string) => void;
}

/**
 * 按 `[accountId, attemptId, questionId]` 独立存取每道题的求助草稿文本与材料勾选框状态：
 * - 切换到无草稿的新题目时同步复位为空字符串与全未勾选，绝不串题污染；
 * - 切回有未发送草稿的题目时完整恢复当时的输入与勾选；
 * - 仅在该题自身的求助请求真正发送成功后调用 `clearDraftForKey(capturedDraftKey)` 清空该题草稿。
 */
export function useQuestionAiDraftMap({
  accountId,
  attemptId,
  questionId,
  externalDraft,
}: UseQuestionAiDraftMapOptions): UseQuestionAiDraftMapResult {
  const runtime = useOptionalPortalRuntime();
  const practicePref = useExtendedPracticePreference();
  const runtimeSubjectKey = runtime?.subject
    ? `${runtime.subject.type}:${runtime.subject.id}`
    : null;
  const resolvedAccountId =
    accountId?.trim() || runtimeSubjectKey || practicePref.accountId || 'anonymous';
  const draftKey = buildQuestionAiDraftKey(resolvedAccountId, attemptId, questionId);

  const mapRef = useRef<Map<string, QuestionAiDraftEntry>>(new Map());
  const activeKeyRef = useRef(draftKey);
  activeKeyRef.current = draftKey;
  const appliedExternalSeqRef = useRef<number | null>(null);
  const [, setRevision] = useState(0);

  const readEntry = useCallback((key: string): QuestionAiDraftEntry => {
    const inMemory = mapRef.current.get(key);
    if (inMemory) return inMemory;
    const fromSession = readSessionDraft(key);
    if (fromSession) {
      mapRef.current.set(key, fromSession);
      return fromSession;
    }
    return DEFAULT_DRAFT_ENTRY;
  }, []);

  const writeEntry = useCallback((key: string, next: QuestionAiDraftEntry) => {
    if (isDefaultEntry(next)) {
      mapRef.current.delete(key);
    } else {
      mapRef.current.set(key, next);
    }
    writeSessionDraft(key, next);
    setRevision((v) => v + 1);
  }, []);

  if (externalDraft !== undefined && appliedExternalSeqRef.current === null) {
    appliedExternalSeqRef.current = externalDraft.seq;
    const existing = readEntry(draftKey);
    if (existing.questionInput === '') {
      const seeded: QuestionAiDraftEntry = {
        questionInput: externalDraft.text,
        materialSelection: existing.materialSelection,
      };
      if (!isDefaultEntry(seeded)) {
        mapRef.current.set(draftKey, seeded);
        writeSessionDraft(draftKey, seeded);
      }
    }
  }

  useEffect(() => {
    if (externalDraft !== undefined && externalDraft.seq !== appliedExternalSeqRef.current) {
      appliedExternalSeqRef.current = externalDraft.seq;
      const key = activeKeyRef.current;
      const prev = readEntry(key);
      writeEntry(key, {
        questionInput: externalDraft.text,
        materialSelection: prev.materialSelection,
      });
    }
  }, [externalDraft, readEntry, writeEntry]);

  const currentEntry = readEntry(draftKey);

  const setQuestionInput = useCallback(
    (next: string | ((prev: string) => string)) => {
      const key = activeKeyRef.current;
      const prev = readEntry(key);
      const nextText = typeof next === 'function' ? next(prev.questionInput) : next;
      writeEntry(key, {
        questionInput: nextText,
        materialSelection: prev.materialSelection,
      });
    },
    [readEntry, writeEntry],
  );

  const setMaterialSelection = useCallback(
    (next: AiMaterialSelection | ((prev: AiMaterialSelection) => AiMaterialSelection)) => {
      const key = activeKeyRef.current;
      const prev = readEntry(key);
      const nextSel = typeof next === 'function' ? next(prev.materialSelection) : next;
      writeEntry(key, {
        questionInput: prev.questionInput,
        materialSelection: nextSel,
      });
    },
    [readEntry, writeEntry],
  );

  const clearDraftForKey = useCallback(
    (targetKey: string) => {
      writeEntry(targetKey, DEFAULT_DRAFT_ENTRY);
    },
    [writeEntry],
  );

  return {
    draftKey,
    questionInput: currentEntry.questionInput,
    materialSelection: currentEntry.materialSelection,
    setQuestionInput,
    setMaterialSelection,
    clearDraftForKey,
  };
}
