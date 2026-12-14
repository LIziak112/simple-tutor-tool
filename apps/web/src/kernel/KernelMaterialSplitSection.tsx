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
import { useExtendedPracticePreference } from '@/features/practice-prefs/practice-preference-store';
import {
  clampMaterialSplitRatio,
  MATERIAL_SPLIT_DEFAULT_PCT,
  MATERIAL_SPLIT_MAX_PCT,
  MATERIAL_SPLIT_MIN_PCT,
  type MaterialLayoutArrangement,
  type MaterialSplitStorageScope,
  materialSplitLayoutStorageKey,
  materialSplitRatioStorageKey,
  readMaterialScrollPosition,
  readStoredMaterialLayoutArrangement,
  readStoredMaterialSplitRatio,
  rememberMaterialScrollPosition,
  startSplitResizeDragSession,
  writeStoredMaterialLayoutArrangement,
  writeStoredMaterialSplitRatio,
} from '@/features/student/material-split-storage';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import { BlockHost } from './BlockHost.js';
import { getBrowserOfflineStore } from './indexeddb-offline-adapter.js';
import { useKernelReviewWorkspaceContext } from './KernelCorrectionWorkspace.js';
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

export {
  clampMaterialSplitRatio,
  MATERIAL_SPLIT_DEFAULT_PCT,
  MATERIAL_SPLIT_MAX_PCT,
  MATERIAL_SPLIT_MIN_PCT,
  type MaterialLayoutArrangement,
  type MaterialSplitStorageScope,
  readMaterialScrollPosition,
  rememberMaterialScrollPosition,
};

type PublicItem = RunBootstrapData['publicItems'][number];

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
  const nodeIdsByMaterialKey = new Map<string, string[]>();
  for (const node of p.nodes) {
    for (const ref of node.materialRefs) {
      if (!isPassageMaterialRef(ref, p.publicItems)) continue;
      const key = `${ref.itemId}@${ref.version}`;
      let list = nodeIdsByMaterialKey.get(key);
      if (!list) {
        list = [];
        nodeIdsByMaterialKey.set(key, list);
      }
      if (!list.includes(node.nodeId)) {
        list.push(node.nodeId);
      }
    }
  }
  const offlineStore = scope && nodeIdsByMaterialKey.size > 0 ? getBrowserOfflineStore() : null;
  if (!scope || !offlineStore) return map;

  for (const [key, nodeIds] of nodeIdsByMaterialKey.entries()) {
    map.set(
      key,
      new MaterialInkController({
        ...scope,
        frozenMaterialKey: key,
        offlineStore,
        readOnly: p.readOnly,
        nodeIds,
      }),
    );
  }
  return map;
}

export function useMaterialInkControllers(p: MaterialInkControllersParams): ReadonlyMap<string, MaterialInkController> {
  const inkPrefs = useKernelInkPreferences();
  const controllers = useMemo(
    () => createMaterialControllerMap(p),
    [p.namespaceId, p.principalId, p.learnerOpaqueId, p.originErasureSeq, p.readOnly, p.runId, p.nodes, p.publicItems],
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
            className="w-full rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-[15px] leading-[1.8] text-card-foreground shadow-[var(--card-shadow)] sm:p-6"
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
  matKey,
  item,
  matCtrl,
  readOnly,
  toolController,
}: {
  readonly matKey: string;
  readonly item: PublicItem | undefined;
  readonly matCtrl: MaterialInkController | undefined;
  readonly readOnly: boolean;
  readonly toolController: ToolActivationController;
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
        controller={matCtrl}
        captureActive={captureActive}
        onToggleCapture={() => toolController.toggle(scopeKey, 'ownclass.material_ink')}
        readOnly={readOnly}
      />
      <KernelMaterialInkFrame controller={matCtrl}>
        <BlockHost
          itemId={item.itemId}
          itemVersion={item.version}
          renderOverlay={(surface) => (
            <KernelMaterialInkOverlay
              controller={matCtrl}
              captureActive={captureActive}
              readOnly={readOnly}
              surface={surface}
            />
          )}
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
  seg,
  publicItems,
  readOnly,
  materialInkControllers,
  toolController,
  accountId,
  runId,
  onSplitArrangementChange,
  renderQuestionCard,
}: {
  readonly seg: NodeSegment;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly readOnly: boolean;
  readonly materialInkControllers: ReadonlyMap<string, MaterialInkController>;
  readonly toolController: ToolActivationController;
  readonly accountId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly onSplitArrangementChange?: ((materialKey: string, isSplit: boolean) => void) | undefined;
  readonly renderQuestionCard: (entry: IndexedNode, inMaterialSplit: boolean) => ReactNode;
}) {
  const extendedPref = useExtendedPracticePreference();
  const reviewCtx = useKernelReviewWorkspaceContext();
  const firstController = useMemo(() => {
    for (const ctrl of materialInkControllers.values()) return ctrl;
    return undefined;
  }, [materialInkControllers]);

  const resolvedAccountId = accountId ?? firstController?.principalId ?? extendedPref.accountId ?? null;
  const resolvedRunId = runId ?? firstController?.runId ?? reviewCtx?.runId ?? null;
  const storageScope = useMemo<MaterialSplitStorageScope>(
    () => ({ accountId: resolvedAccountId, runId: resolvedRunId }),
    [resolvedAccountId, resolvedRunId],
  );

  const [arrangement, setArrangement] = useState<MaterialLayoutArrangement>(() =>
    readStoredMaterialLayoutArrangement(storageScope),
  );
  const [splitRatio, setSplitRatio] = useState<number>(() =>
    readStoredMaterialSplitRatio(storageScope),
  );
  const [dragging, setDragging] = useState(false);

  const sectionRef = useRef<HTMLElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setArrangement(readStoredMaterialLayoutArrangement(storageScope));
    setSplitRatio(readStoredMaterialSplitRatio(storageScope));
  }, [storageScope]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const ratioKey = materialSplitRatioStorageKey(storageScope);
    const layoutKey = materialSplitLayoutStorageKey(storageScope);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        setSplitRatio(readStoredMaterialSplitRatio(storageScope));
        setArrangement(readStoredMaterialLayoutArrangement(storageScope));
        return;
      }
      if (event.key === ratioKey) {
        setSplitRatio(
          event.newValue !== null && event.newValue.trim() !== ''
            ? clampMaterialSplitRatio(Number(event.newValue))
            : readStoredMaterialSplitRatio(storageScope),
        );
      } else if (event.key === layoutKey) {
        setArrangement(
          event.newValue === 'split' || event.newValue === 'stack'
            ? event.newValue
            : readStoredMaterialLayoutArrangement(storageScope),
        );
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [storageScope]);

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
    const savedTop = readMaterialScrollPosition(seg.materialKey, storageScope);
    if (el.scrollTop !== savedTop) {
      el.scrollTop = savedTop;
    }
  }, [arrangement, seg.materialKey, storageScope]);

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
    const clamped = writeStoredMaterialSplitRatio(next, storageScope);
    setSplitRatio(clamped);
  };

  const applyArrangement = (next: MaterialLayoutArrangement) => {
    setArrangement(next);
    writeStoredMaterialLayoutArrangement(next, storageScope);
  };

  const beginResizeDrag = (startClientX: number) => {
    dragCleanupRef.current?.();
    const rect = sectionRef.current?.getBoundingClientRect();
    const measuredWidth = rect && rect.width > 0 ? rect.width : 0;
    const rectLeft = rect?.left ?? 0;
    setDragging(true);
    const stop = startSplitResizeDragSession({
      startClientX,
      startRatio: splitRatio,
      rectLeft,
      measuredWidth,
      onRatioChange: applySplitRatio,
      onFinish: () => {
        if (dragCleanupRef.current === stop) {
          dragCleanupRef.current = null;
        }
        setDragging(false);
      },
    });
    dragCleanupRef.current = stop;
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
          onScroll={(e) => rememberMaterialScrollPosition(seg.materialKey, e.currentTarget.scrollTop, storageScope)}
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
                key={matKey}
                matKey={matKey}
                item={publicItems.get(matKey)}
                matCtrl={materialInkControllers.get(matKey)}
                readOnly={readOnly}
                toolController={toolController}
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
            style={{ touchAction: 'none' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              beginResizeDrag(e.clientX);
            }}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 5 : 1;
              if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                applySplitRatio(splitRatio - step);
              } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                applySplitRatio(splitRatio + step);
              } else if (e.key === 'Home') {
                e.preventDefault();
                applySplitRatio(MATERIAL_SPLIT_MIN_PCT);
              } else if (e.key === 'End') {
                e.preventDefault();
                applySplitRatio(MATERIAL_SPLIT_MAX_PCT);
              }
            }}
            className={`max-lg:hidden flex min-h-11 w-5 touch-none cursor-col-resize select-none items-center justify-center self-stretch rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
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
