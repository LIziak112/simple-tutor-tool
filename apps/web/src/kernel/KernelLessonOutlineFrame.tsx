/**
 * 讲练一体（kind: lesson）混合章节与嵌题大纲导航框：
 * - 提取 ownclass.lecture 节点标题、Markdown 二三级标题与随堂嵌题条目；
 * - 封装 StudentReadingOutlineFrame 的桌面端左侧吸顶常驻大纲 + 窄屏顶部「展开目录」弹层；
 * - 点击平滑滚动至对应章节或嵌题，并按 runId 自动记忆阅读滚动位置。
 * - 受保护手写祖先容器：严禁引入任何位移缩放滤镜或布局隔离类。
 */
import type { RunId } from '@learning-kernel/core';
import { type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData } from '@ownclass/web-sdk';
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { extractOutline, type OutlineItem } from '@/features/markdown/outline';
import {
  scrollToHeadingAt,
  useLectureSectionFocus,
} from '@/features/markdown/use-lecture-section-focus';
import {
  ReadingOutlineDesktopSidebar,
  ReadingOutlineMobileDialog,
  ReadingOutlineTrigger,
} from '@/features/student/StudentReadingOutlineFrame';
import {
  groupNodeSegments,
  type IndexedNode,
  KERNEL_QUESTION_TYPE_LABELS,
  partitionNodeMaterialRefs,
} from './kernel-attempt-formatters.js';

type PublicItem = RunBootstrapData['publicItems'][number];

const LESSON_SCROLL_STORAGE_PREFIX = 'ownclass:lesson-scroll:v1:';
const lessonScrollMemory = new Map<string, number>();

/** 与 extractLessonMixedOutline 文档顺序严格 1:1 对应的 DOM 目标选择器 */
export const LESSON_OUTLINE_TARGET_SELECTOR =
  '[data-block-kind="ownclass.lecture"] > h2, [data-lesson-md] .rich-markdown h2, [data-lesson-md] .rich-markdown h3, [data-question-id]';

export function rememberLessonScrollPosition(runId: string, scrollTop: number): void {
  if (!runId || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  const rounded = Math.round(scrollTop);
  lessonScrollMemory.set(runId, rounded);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(`${LESSON_SCROLL_STORAGE_PREFIX}${runId}`, String(rounded));
  } catch {
    // 忽略受限存储环境异常
  }
}

export function readLessonScrollPosition(runId: string): number {
  if (!runId) return 0;
  const inMem = lessonScrollMemory.get(runId);
  if (inMem !== undefined) return inMem;
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.sessionStorage.getItem(`${LESSON_SCROLL_STORAGE_PREFIX}${runId}`);
    const parsed = raw !== null ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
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
  readonly children: ReactNode;
}

export function KernelLessonOutlineFrame({
  runId,
  spec,
  publicItems,
  children,
}: KernelLessonOutlineFrameProps) {
  const baseId = useId();
  const desktopControlsId = `${baseId}-lesson-outline-desktop`;
  const mobileControlsId = `${baseId}-lesson-outline-mobile`;
  const isDesktop = useDesktopOutlineBreakpoint();

  const [desktopOpen, setDesktopOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [currentIndex, setCurrentIndex] = useState<number | null>(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingHeadingRef = useRef<number | null>(null);

  const items = useMemo(
    () => extractLessonMixedOutline(spec, publicItems),
    [publicItems, spec],
  );
  const contentKey = useMemo(
    () => `${runId}:${items.map((it) => it.id).join('|')}`,
    [items, runId],
  );

  useLectureSectionFocus({
    enabled: items.length > 0,
    sourceKey: contentKey,
    selector: LESSON_OUTLINE_TARGET_SELECTOR,
    onSectionFocus: setCurrentIndex,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const savedTop = readLessonScrollPosition(runId);
    if (savedTop > 0) {
      requestAnimationFrame(() => {
        window.scrollTo({ top: savedTop, behavior: 'instant' });
      });
    }
    const onScroll = () => {
      rememberLessonScrollPosition(runId, window.scrollY);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [runId]);

  const navigateDesktop = useCallback((index: number) => {
    setCurrentIndex(index);
    scrollToHeadingAt(LESSON_OUTLINE_TARGET_SELECTOR, index);
  }, []);

  const navigateMobile = useCallback((index: number) => {
    setCurrentIndex(index);
    pendingHeadingRef.current = index;
    setMobileOpen(false);
  }, []);

  if (items.length === 0) {
    return <>{children}</>;
  }

  return (
    <div data-slot="kernel-lesson-outline-frame" className="space-y-3">
      <div className="mx-auto flex max-w-[1180px] items-center justify-between gap-2 px-1">
        <ReadingOutlineTrigger
          hasItems={items.length > 0}
          isDesktop={isDesktop}
          desktopOpen={desktopOpen}
          mobileOpen={mobileOpen}
          desktopControlsId={desktopControlsId}
          mobileControlsId={mobileControlsId}
          triggerRef={triggerRef}
          onToggleDesktop={() => setDesktopOpen((prev) => !prev)}
          onOpenMobile={() => setMobileOpen(true)}
        />
        <span className="text-xs text-muted-foreground tabular-nums">
          共 {items.length} 个学习节点
        </span>
      </div>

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

      <div className="mx-auto flex max-w-[1180px] items-start gap-5">
        {desktopOpen ? (
          <aside className="hidden shrink-0 lg:block">
            <ReadingOutlineDesktopSidebar
              id={desktopControlsId}
              title="讲练目录"
              asNav
              items={items}
              contentKey={contentKey}
              currentIndex={currentIndex}
              onNavigate={navigateDesktop}
            />
          </aside>
        ) : null}
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
