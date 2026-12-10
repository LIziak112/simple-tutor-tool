/**
 * Shared reading material split/stack section with 35%–65% draggable mid-seam handle,
 * per-material-group scroll position memory, inline lesson lecture slice flow,
 * and cross-subquestion MaterialInkController lifecycle.
 *
 * Protected handwriting ancestor container: zero transform / filter / backdrop-filter / contain,
 * and zero direct pointer capture calls.
 */
import type { ActorOpaqueId, NamespaceId, PrincipalId, RunId } from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData, ToolActivationController } from '@ownclass/web-sdk';
import { Columns2, GripVertical, Rows2 } from 'lucide-react';
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import { BlockHost } from './BlockHost.js';
import { getBrowserOfflineStore } from './indexeddb-offline-adapter.js';
import {
  KernelMaterialInkFrame,
  KernelMaterialInkOverlay,
  KernelMaterialInkToolbar,
  MaterialInkController,
} from './KernelMaterialInkPanel.js';
import { SHARED_BLOCK_REGISTRY } from './KernelQuestionNodeCard.js';
import {
  type IndexedNode,
  type NodeSegment,
  partitionNodeMaterialRefs,
} from './kernel-attempt-formatters.js';
import { useKernelInkPreferences } from './use-kernel-ink-preferences.js';

type PublicItem = RunBootstrapData['publicItems'][number];
export type MaterialLayoutArrangement = 'split' | 'stack';

export const MATERIAL_SPLIT_MIN_PCT = 35;
export const MATERIAL_SPLIT_MAX_PCT = 65;
export const MATERIAL_SPLIT_DEFAULT_PCT = 42;

const SPLIT_RATIO_STORAGE_KEY = 'ownclass:material-split-ratio:v1';
const SPLIT_LAYOUT_STORAGE_KEY = 'ownclass:material-split-layout:v1';
const MATERIAL_SCROLL_STORAGE_PREFIX = 'ownclass:material-scroll:v1:';

const materialScrollMemory = new Map<string, number>();

export function clampMaterialSplitRatio(pct: number): number {
  if (!Number.isFinite(pct)) return MATERIAL_SPLIT_DEFAULT_PCT;
  const clamped = Math.min(MATERIAL_SPLIT_MAX_PCT, Math.max(MATERIAL_SPLIT_MIN_PCT, pct));
  return Math.round(clamped * 10) / 10;
}

function readInitialSplitRatio(): number {
  if (typeof window === 'undefined') return MATERIAL_SPLIT_DEFAULT_PCT;
  try {
    const raw = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (raw !== null) return clampMaterialSplitRatio(Number(raw));
  } catch {
    // Ignore storage read restrictions
  }
  return MATERIAL_SPLIT_DEFAULT_PCT;
}

function readInitialLayoutArrangement(): MaterialLayoutArrangement {
  if (typeof window === 'undefined') return 'split';
  try {
    const raw = window.localStorage.getItem(SPLIT_LAYOUT_STORAGE_KEY);
    if (raw === 'stack' || raw === 'split') return raw;
  } catch {
    // Ignore storage read restrictions
  }
  return 'split';
}

export function rememberMaterialScrollPosition(materialGroupKey: string, scrollTop: number): void {
  if (!materialGroupKey || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  materialScrollMemory.set(materialGroupKey, scrollTop);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(`${MATERIAL_SCROLL_STORAGE_PREFIX}${materialGroupKey}`, String(Math.round(scrollTop)));
  } catch {
    // Ignore sessionStorage restrictions
  }
}

export function readMaterialScrollPosition(materialGroupKey: string): number {
  if (!materialGroupKey) return 0;
  const inMem = materialScrollMemory.get(materialGroupKey);
  if (inMem !== undefined) return inMem;
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.sessionStorage.getItem(`${MATERIAL_SCROLL_STORAGE_PREFIX}${materialGroupKey}`);
    const parsed = raw !== null ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export interface MaterialInkControllersParams {
  readonly runId: RunId;
  readonly namespaceId: NamespaceId | undefined;
  readonly principalId: PrincipalId | undefined;
  readonly learnerOpaqueId: ActorOpaqueId | undefined;
  readonly originErasureSeq: number | undefined;
  readonly readOnly: boolean;
  readonly nodes: PublicRunSpec['nodes'];
  readonly publicItems?: ReadonlyMap<string, PublicItem> | undefined;
  readonly toolController: ToolActivationController;
}

function resolveMaterialControllerScope(p: MaterialInkControllersParams) {
  if (!p.namespaceId || !p.principalId || !p.learnerOpaqueId || p.originErasureSeq === undefined) return null;
  return {
    namespaceId: p.namespaceId,
    principalId: p.principalId,
    origin: { runId: p.runId, learnerOpaqueId: p.learnerOpaqueId, originErasureSeq: p.originErasureSeq },
  };
}

function isPassageMaterialRef(
  ref: PublicRunSpec['nodes'][number]['materialRefs'][number],
  publicItems: ReadonlyMap<string, PublicItem> | undefined,
): boolean {
  return publicItems?.get(`${ref.itemId}@${ref.version}`)?.kind !== 'ownclass.lecture';
}

function createMaterialControllerMap(p: MaterialInkControllersParams): Map<string, MaterialInkController> {
  const map = new Map<string, MaterialInkController>();
  const scope = resolveMaterialControllerScope(p);
  const hasPassageMaterial = p.nodes.some((n) =>
    n.materialRefs.some((ref) => isPassageMaterialRef(ref, p.publicItems)),
  );
  const offlineStore = scope && hasPassageMaterial ? getBrowserOfflineStore() : null;
  if (!scope || !offlineStore) return map;

  for (const node of p.nodes) {
    for (const ref of node.materialRefs) {
      if (!isPassageMaterialRef(ref, p.publicItems)) continue;
      const key = `${ref.itemId}@${ref.version}`;
      if (!map.has(key)) {
        map.set(key, new MaterialInkController({
          ...scope, frozenMaterialKey: key, offlineStore, readOnly: p.readOnly,
        }));
      }
    }
  }
  return map;
}

export function useMaterialInkControllers(p: MaterialInkControllersParams): ReadonlyMap<string, MaterialInkController> {
  const inkPrefs = useKernelInkPreferences();
  const controllers = useMemo(
    () => createMaterialControllerMap(p),
    [p.namespaceId, p.principalId, p.learnerOpaqueId, p.originErasureSeq, p.readOnly, p.runId, p.nodes, p.publicItems]
  );

  const guardScopeKey = `material-ink:${p.namespaceId ?? ''}:${p.principalId ?? ''}:${p.learnerOpaqueId ?? ''}:${p.originErasureSeq ?? ''}:${p.runId}:${p.readOnly ? 'ro' : 'rw'}`;
  usePwaUpdateGuard(
    async () => {
      if (p.readOnly) return;
      for (const controller of controllers.values()) {
        await controller.prepareForPwaUpdate();
      }
    },
    guardScopeKey,
  );

  useLayoutEffect(() => {
    for (const controller of controllers.values()) controller.applyInkPreferences(inkPrefs);
  }, [controllers, inkPrefs]);

  useEffect(() => {
    if (p.readOnly || controllers.size === 0 || typeof window === 'undefined') return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      for (const controller of controllers.values()) {
        if (controller.hasUnsavedMemoryStrokes()) {
          event.preventDefault();
          return;
        }
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [controllers, p.readOnly]);

  useEffect(() => {
    for (const key of controllers.keys()) {
      p.toolController.deactivate(`material:${key}`, 'ownclass.material_ink');
    }
    for (const controller of controllers.values()) void controller.hydrate();
    return () => {
      for (const [key, controller] of controllers) {
        controller.dispose();
        p.toolController.deactivate(`material:${key}`, 'ownclass.material_ink');
      }
    };
  }, [controllers, p.toolController]);

  return controllers;
}

function LessonLectureSliceList({
  refs,
  publicItems,
  readOnly,
  position,
  inSplitColumn = false,
}: {
  readonly refs: PublicRunSpec['nodes'][number]['materialRefs'];
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly readOnly: boolean;
  readonly position: 'before' | 'after';
  readonly inSplitColumn?: boolean;
}) {
  if (refs.length === 0) return null;
  return (
    <>
      {refs.map((ref) => {
        const key = `${ref.itemId}@${ref.version}`;
        const item = publicItems.get(key);
        if (!item) return null;
        return (
          <article
            key={key}
            data-lesson-md={position}
            className={`w-full rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-[15px] leading-[1.8] text-card-foreground shadow-[var(--card-shadow)] sm:p-6`}
          >
            <BlockHost itemId={item.itemId} itemVersion={item.version}>
              {SHARED_BLOCK_REGISTRY.render({ item, mode: readOnly ? 'readonly' : 'interactive' })}
            </BlockHost>
          </article>
        );
      })}
    </>
  );
}

function KernelMaterialItemBlock({
  matKey, item, matCtrl, readOnly, toolController,
}: {
  readonly matKey: string; readonly item: PublicItem | undefined; readonly matCtrl: MaterialInkController | undefined;
  readonly readOnly: boolean; readonly toolController: ToolActivationController;
}) {
  const scopeKey = `material:${matKey}`;
  useSyncExternalStore(
    (cb) => toolController.subscribeScope(scopeKey, cb),
    () => toolController.getScopeVersion(scopeKey),
    () => 0,
  );
  if (!item) return null;
  const material = SHARED_BLOCK_REGISTRY.render({ item, mode: readOnly ? 'readonly' : 'interactive' });
  if (!matCtrl) return <BlockHost itemId={item.itemId} itemVersion={item.version}>{material}</BlockHost>;
  const captureActive = !readOnly && toolController.isActive(scopeKey, 'ownclass.material_ink');
  return (
    <div className="space-y-2.5">
      <KernelMaterialInkToolbar
        controller={matCtrl} captureActive={captureActive}
        onToggleCapture={() => toolController.toggle(scopeKey, 'ownclass.material_ink')}
        readOnly={readOnly}
      />
      <KernelMaterialInkFrame controller={matCtrl}>
        <BlockHost
          itemId={item.itemId} itemVersion={item.version}
          renderOverlay={(surface) => <KernelMaterialInkOverlay controller={matCtrl} captureActive={captureActive} readOnly={readOnly} surface={surface} />}
        >
          {material}
        </BlockHost>
      </KernelMaterialInkFrame>
    </div>
  );
}

function formatMaterialRangeLabel(seg: NodeSegment): string {
  const firstIdx = seg.items[0]?.idx ?? 0;
  if (seg.items.length <= 1) return `第 ${firstIdx + 1} 题阅读材料`;
  return `第 ${firstIdx + 1}–${(seg.items.at(-1)?.idx ?? firstIdx) + 1} 题共用材料`;
}

const ARRANGEMENT_BTN_BASE =
  'inline-flex min-h-11 min-w-11 pointer-coarse:min-h-11 items-center justify-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors';

export function KernelMaterialSegmentSection({
  seg, publicItems, readOnly, materialInkControllers, toolController, onSplitArrangementChange, renderQuestionCard,
}: {
  readonly seg: NodeSegment;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly readOnly: boolean;
  readonly materialInkControllers: ReadonlyMap<string, MaterialInkController>;
  readonly toolController: ToolActivationController;
  readonly onSplitArrangementChange?: ((materialKey: string, isSplit: boolean) => void) | undefined;
  readonly renderQuestionCard: (entry: IndexedNode, inMaterialSplit: boolean) => ReactNode;
}) {
  const [arrangement, setArrangement] = useState<MaterialLayoutArrangement>(readInitialLayoutArrangement);
  const [splitRatio, setSplitRatio] = useState<number>(readInitialSplitRatio);
  const [dragging, setDragging] = useState(false);

  const sectionRef = useRef<HTMLElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (seg.materialRefs.length > 0 && seg.materialKey) {
      onSplitArrangementChange?.(seg.materialKey, arrangement === 'split');
    }
  }, [arrangement, onSplitArrangementChange, seg.materialKey, seg.materialRefs.length]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const el = asideRef.current;
    if (!el || !seg.materialKey) return;
    const savedTop = readMaterialScrollPosition(seg.materialKey);
    if (el.scrollTop !== savedTop) {
      el.scrollTop = savedTop;
    }
  }, [arrangement, seg.materialKey]);

  if (seg.materialRefs.length === 0) {
    const solo = seg.items[0];
    if (!solo) return null;
    const { beforeLectures, afterLectures } = partitionNodeMaterialRefs(solo.nodeSpec.materialRefs, publicItems);
    return (
      <>
        <LessonLectureSliceList refs={beforeLectures} publicItems={publicItems} readOnly={readOnly} position="before" />
        {renderQuestionCard(solo, false)}
        <LessonLectureSliceList refs={afterLectures} publicItems={publicItems} readOnly={readOnly} position="after" />
      </>
    );
  }

  const rangeLabel = formatMaterialRangeLabel(seg);
  const firstPartition = seg.items[0]
    ? partitionNodeMaterialRefs(seg.items[0].nodeSpec.materialRefs, publicItems)
    : { beforeLectures: [], passageMaterials: [], afterLectures: [] };
  const lastIdx = seg.items.length - 1;
  const lastPartition = seg.items[lastIdx]
    ? partitionNodeMaterialRefs(seg.items[lastIdx]!.nodeSpec.materialRefs, publicItems)
    : { beforeLectures: [], passageMaterials: [], afterLectures: [] };

  const applySplitRatio = (next: number) => {
    const clamped = clampMaterialSplitRatio(next);
    setSplitRatio(clamped);
    try {
      window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage write errors
    }
  };

  const applyArrangement = (next: MaterialLayoutArrangement) => {
    setArrangement(next);
    try {
      window.localStorage.setItem(SPLIT_LAYOUT_STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors
    }
  };

  const beginResizeDrag = (startClientX: number) => {
    dragCleanupRef.current?.();
    const rect = sectionRef.current?.getBoundingClientRect();
    const measuredWidth = rect && rect.width > 0 ? rect.width : 0;
    const rectLeft = rect?.left ?? 0;
    const startRatio = splitRatio;
    setDragging(true);

    const onPointerMove = (ev: PointerEvent) => {
      const nextRaw =
        measuredWidth > 0
          ? ((ev.clientX - rectLeft) / measuredWidth) * 100
          : startRatio + ((ev.clientX - startClientX) / 1000) * 100;
      applySplitRatio(nextRaw);
    };

    const onPointerFinish = () => {
      cleanup();
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerFinish);
      window.removeEventListener('pointercancel', onPointerFinish);
      dragCleanupRef.current = null;
      setDragging(false);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerFinish);
    window.addEventListener('pointercancel', onPointerFinish);
    dragCleanupRef.current = cleanup;
  };

  const isSplit = arrangement === 'split';
  const splitSectionStyle: CSSProperties | undefined = isSplit
    ? ({ '--material-split-cols': `${splitRatio}fr 20px ${100 - splitRatio}fr` } as CSSProperties)
    : undefined;

  return (
    <>
      <LessonLectureSliceList refs={firstPartition.beforeLectures} publicItems={publicItems} readOnly={readOnly} position="before" />
      <section
        ref={sectionRef}
        data-material-group-key={seg.materialKey}
        data-material-layout={arrangement}
        data-split-ratio={splitRatio}
        style={splitSectionStyle}
        className={
          isSplit
            ? 'space-y-4 lg:grid lg:grid-cols-[var(--material-split-cols)] lg:items-start lg:gap-2 lg:space-y-0'
            : 'flex flex-col gap-5'
        }
      >
        <aside
          ref={asideRef}
          aria-label={rangeLabel}
          onScroll={(e) => rememberMaterialScrollPosition(seg.materialKey, e.currentTarget.scrollTop)}
          className={`min-w-0 space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-sm leading-[1.75] shadow-[var(--card-shadow)] ${
            isSplit ? 'lg:sticky lg:top-18 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto' : 'max-h-[55dvh] overflow-y-auto'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-semibold text-foreground">阅读材料</span>
              {seg.items.length > 1 ? <span className="text-xs text-muted-foreground tabular-nums">{rangeLabel}</span> : null}
            </div>
            <div className="flex items-center gap-1" role="group" aria-label="材料排布方式">
              <button
                type="button"
                aria-pressed={isSplit}
                onClick={() => applyArrangement('split')}
                className={`${ARRANGEMENT_BTN_BASE} ${
                  isSplit
                    ? 'border-primary bg-[var(--surface-selected)] text-primary shadow-2xs'
                    : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                }`}
              >
                <Columns2 aria-hidden className="size-3.5 shrink-0" />
                <span>左右分栏</span>
              </button>
              <button
                type="button"
                aria-pressed={!isSplit}
                onClick={() => applyArrangement('stack')}
                className={`${ARRANGEMENT_BTN_BASE} ${
                  !isSplit
                    ? 'border-primary bg-[var(--surface-selected)] text-primary shadow-2xs'
                    : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                }`}
              >
                <Rows2 aria-hidden className="size-3.5 shrink-0" />
                <span>上下排布</span>
              </button>
            </div>
          </div>
          {seg.materialRefs.map((mref) => {
            const matKey = `${mref.itemId}@${mref.version}`;
            return (
              <KernelMaterialItemBlock
                key={matKey} matKey={matKey} item={publicItems.get(matKey)} matCtrl={materialInkControllers.get(matKey)}
                readOnly={readOnly} toolController={toolController}
              />
            );
          })}
        </aside>

        {isSplit ? (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="拖拽调整材料分栏宽度"
            aria-valuemin={MATERIAL_SPLIT_MIN_PCT}
            aria-valuemax={MATERIAL_SPLIT_MAX_PCT}
            aria-valuenow={Math.round(splitRatio)}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              beginResizeDrag(e.clientX);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') {
                e.preventDefault();
                applySplitRatio(splitRatio - 2);
              } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                applySplitRatio(splitRatio + 2);
              } else if (e.key === 'Home') {
                e.preventDefault();
                applySplitRatio(MATERIAL_SPLIT_MIN_PCT);
              } else if (e.key === 'End') {
                e.preventDefault();
                applySplitRatio(MATERIAL_SPLIT_MAX_PCT);
              }
            }}
            className={`max-lg:hidden flex min-h-11 w-5 cursor-col-resize select-none items-center justify-center self-stretch rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
              dragging ? 'bg-[var(--surface-selected)] text-primary' : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
            }`}
          >
            <GripVertical aria-hidden className="size-4 shrink-0" />
          </div>
        ) : null}

        <div className="min-w-0 space-y-5">
          {seg.items.map((entry, itemIdx) => {
            const part = partitionNodeMaterialRefs(entry.nodeSpec.materialRefs, publicItems);
            return (
              <Fragment key={entry.nodeSpec.nodeId}>
                {itemIdx > 0 ? (
                  <LessonLectureSliceList refs={part.beforeLectures} publicItems={publicItems} readOnly={readOnly} position="before" inSplitColumn />
                ) : null}
                {renderQuestionCard(entry, isSplit)}
                {itemIdx < lastIdx ? (
                  <LessonLectureSliceList refs={part.afterLectures} publicItems={publicItems} readOnly={readOnly} position="after" inSplitColumn />
                ) : null}
              </Fragment>
            );
          })}
        </div>
      </section>
      <LessonLectureSliceList refs={lastPartition.afterLectures} publicItems={publicItems} readOnly={readOnly} position="after" />
    </>
  );
}
