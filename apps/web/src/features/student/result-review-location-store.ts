/**
 * 已交卷结果页复盘筛选与定位状态持久化存储（`B-M6`）：
 * - 按 `origin + namespaceId + accountId + runId/attemptId` 作用域隔离 `sessionStorage`（受限环境降级有界内存缓存）；
 * - 与 URL 查询参数 `?reviewScope=...&reviewQuestion=...` 双向同步（固定 `replace: true`，不污染浏览器历史栈）；
 * - 未公布防泄露过滤：`!breakdownReleased` 时严禁选择或恢复 `wrong` / `pending` / `corrected`；
 * - 从「题目笔记本」`returnTo` 返回结果页后平滑定位目标题卡（筛选不含目标题时自动放宽至 `all`，用户手动滚动立即取消）。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { UNSAFE_LocationContext, UNSAFE_NavigationContext } from "react-router";
import { bindUserScrollInterruptListeners } from "@/lib/interruptible-scroll-restore";
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  normalizeStorageScopePart,
} from "@/lib/scoped-web-storage";

export type ResultReviewScope = "all" | "wrong" | "unanswered" | "pending" | "unsure" | "corrected";
export const RESULT_REVIEW_LOCATION_PREFIX = "ownclass:result-review-loc:v1:";

const VALID_REVIEW_SCOPES: ReadonlySet<string> = new Set<ResultReviewScope>([
  "all", "wrong", "unanswered", "pending", "unsure", "corrected",
]);
const PRE_RELEASE_FORBIDDEN_SCOPES: ReadonlySet<ResultReviewScope> = new Set(["wrong", "pending", "corrected"]);

export interface ResultReviewLocationSnapshot {
  readonly reviewScope: ResultReviewScope;
  readonly reviewQuestion: string | null;
  readonly updatedAt: number;
}

export interface ResultReviewStorageScope {
  readonly runId?: string | null | undefined;
  readonly attemptId?: string | null | undefined;
  readonly accountId?: string | null | undefined;
  readonly namespaceId?: string | null | undefined;
  readonly sessionAborted?: boolean | undefined;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function isResultReviewScope(raw: string | null | undefined): raw is ResultReviewScope {
  return typeof raw === "string" && VALID_REVIEW_SCOPES.has(raw);
}

export function sanitizeResultReviewScope(raw: string | null | undefined, breakdownReleased: boolean): ResultReviewScope {
  if (!isResultReviewScope(raw)) return "all";
  if (!breakdownReleased && PRE_RELEASE_FORBIDDEN_SCOPES.has(raw)) return "all";
  return raw;
}

export function buildResultReviewStorageKey(scope: ResultReviewStorageScope): string | null {
  if (scope.sessionAborted) return null;
  const runPart = normalizeStorageScopePart(scope.runId) ?? normalizeStorageScopePart(scope.attemptId);
  if (!runPart) return null;
  const accountPart = normalizeStorageScopePart(scope.accountId) ?? "guest";
  const namespacePart = normalizeStorageScopePart(scope.namespaceId) ?? "default";
  return formatScopedStorageKey(RESULT_REVIEW_LOCATION_PREFIX, [namespacePart, accountPart, runPart]);
}

function parseSnapshot(raw: unknown): ResultReviewLocationSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  const rawScope = typeof raw["reviewScope"] === "string" ? raw["reviewScope"] : null;
  const reviewScope: ResultReviewScope = isResultReviewScope(rawScope) ? rawScope : "all";
  const reviewQuestion = normalizeStorageScopePart(typeof raw["reviewQuestion"] === "string" ? raw["reviewQuestion"] : null);
  const rawUpdatedAt = raw["updatedAt"];
  const updatedAt = typeof rawUpdatedAt === "number" && Number.isFinite(rawUpdatedAt) ? Math.round(rawUpdatedAt) : 0;
  return { reviewScope, reviewQuestion, updatedAt };
}

const resultReviewKV = createScopedWebStorageKV<ResultReviewLocationSnapshot>({
  area: "session",
  validate: parseSnapshot,
});

export function writeResultReviewLocation(
  storageKey: string | null,
  snapshot: { readonly reviewScope: ResultReviewScope; readonly reviewQuestion: string | null; readonly updatedAt?: number | undefined },
): void {
  if (!storageKey) return;
  resultReviewKV.set(storageKey, {
    reviewScope: snapshot.reviewScope,
    reviewQuestion: normalizeStorageScopePart(snapshot.reviewQuestion),
    updatedAt: typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt) ? Math.round(snapshot.updatedAt) : Date.now(),
  });
}

export function loadResultReviewLocation(storageKey: string | null): ResultReviewLocationSnapshot | null {
  return resultReviewKV.get(storageKey);
}

export function clearResultReviewLocationMemory(): void {
  resultReviewKV.clearMemory();
}

export function buildNotebookReturnToPath(
  currentPathAndSearch: string,
  params: { readonly reviewScope: ResultReviewScope; readonly reviewQuestion: string },
): string {
  const base = currentPathAndSearch.trim() || "/";
  const hashIdx = base.indexOf("#");
  const withoutHash = hashIdx >= 0 ? base.slice(0, hashIdx) : base;
  const hash = hashIdx >= 0 ? base.slice(hashIdx) : "";
  const queryIdx = withoutHash.indexOf("?");
  const pathname = (queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash) || "/";
  const searchParams = new URLSearchParams(queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "");
  searchParams.set("reviewScope", params.reviewScope);
  const trimmedQuestion = normalizeStorageScopePart(params.reviewQuestion);
  if (trimmedQuestion) searchParams.set("reviewQuestion", trimmedQuestion);
  const qs = searchParams.toString();
  return qs ? `${pathname}?${qs}${hash}` : `${pathname}${hash}`;
}

export interface ResultReviewLocationContextValue {
  readonly reviewScope: ResultReviewScope;
  readonly reviewQuestion: string | null;
  readonly breakdownReleased: boolean;
  readonly setReviewScope: (next: ResultReviewScope) => void;
  readonly setReviewQuestion: (questionId: string | null) => void;
}

export const ResultReviewLocationContext = createContext<ResultReviewLocationContextValue | null>(null);
export function useOptionalResultReviewLocation(): ResultReviewLocationContextValue | null {
  return useContext(ResultReviewLocationContext);
}

function findMatchingReviewQuestionCard(targetQuestion: string, resolvedNodeId: string | undefined) {
  if (typeof document === "undefined") return { card: null, hasLazyPlaceholder: false };
  const targets = new Set<string>([targetQuestion]);
  if (resolvedNodeId) targets.add(resolvedNodeId);

  for (const el of document.querySelectorAll<HTMLElement>("[data-question-id],[data-node-id],[data-review-question]")) {
    if (el.hasAttribute("data-lazy-placeholder")) continue;
    const qid = el.getAttribute("data-question-id");
    const nid = el.getAttribute("data-node-id");
    const rqid = el.getAttribute("data-review-question");
    if ((qid && targets.has(qid)) || (nid && targets.has(nid)) || (rqid && targets.has(rqid))) {
      return { card: el, hasLazyPlaceholder: false };
    }
  }
  for (const cand of targets) {
    const byId = document.getElementById(`node-${cand}`);
    if (byId) {
      return byId.hasAttribute("data-lazy-placeholder")
        ? { card: null, hasLazyPlaceholder: true }
        : { card: byId, hasLazyPlaceholder: false };
    }
  }
  return { card: null, hasLazyPlaceholder: false };
}

function expandCollapsedAncestors(el: HTMLElement): void {
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    if (cur instanceof HTMLDetailsElement && !cur.open) cur.open = true;
    cur = cur.parentElement;
  }
}

export interface UseResultReviewLocationOptions {
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly runId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly accountId?: string | null | undefined;
  readonly namespaceId?: string | null | undefined;
  readonly sessionAborted?: boolean | undefined;
  readonly breakdownReleased: boolean;
  readonly resolveTargetNodeId?: ((reviewQuestion: string) => string | undefined) | undefined;
  readonly onAutoFocusNode?: ((nodeId: string) => void) | undefined;
}

export function useResultReviewLocation(options: UseResultReviewLocationOptions): ResultReviewLocationContextValue {
  const locCtx = useContext(UNSAFE_LocationContext);
  const navCtx = useContext(UNSAFE_NavigationContext);
  const [fallbackSearch, setFallbackSearch] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.search : "",
  );
  const currentSearch = locCtx ? locCtx.location.search : fallbackSearch;

  const storageKey = useMemo(
    () =>
      options.enabled && options.ready
        ? buildResultReviewStorageKey({
            runId: options.runId, attemptId: options.attemptId,
            accountId: options.accountId, namespaceId: options.namespaceId,
            sessionAborted: options.sessionAborted,
          })
        : null,
    [options.accountId, options.attemptId, options.enabled, options.namespaceId, options.ready, options.runId, options.sessionAborted],
  );

  const [rawScope, setRawScope] = useState<ResultReviewScope>("all");
  const [reviewQuestion, setReviewQuestionState] = useState<string | null>(null);
  const [pendingLocateQuestion, setPendingLocateQuestion] = useState<string | null>(null);

  const hydratedStorageKeyRef = useRef<string | null>(null);
  const lastSyncedSearchRef = useRef<string | null>(null);
  const userCancelledLocateKeyRef = useRef<string | null>(null);
  const completedLocateKeyRef = useRef<string | null>(null);
  const preReadyManualCancelRef = useRef(false);

  const reviewScope = sanitizeResultReviewScope(rawScope, options.breakdownReleased);

  useEffect(() => {
    if (!options.enabled || options.ready || typeof window === "undefined") return;
    preReadyManualCancelRef.current = false;
    return bindUserScrollInterruptListeners(() => {
      preReadyManualCancelRef.current = true;
    });
  }, [currentSearch, options.enabled, options.ready]);

  const replaceUrlSearch = useCallback(
    (nextScope: ResultReviewScope, nextQuestion: string | null, forceWrite: boolean) => {
      const pathname = locCtx ? locCtx.location.pathname : (typeof window !== "undefined" ? window.location.pathname : "/");
      const hash = locCtx ? locCtx.location.hash : (typeof window !== "undefined" ? window.location.hash : "");
      const baseSearch = locCtx ? locCtx.location.search : (typeof window !== "undefined" ? window.location.search : fallbackSearch);

      const params = new URLSearchParams(baseSearch);
      const urlHasReviewParams = params.has("reviewScope") || params.has("reviewQuestion");
      if (!forceWrite && !urlHasReviewParams && nextScope === "all" && nextQuestion === null) return;

      params.set("reviewScope", nextScope);
      const cleanQuestion = normalizeStorageScopePart(nextQuestion);
      if (cleanQuestion) params.set("reviewQuestion", cleanQuestion);
      else params.delete("reviewQuestion");

      const qs = params.toString();
      const nextSearch = qs ? `?${qs}` : "";
      lastSyncedSearchRef.current = nextSearch;
      if (nextSearch === baseSearch) return;

      if (navCtx && locCtx) {
        navCtx.navigator.replace({ pathname, search: nextSearch, hash });
      } else if (typeof window !== "undefined") {
        window.history.replaceState(window.history.state, "", `${pathname}${nextSearch}${hash}`);
        setFallbackSearch(nextSearch);
      }
    },
    [fallbackSearch, locCtx, navCtx],
  );

  useEffect(() => {
    if (!options.enabled) {
      hydratedStorageKeyRef.current = null;
      lastSyncedSearchRef.current = null;
      preReadyManualCancelRef.current = false;
      setRawScope("all");
      setReviewQuestionState(null);
      setPendingLocateQuestion(null);
    }
  }, [options.enabled]);

  useEffect(() => {
    if (!options.enabled || !options.ready || !storageKey) return;
    const isNewStorageScope = hydratedStorageKeyRef.current !== storageKey;
    const isExternalUrlChange =
      !isNewStorageScope && lastSyncedSearchRef.current !== null && currentSearch !== lastSyncedSearchRef.current;
    if (!isNewStorageScope && !isExternalUrlChange) return;

    const params = new URLSearchParams(currentSearch);
    const hasUrlScope = params.has("reviewScope");
    const hasUrlQuestion = params.has("reviewQuestion");
    const urlScopeRaw = params.get("reviewScope");
    const urlQuestion = normalizeStorageScopePart(params.get("reviewQuestion"));
    const saved = isNewStorageScope ? loadResultReviewLocation(storageKey) : null;

    const candidateScopeRaw = hasUrlScope ? urlScopeRaw : (isNewStorageScope ? (saved?.reviewScope ?? "all") : rawScope);
    const sanitizedScope = sanitizeResultReviewScope(candidateScopeRaw, options.breakdownReleased);
    const candidateQuestion =
      hasUrlScope || hasUrlQuestion ? urlQuestion : (isNewStorageScope ? (saved?.reviewQuestion ?? null) : reviewQuestion);

    hydratedStorageKeyRef.current = storageKey;
    setRawScope(sanitizedScope);
    setReviewQuestionState(candidateQuestion);

    if (candidateQuestion && !preReadyManualCancelRef.current) {
      userCancelledLocateKeyRef.current = null;
      completedLocateKeyRef.current = null;
      setPendingLocateQuestion(candidateQuestion);
    } else {
      setPendingLocateQuestion(null);
    }
    if (isExternalUrlChange) preReadyManualCancelRef.current = false;

    const shouldPersist =
      hasUrlScope || hasUrlQuestion ||
      (saved !== null && (saved.reviewScope !== sanitizedScope || saved.reviewQuestion !== candidateQuestion)) ||
      sanitizedScope !== "all" || candidateQuestion !== null;
    if (shouldPersist) {
      writeResultReviewLocation(storageKey, { reviewScope: sanitizedScope, reviewQuestion: candidateQuestion });
    }

    const urlNeedsSanitize = (hasUrlScope && urlScopeRaw !== sanitizedScope) || (hasUrlQuestion && urlQuestion !== candidateQuestion);
    const restoredNonDefault = !hasUrlScope && !hasUrlQuestion && (sanitizedScope !== "all" || candidateQuestion !== null);
    if (urlNeedsSanitize || restoredNonDefault || hasUrlScope || hasUrlQuestion) {
      replaceUrlSearch(sanitizedScope, candidateQuestion, true);
    } else {
      lastSyncedSearchRef.current = currentSearch;
    }
  }, [currentSearch, options.breakdownReleased, options.enabled, options.ready, rawScope, replaceUrlSearch, reviewQuestion, storageKey]);

  useEffect(() => {
    if (!options.enabled || !options.ready || !storageKey || rawScope === reviewScope) return;
    setRawScope(reviewScope);
    writeResultReviewLocation(storageKey, { reviewScope, reviewQuestion });
    replaceUrlSearch(reviewScope, reviewQuestion, true);
  }, [options.enabled, options.ready, rawScope, replaceUrlSearch, reviewQuestion, reviewScope, storageKey]);

  const setReviewScope = useCallback(
    (next: ResultReviewScope) => {
      const sanitized = sanitizeResultReviewScope(next, options.breakdownReleased);
      setRawScope(sanitized);
      if (storageKey) writeResultReviewLocation(storageKey, { reviewScope: sanitized, reviewQuestion });
      replaceUrlSearch(sanitized, reviewQuestion, true);
    },
    [options.breakdownReleased, replaceUrlSearch, reviewQuestion, storageKey],
  );

  const setReviewQuestion = useCallback(
    (nextQuestionId: string | null) => {
      const cleaned = normalizeStorageScopePart(nextQuestionId);
      setReviewQuestionState(cleaned);
      if (storageKey) writeResultReviewLocation(storageKey, { reviewScope, reviewQuestion: cleaned });
      replaceUrlSearch(reviewScope, cleaned, true);
    },
    [replaceUrlSearch, reviewScope, storageKey],
  );

  const resolvedTargetNodeId = useMemo(
    () => (pendingLocateQuestion ? options.resolveTargetNodeId?.(pendingLocateQuestion) : undefined),
    [options.resolveTargetNodeId, pendingLocateQuestion],
  );
  const onAutoFocusNodeRef = useRef(options.onAutoFocusNode);
  onAutoFocusNodeRef.current = options.onAutoFocusNode;

  useEffect(() => {
    if (!options.enabled || !options.ready || !pendingLocateQuestion || !storageKey) return;
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const locateKey = `${storageKey}::${pendingLocateQuestion}`;
    if (completedLocateKeyRef.current === locateKey || userCancelledLocateKeyRef.current === locateKey) return;

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const detachListeners = bindUserScrollInterruptListeners(() => {
      cancelled = true;
      userCancelledLocateKeyRef.current = locateKey;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      detachListeners();
      setPendingLocateQuestion(null);
    });

    const tryLocate = () => {
      if (cancelled || userCancelledLocateKeyRef.current === locateKey) return;
      attempts += 1;
      const { card, hasLazyPlaceholder } = findMatchingReviewQuestionCard(pendingLocateQuestion, resolvedTargetNodeId);
      if (card) {
        completedLocateKeyRef.current = locateKey;
        detachListeners();
        expandCollapsedAncestors(card);
        card.scrollIntoView?.({ behavior: "smooth", block: "center" });
        setPendingLocateQuestion(null);
        return;
      }
      const workspaceMounted = document.querySelector('[data-slot="kernel-attempt-workspace"]') !== null;
      if (workspaceMounted && !hasLazyPlaceholder && resolvedTargetNodeId && reviewScope !== "all") {
        detachListeners();
        setReviewScope("all");
        return;
      }
      if (hasLazyPlaceholder && resolvedTargetNodeId) onAutoFocusNodeRef.current?.(resolvedTargetNodeId);
      if (attempts < 12) timerId = setTimeout(tryLocate, 40);
      else detachListeners();
    };

    timerId = setTimeout(tryLocate, 16);
    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
      detachListeners();
    };
  }, [options.enabled, options.ready, pendingLocateQuestion, resolvedTargetNodeId, reviewScope, setReviewScope, storageKey]);

  return useMemo<ResultReviewLocationContextValue>(
    () => ({ reviewScope, reviewQuestion, breakdownReleased: options.breakdownReleased, setReviewScope, setReviewQuestion }),
    [options.breakdownReleased, reviewQuestion, reviewScope, setReviewQuestion, setReviewScope],
  );
}
