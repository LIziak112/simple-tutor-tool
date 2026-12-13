/**
 * 讲练一体（kind: lesson）混合章节与嵌题大纲导航框：
 * - 提取 ownclass.lecture 节点标题、Markdown 二三级标题与随堂嵌题条目；
 * - 桌面端左侧吸顶常驻/可收起大纲侧栏（>=44x44px 触控安全区）+ 窄屏顶部「展开目录」弹层；
 * - 按账号与学习单元在 localStorage 持久化章节/题目锚点 ID + 视口相对偏移，支持跨刷新恢复与用户交互即时中断；
 * - 受保护手写祖先容器：严禁引入任何位移缩放滤镜或布局隔离类。
 */
import type { RunId } from '@learning-kernel/core';
import { type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData } from '@ownclass/web-sdk';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { extractOutline, type OutlineItem } from '@/features/markdown/outline';
import {
  scrollToHeadingAt,
  useLectureSectionFocus,
} from '@/features/markdown/use-lecture-section-focus';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import {
  buildLessonReadingStorageKey,
  type LessonReadingPositionScope,
  type LessonReadingPositionSnapshot,
  loadLessonReadingPosition,
  normalizeReadingScopePart,
  writeLessonReadingPosition,
} from '@/features/student/lesson-reading-position-store';
import {
  ReadingOutlineDesktopSidebar,
  ReadingOutlineMobileDialog,
  ReadingOutlineTrigger,
} from '@/features/student/StudentReadingOutlineFrame';
import { blockHostViewportScheduler } from './block-host-scheduler.js';
import {
  groupNodeSegments,
  type IndexedNode,
  KERNEL_QUESTION_TYPE_LABELS,
  partitionNodeMaterialRefs,
} from './kernel-attempt-formatters.js';

type PublicItem = RunBootstrapData['publicItems'][number];

const ANCHOR_VIEWPORT_LINE_PX = 120;
const RESTORE_SETTLE_WINDOW_MS = 360;
const PROGRAMMATIC_NAV_GUARD_MS = 800;
const PROGRAMMATIC_NAV_ARRIVAL_TOLERANCE_PX = 24;
const SCROLL_CANCEL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

/** 与 extractLessonMixedOutline 文档顺序严格 1:1 对应的 DOM 目标选择器 */
export const LESSON_OUTLINE_TARGET_SELECTOR =
  '[data-block-kind="ownclass.lecture"] > h2, [data-lesson-md] .rich-markdown h2, [data-lesson-md] .rich-markdown h3, [data-question-id]';

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function rememberLessonScrollPosition(
  runId: string,
  scrollTop: number,
  scope?: LessonReadingPositionScope,
): void {
  if (!runId || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  const key = buildLessonReadingStorageKey(
    { accountId: scope?.accountId, unitId: scope?.unitId ?? runId },
    runId,
  );
  writeLessonReadingPosition(key, {
    anchorId: null,
    questionId: null,
    offsetPx: 0,
    scrollTop: Math.round(scrollTop),
    updatedAt: Date.now(),
  });
}

export function readLessonScrollPosition(
  runId: string,
  scope?: LessonReadingPositionScope,
): number {
  if (!runId) return 0;
  const key = buildLessonReadingStorageKey(
    { accountId: scope?.accountId, unitId: scope?.unitId ?? runId },
    runId,
  );
  return loadLessonReadingPosition(key)?.scrollTop ?? 0;
}

function captureCurrentLessonReadingSnapshot(
  items: readonly OutlineItem[],
): LessonReadingPositionSnapshot {
  const scrollTop = typeof window !== 'undefined' && Number.isFinite(window.scrollY)
    ? Math.max(0, Math.round(window.scrollY))
    : 0;
  if (typeof document === 'undefined') {
    return { anchorId: null, questionId: null, offsetPx: 0, scrollTop, updatedAt: Date.now() };
  }
  const targets = Array.from(document.querySelectorAll<HTMLElement>(LESSON_OUTLINE_TARGET_SELECTOR));
  if (targets.length === 0) {
    return { anchorId: null, questionId: null, offsetPx: 0, scrollTop, updatedAt: Date.now() };
  }
  let bestIdx = 0;
  for (let i = 0; i < targets.length; i += 1) {
    const rect = targets[i]!.getBoundingClientRect();
    if (rect.top <= ANCHOR_VIEWPORT_LINE_PX) {
      bestIdx = i;
    } else {
      break;
    }
  }
  const target = targets[bestIdx]!;
  const rect = target.getBoundingClientRect();
  const questionId = normalizeReadingScopePart(target.getAttribute('data-question-id'));
  const outlineId = items[bestIdx]?.id ?? null;
  const domId = normalizeReadingScopePart(target.id);
  const anchorId =
    outlineId ??
    (questionId ? `q:${questionId}` : domId ? `h:${domId}` : `idx:${bestIdx}`);
  return {
    anchorId,
    questionId,
    offsetPx: Math.round(rect.top),
    scrollTop,
    updatedAt: Date.now(),
  };
}

function buildOutlineTargetReadingSnapshot(
  index: number,
  items: readonly OutlineItem[],
): LessonReadingPositionSnapshot {
  const currentScroll =
    typeof window !== 'undefined' && Number.isFinite(window.scrollY)
      ? Math.max(0, window.scrollY)
      : 0;
  const outlineItem = items[index];
  const targets =
    typeof document !== 'undefined'
      ? Array.from(document.querySelectorAll<HTMLElement>(LESSON_OUTLINE_TARGET_SELECTOR))
      : [];
  const target = targets[index];
  const domQuestionId = normalizeReadingScopePart(target?.getAttribute('data-question-id'));
  const outlineQuestionId =
    outlineItem?.id.startsWith('q-') === true
      ? normalizeReadingScopePart(outlineItem.id.slice(2))
      : null;
  const questionId = domQuestionId ?? outlineQuestionId;
  const domId = normalizeReadingScopePart(target?.id);
  const anchorId =
    outlineItem?.id ??
    (questionId ? `q:${questionId}` : domId ? `h:${domId}` : `idx:${index}`);
  let scrollTop = Math.round(currentScroll);
  if (target) {
    const rect = target.getBoundingClientRect();
    if (rect.top !== 0 || rect.height !== 0) {
      scrollTop = Math.max(0, Math.round(currentScroll + rect.top));
    }
  }
  return {
    anchorId,
    questionId,
    offsetPx: 0,
    scrollTop,
    updatedAt: Date.now(),
  };
}

function resolveSnapshotTargetScrollTop(
  snapshot: LessonReadingPositionSnapshot,
  items: readonly OutlineItem[],
): number {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return snapshot.scrollTop;
  }
  const targets = Array.from(document.querySelectorAll<HTMLElement>(LESSON_OUTLINE_TARGET_SELECTOR));
  let matched: HTMLElement | undefined;

  if (snapshot.anchorId && targets.length > 0) {
    const outlineIdx = items.findIndex((it) => it.id === snapshot.anchorId);
    if (outlineIdx >= 0 && targets[outlineIdx]) {
      matched = targets[outlineIdx];
    }
  }
  if (!matched && (snapshot.questionId || snapshot.anchorId?.startsWith('q:'))) {
    const qid = snapshot.questionId ?? snapshot.anchorId?.slice(2);
    if (qid) {
      matched = targets.find((el) => el.getAttribute('data-question-id') === qid);
    }
  }
  if (!matched && snapshot.anchorId?.startsWith('q-')) {
    const nodeSuffix = snapshot.anchorId.slice(2);
    matched = targets.find((el) => el.getAttribute('data-question-id') === nodeSuffix);
  }
  if (!matched && snapshot.anchorId?.startsWith('h:')) {
    const headingId = snapshot.anchorId.slice(2);
    matched = targets.find((el) => el.id === headingId);
  }
  if (!matched && snapshot.anchorId?.startsWith('idx:')) {
    const parsedIdx = Number(snapshot.anchorId.slice(4));
    if (Number.isInteger(parsedIdx) && parsedIdx >= 0 && targets[parsedIdx]) {
      matched = targets[parsedIdx];
    }
  }

  if (matched) {
    const rect = matched.getBoundingClientRect();
    const hasLayoutMetrics = rect.top !== 0 || rect.height !== 0 || snapshot.offsetPx !== 0;
    if (hasLayoutMetrics) {
      const currentScroll = Number.isFinite(window.scrollY) ? window.scrollY : 0;
      return Math.max(0, Math.round(currentScroll + rect.top - snapshot.offsetPx));
    }
  }
  return Math.max(0, Math.round(snapshot.scrollTop));
}

function appendLectureSliceOutline(
  refs: PublicRunSpec['nodes'][number]['materialRefs'],
  publicItems: ReadonlyMap<string, PublicItem>,
  seenCounts: Map<string, number>,
  out: OutlineItem[],
): void {
  for (const ref of refs) {
    const item = publicItems.get(`${ref.itemId}@${ref.version}`);
    if (!item || item.kind !== 'ownclass.lecture') continue;
    const payload = isPlainRecord(item.publicPayload) ? item.publicPayload : null;
    const rawTitle = typeof payload?.['title'] === 'string' ? payload['title'].trim() : '';
    if (rawTitle.length > 0) {
      const n = (seenCounts.get(rawTitle) ?? 0) + 1;
      seenCounts.set(rawTitle, n);
      out.push({
        depth: 2,
        text: rawTitle,
        id: `lec-${ref.itemId}-${n}`,
      });
    }
    const markdown = typeof payload?.['markdown'] === 'string' ? payload['markdown'] : '';
    if (markdown.length > 0) {
      for (const h of extractOutline(markdown)) {
        const key = `${ref.itemId}:${h.id}`;
        const n = (seenCounts.get(key) ?? 0) + 1;
        seenCounts.set(key, n);
        out.push({
          depth: h.depth,
          text: h.text,
          id: n === 1 ? key : `${key}-${n}`,
        });
      }
    }
  }
}

function appendQuestionOutline(
  entry: IndexedNode,
  publicItems: ReadonlyMap<string, PublicItem>,
  out: OutlineItem[],
): void {
  const primaryRef = entry.nodeSpec.slots[0]?.itemRef;
  const item = primaryRef ? publicItems.get(`${primaryRef.itemId}@${primaryRef.version}`) : undefined;
  const meta = parseQuestionSlotMeta(item);
  const typeLabel = KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '练习';
  out.push({
    depth: 3,
    text: `随堂第 ${entry.idx + 1} 题 · ${typeLabel}`,
    id: `q-${entry.nodeSpec.nodeId}`,
  });
}

/** 按 KernelMaterialSegmentSection 实际渲染文档序提取讲义章节与随堂嵌题混合目录 */
export function extractLessonMixedOutline(
  spec: PublicRunSpec,
  publicItems: ReadonlyMap<string, PublicItem>,
): OutlineItem[] {
  const out: OutlineItem[] = [];
  const seenCounts = new Map<string, number>();
  const segments = groupNodeSegments(spec.nodes, publicItems);

  for (const seg of segments) {
    if (seg.materialRefs.length === 0) {
      const solo = seg.items[0];
      if (!solo) continue;
      const part = partitionNodeMaterialRefs(solo.nodeSpec.materialRefs, publicItems);
      appendLectureSliceOutline(part.beforeLectures, publicItems, seenCounts, out);
      appendQuestionOutline(solo, publicItems, out);
      appendLectureSliceOutline(part.afterLectures, publicItems, seenCounts, out);
      continue;
    }

    const firstItem = seg.items[0];
    const lastIdx = seg.items.length - 1;
    const lastItem = seg.items[lastIdx];
    const firstPart = firstItem
      ? partitionNodeMaterialRefs(firstItem.nodeSpec.materialRefs, publicItems)
      : { beforeLectures: [], passageMaterials: [], afterLectures: [] };
    const lastPart = lastItem
      ? partitionNodeMaterialRefs(lastItem.nodeSpec.materialRefs, publicItems)
      : { beforeLectures: [], passageMaterials: [], afterLectures: [] };

    appendLectureSliceOutline(firstPart.beforeLectures, publicItems, seenCounts, out);
    seg.items.forEach((entry, itemIdx) => {
      const part = partitionNodeMaterialRefs(entry.nodeSpec.materialRefs, publicItems);
      if (itemIdx > 0) {
        appendLectureSliceOutline(part.beforeLectures, publicItems, seenCounts, out);
      }
      appendQuestionOutline(entry, publicItems, out);
      if (itemIdx < lastIdx) {
        appendLectureSliceOutline(part.afterLectures, publicItems, seenCounts, out);
      }
    });
    appendLectureSliceOutline(lastPart.afterLectures, publicItems, seenCounts, out);
  }

  return out;
}

function useDesktopOutlineBreakpoint(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(min-width: 1024px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  return isDesktop;
}

export interface KernelLessonOutlineFrameProps {
  readonly runId: RunId;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly accountId?: string | null | undefined;
  readonly unitId?: string | null | undefined;
  readonly children: ReactNode;
}

export function KernelLessonOutlineFrame({
  runId,
  spec,
  publicItems,
  accountId,
  unitId,
  children,
}: KernelLessonOutlineFrameProps) {
  const baseId = useId();
  const desktopControlsId = `${baseId}-lesson-outline-desktop`;
  const mobileControlsId = `${baseId}-lesson-outline-mobile`;
  const runtime = useOptionalPortalRuntime();
  const isDesktop = useDesktopOutlineBreakpoint();

  const [desktopOpen, setDesktopOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [currentIndex, setCurrentIndex] = useState<number | null>(0);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingHeadingRef = useRef<number | null>(null);
  const cancelAutoRestoreRef = useRef<(() => void) | null>(null);
  const programmaticNavGuardRef = useRef<{
    readonly targetIndex: number;
    readonly expiresAt: number;
  } | null>(null);

  const items = useMemo(
    () => extractLessonMixedOutline(spec, publicItems),
    [publicItems, spec],
  );
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const contentKey = useMemo(
    () => `${runId}:${items.map((it) => it.id).join('|')}`,
    [items, runId],
  );

  const resolvedAccountId = accountId ?? runtime?.subject?.id ?? 'anonymous';
  const resolvedUnitId = unitId ?? (spec.specId || runId);
  const primaryStorageKey = useMemo(
    () => buildLessonReadingStorageKey({ accountId: resolvedAccountId, unitId: resolvedUnitId }, runId),
    [resolvedAccountId, resolvedUnitId, runId],
  );
  const legacyRunStorageKey = useMemo(
    () => buildLessonReadingStorageKey({ accountId: 'anonymous', unitId: runId }, runId),
    [runId],
  );

  useLectureSectionFocus({
    enabled: items.length > 0,
    sourceKey: contentKey,
    selector: LESSON_OUTLINE_TARGET_SELECTOR,
    onSectionFocus: setCurrentIndex,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const saved =
      loadLessonReadingPosition(primaryStorageKey) ??
      (legacyRunStorageKey !== primaryStorageKey
        ? loadLessonReadingPosition(legacyRunStorageKey)
        : null);

    let restoring = Boolean(saved && (saved.anchorId !== null || saved.scrollTop > 0));
    let cancelled = false;
    let raf1: number | null = null;
    let raf2: number | null = null;
    let settleTimer: number | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const cleanupRestoreHooks = () => {
      if (raf1 !== null) {
        cancelAnimationFrame(raf1);
        raf1 = null;
      }
      if (raf2 !== null) {
        cancelAnimationFrame(raf2);
        raf2 = null;
      }
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      window.removeEventListener('wheel', cancelOnUserActivity);
      window.removeEventListener('touchstart', cancelOnUserActivity);
      window.removeEventListener('pointerdown', cancelOnUserActivity);
      window.removeEventListener('keydown', cancelOnKeyDown);
    };

    const cancelAutoRestore = () => {
      if (cancelled) return;
      cancelled = true;
      restoring = false;
      cleanupRestoreHooks();
    };
    cancelAutoRestoreRef.current = cancelAutoRestore;

    function cancelOnUserActivity() {
      cancelAutoRestore();
    }

    function cancelOnKeyDown(event: KeyboardEvent) {
      if (SCROLL_CANCEL_KEYS.has(event.key)) {
        cancelAutoRestore();
      }
    }

    const applySavedPosition = () => {
      if (!saved || cancelled || !restoring) return;
      const targetTop = resolveSnapshotTargetScrollTop(saved, itemsRef.current);
      window.scrollTo({ top: targetTop, behavior: 'instant' });
    };

    if (restoring && saved) {
      window.addEventListener('wheel', cancelOnUserActivity, { passive: true });
      window.addEventListener('touchstart', cancelOnUserActivity, { passive: true });
      window.addEventListener('pointerdown', cancelOnUserActivity, { passive: true });
      window.addEventListener('keydown', cancelOnKeyDown);

      raf1 = requestAnimationFrame(() => {
        raf1 = null;
        applySavedPosition();
        if (!cancelled && restoring) {
          raf2 = requestAnimationFrame(() => {
            raf2 = null;
            applySavedPosition();
          });
        }
      });

      if (typeof ResizeObserver === 'function' && frameRef.current) {
        resizeObserver = new ResizeObserver(() => {
          applySavedPosition();
        });
        resizeObserver.observe(frameRef.current);
      }

      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        applySavedPosition();
        restoring = false;
        cleanupRestoreHooks();
      }, RESTORE_SETTLE_WINDOW_MS);
    }

    const clearProgrammaticNavOnManualScroll = () => {
      programmaticNavGuardRef.current = null;
    };
    const clearProgrammaticNavOnKeyScroll = (event: KeyboardEvent) => {
      if (SCROLL_CANCEL_KEYS.has(event.key)) {
        programmaticNavGuardRef.current = null;
      }
    };
    window.addEventListener('wheel', clearProgrammaticNavOnManualScroll, { passive: true });
    window.addEventListener('touchmove', clearProgrammaticNavOnManualScroll, { passive: true });
    window.addEventListener('keydown', clearProgrammaticNavOnKeyScroll);

    const persistCurrentPosition = () => {
      if (restoring) return;
      const guard = programmaticNavGuardRef.current;
      if (guard !== null) {
        if (Date.now() >= guard.expiresAt) {
          programmaticNavGuardRef.current = null;
        } else {
          const targets =
            typeof document !== 'undefined'
              ? document.querySelectorAll<HTMLElement>(LESSON_OUTLINE_TARGET_SELECTOR)
              : null;
          const targetEl = targets?.[guard.targetIndex];
          const arrived =
            targetEl !== undefined &&
            Math.abs(targetEl.getBoundingClientRect().top) <= PROGRAMMATIC_NAV_ARRIVAL_TOLERANCE_PX;
          if (!arrived) return;
          programmaticNavGuardRef.current = null;
        }
      }
      const snapshot = captureCurrentLessonReadingSnapshot(itemsRef.current);
      writeLessonReadingPosition(primaryStorageKey, snapshot);
    };

    const sub = blockHostViewportScheduler.subscribe(persistCurrentPosition);

    return () => {
      cancelAutoRestoreRef.current = null;
      programmaticNavGuardRef.current = null;
      cleanupRestoreHooks();
      window.removeEventListener('wheel', clearProgrammaticNavOnManualScroll);
      window.removeEventListener('touchmove', clearProgrammaticNavOnManualScroll);
      window.removeEventListener('keydown', clearProgrammaticNavOnKeyScroll);
      sub.unsubscribe();
    };
  }, [legacyRunStorageKey, primaryStorageKey]);

  const persistTargetOutlineIndex = useCallback(
    (index: number) => {
      programmaticNavGuardRef.current = {
        targetIndex: index,
        expiresAt: Date.now() + PROGRAMMATIC_NAV_GUARD_MS,
      };
      const snapshot = buildOutlineTargetReadingSnapshot(index, itemsRef.current);
      writeLessonReadingPosition(primaryStorageKey, snapshot);
    },
    [primaryStorageKey],
  );

  const navigateDesktop = useCallback(
    (index: number) => {
      cancelAutoRestoreRef.current?.();
      setCurrentIndex(index);
      persistTargetOutlineIndex(index);
      scrollToHeadingAt(LESSON_OUTLINE_TARGET_SELECTOR, index);
    },
    [persistTargetOutlineIndex],
  );

  const navigateMobile = useCallback(
    (index: number) => {
      cancelAutoRestoreRef.current?.();
      setCurrentIndex(index);
      persistTargetOutlineIndex(index);
      pendingHeadingRef.current = index;
      setMobileOpen(false);
    },
    [persistTargetOutlineIndex],
  );

  if (items.length === 0) {
    return <>{children}</>;
  }

  return (
    <div ref={frameRef} data-slot="kernel-lesson-outline-frame" className="space-y-3">
      {!isDesktop ? (
        <div className="flex w-full items-center gap-2 px-1 lg:hidden">
          <ReadingOutlineTrigger
            hasItems={items.length > 0}
            isDesktop={false}
            desktopOpen={desktopOpen}
            mobileOpen={mobileOpen}
            desktopControlsId={desktopControlsId}
            mobileControlsId={mobileControlsId}
            triggerRef={triggerRef}
            onToggleDesktop={() => setDesktopOpen((prev) => !prev)}
            onOpenMobile={() => setMobileOpen(true)}
          />
        </div>
      ) : null}

      <ReadingOutlineMobileDialog
        id={mobileControlsId}
        title="讲练目录"
        open={mobileOpen}
        isDesktop={isDesktop}
        items={items}
        contentKey={contentKey}
        currentIndex={currentIndex}
        headingSelector={LESSON_OUTLINE_TARGET_SELECTOR}
        pendingHeadingRef={pendingHeadingRef}
        triggerRef={triggerRef}
        onOpenChange={setMobileOpen}
        onNavigate={navigateMobile}
      />

      <div className="flex w-full items-start gap-5">
        <aside
          aria-label="讲练目录栏"
          data-slot="lesson-outline-desktop-aside"
          data-open={desktopOpen ? 'true' : 'false'}
          className="hidden shrink-0 lg:sticky lg:top-20 lg:flex lg:flex-col lg:gap-2 lg:self-start"
        >
          {isDesktop ? (
            <button
              type="button"
              data-slot="lesson-outline-desktop-toggle"
              aria-expanded={desktopOpen}
              aria-controls={desktopControlsId}
              aria-label={desktopOpen ? '收起目录' : '展开目录'}
              title={desktopOpen ? '收起目录' : '展开目录'}
              onClick={() => setDesktopOpen((prev) => !prev)}
              className={`inline-flex min-h-11 min-w-11 items-center gap-2 rounded-xl border border-[var(--border-control)] bg-card px-3 text-sm font-medium text-foreground shadow-2xs transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${desktopOpen ? 'w-64 justify-between' : 'justify-center'}`}
            >
              <span className="inline-flex items-center gap-2">
                {desktopOpen ? (
                  <PanelLeftClose aria-hidden className="size-4 text-muted-foreground" />
                ) : (
                  <PanelLeftOpen aria-hidden className="size-4 text-muted-foreground" />
                )}
                <span>{desktopOpen ? '收起目录' : '展开目录'}</span>
              </span>
            </button>
          ) : null}
          {desktopOpen ? (
            <ReadingOutlineDesktopSidebar
              id={desktopControlsId}
              title="讲练目录"
              asNav
              stickyClassName=""
              scrollMaxHeightClassName="max-h-[calc(100dvh-11.5rem)]"
              items={items}
              contentKey={contentKey}
              currentIndex={currentIndex}
              onNavigate={navigateDesktop}
            />
          ) : null}
        </aside>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
