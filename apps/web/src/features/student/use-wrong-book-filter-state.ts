import type { WrongQuestionCard } from "@tutor/contract";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import {
  loadWrongMasteryStandard,
  saveWrongMasteryStandard,
  splitByMastery,
  type WrongMasteryMode,
  type WrongMasteryStandard,
} from "./wrong-mastery";
import {
  filterWrongQuestions,
  filterWrongQuestionsByCourse,
  groupWrongQuestions,
  parseWrongQuestionsUrl,
  type WrongQuestionGroup,
  type WrongQuestionsUrlState,
  wrongKnowledgeOptions,
  wrongQuestionKey,
  wrongQuestionsUrlQuery,
} from "./wrong-questions-model";

export interface WrongBookFilterState {
  readonly state: WrongQuestionsUrlState;
  readonly standard: WrongMasteryMode;
  readonly expandedId: string | null;
  readonly setExpandedId: (id: string | null) => void;
  readonly selecting: boolean;
  readonly selectedIds: ReadonlySet<string>;
  readonly selectedCount: number;
  readonly visibleSelectedCount: number;
  readonly allVisibleSelected: boolean;
  readonly compositeFilterActive: boolean;
  readonly knowledgeOptions: Array<{ name: string; count: number }>;
  readonly pending: WrongQuestionCard[];
  readonly conquered: WrongQuestionCard[];
  readonly tabQuestions: WrongQuestionCard[];
  readonly groups: WrongQuestionGroup[];
  readonly applyPatch: (
    patch: Partial<WrongQuestionsUrlState>,
    options?: { replace?: boolean },
  ) => void;
  readonly clearAllFilters: () => void;
  readonly changeStandard: (next: WrongMasteryStandard) => void;
  readonly toggleSelectedIds: (ids: readonly string[]) => void;
  readonly enterSelecting: () => void;
  readonly exitSelecting: () => void;
}

/**
 * 错题本 URL 筛选同步、本地掌握度分流与跨分区选题状态机 Hook。
 */
export function useWrongBookFilterState(
  questions: WrongQuestionCard[],
): WrongBookFilterState {
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(
    () => parseWrongQuestionsUrl(searchParams),
    [searchParams],
  );
  const [localStandard, setStandard] = useState(loadWrongMasteryStandard);
  const standard = usePortalClients().wrongQuestionResolution ?? localStandard;
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const courseFiltered = useMemo(
    () => filterWrongQuestionsByCourse(questions, state.courseId),
    [questions, state.courseId],
  );
  const filtered = useMemo(
    () => filterWrongQuestions(courseFiltered, { ...state, courseId: null }),
    [courseFiltered, state],
  );
  const knowledgeOptions = useMemo(
    () => wrongKnowledgeOptions(courseFiltered),
    [courseFiltered],
  );
  const { pending, conquered } = useMemo(
    () => splitByMastery(filtered, standard),
    [filtered, standard],
  );
  const tabQuestions = state.tab === "pending" ? pending : conquered;
  const groups = useMemo(
    () => groupWrongQuestions(tabQuestions, state.group),
    [tabQuestions, state.group],
  );

  const toggleSelectedIds = useCallback((ids: readonly string[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (allSelected) {
          next.delete(id);
        } else {
          next.add(id);
        }
      }
      return next;
    });
  }, []);

  const selectedCount = questions.reduce(
    (count, question) => count + (selectedIds.has(wrongQuestionKey(question)) ? 1 : 0),
    0,
  );
  const visibleSelectedCount = tabQuestions.filter((question) =>
    selectedIds.has(wrongQuestionKey(question)),
  ).length;
  const allVisibleSelected =
    tabQuestions.length > 0 && visibleSelectedCount === tabQuestions.length;

  const enterSelecting = useCallback(() => {
    setExpandedId(null);
    setSelecting(true);
  }, []);

  const exitSelecting = useCallback(() => {
    setSelecting(false);
    setSelectedIds(new Set());
  }, []);

  useEffect(() => {
    if (!selecting) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") exitSelecting();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selecting, exitSelecting]);

  const applyPatch = useCallback(
    (
      patch: Partial<WrongQuestionsUrlState>,
      options?: { replace?: boolean },
    ) => {
      void setSearchParams(wrongQuestionsUrlQuery({ ...state, ...patch }), {
        replace: options?.replace === true,
      });
    },
    [setSearchParams, state],
  );

  const clearAllFilters = useCallback(() => {
    applyPatch({
      courseId: null,
      knowledge: [],
      days: null,
      wrongMin: null,
    });
  }, [applyPatch]);

  const changeStandard = useCallback((next: WrongMasteryStandard) => {
    setStandard(next);
    saveWrongMasteryStandard(next);
  }, []);

  const compositeFilterActive =
    state.knowledge.length > 0 ||
    state.days !== null ||
    state.wrongMin !== null;

  return {
    state,
    standard,
    expandedId,
    setExpandedId,
    selecting,
    selectedIds,
    selectedCount,
    visibleSelectedCount,
    allVisibleSelected,
    compositeFilterActive,
    knowledgeOptions,
    pending,
    conquered,
    tabQuestions,
    groups,
    applyPatch,
    clearAllFilters,
    changeStandard,
    toggleSelectedIds,
    enterSelecting,
    exitSelecting,
  };
}
