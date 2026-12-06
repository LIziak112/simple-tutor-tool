/**
 * Shared reading material 42% / 58% split section, inline lesson lecture slice flow,
 * and MaterialInkController lifecycle for KernelAttemptWorkspace.
 *
 * Uses explicit renderQuestionCard composition instead of tunneling workspace-wide prop bags,
 * and preserves zero transform / filter / backdrop-filter / contain on handwriting canvas ancestors.
 */
import type { ActorOpaqueId, NamespaceId, PrincipalId, RunId } from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData, ToolActivationController } from '@ownclass/web-sdk';
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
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
  type ToolPresetMode,
} from './kernel-attempt-formatters.js';
import { useKernelInkPreferences } from './use-kernel-ink-preferences.js';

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
            className={`${inSplitColumn ? 'w-full' : 'mx-auto w-full max-w-[880px]'} rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-[15px] leading-[1.8] text-card-foreground shadow-[var(--card-shadow)] sm:p-6`}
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
  matKey, item, matCtrl, readOnly, toolMode, toolController,
}: {
  readonly matKey: string; readonly item: PublicItem | undefined; readonly matCtrl: MaterialInkController | undefined;
  readonly readOnly: boolean; readonly toolMode: ToolPresetMode; readonly toolController: ToolActivationController;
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
  const captureActive = !readOnly && toolMode !== 'hidden' && toolController.isActive(scopeKey, 'ownclass.material_ink');
  return (
    <div className="space-y-2.5">
      <KernelMaterialInkToolbar
        controller={matCtrl} captureActive={captureActive}
        onToggleCapture={() => toolController.toggle(scopeKey, 'ownclass.material_ink')}
        readOnly={readOnly} hidden={!readOnly && toolMode === 'hidden'}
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

export function KernelMaterialSegmentSection({
  seg, publicItems, readOnly, toolMode, materialInkControllers, toolController, renderQuestionCard,
}: {
  readonly seg: NodeSegment;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly readOnly: boolean;
  readonly toolMode: ToolPresetMode;
  readonly materialInkControllers: ReadonlyMap<string, MaterialInkController>;
  readonly toolController: ToolActivationController;
  readonly renderQuestionCard: (entry: IndexedNode, inMaterialSplit: boolean) => ReactNode;
}) {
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

  return (
    <>
      <LessonLectureSliceList refs={firstPartition.beforeLectures} publicItems={publicItems} readOnly={readOnly} position="before" />
      <section className="space-y-4 lg:grid lg:grid-cols-[42fr_58fr] lg:items-start lg:gap-6 lg:space-y-0">
        <aside
          aria-label={rangeLabel}
          className="min-w-0 space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-sm leading-[1.75] shadow-[var(--card-shadow)] lg:sticky lg:top-18 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5">
            <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-semibold text-foreground">阅读材料</span>
            {seg.items.length > 1 ? <span className="text-xs text-muted-foreground tabular-nums">{rangeLabel}</span> : null}
          </div>
          {seg.materialRefs.map((mref) => {
            const matKey = `${mref.itemId}@${mref.version}`;
            return (
              <KernelMaterialItemBlock
                key={matKey} matKey={matKey} item={publicItems.get(matKey)} matCtrl={materialInkControllers.get(matKey)}
                readOnly={readOnly} toolMode={toolMode} toolController={toolController}
              />
            );
          })}
        </aside>
        <div className="min-w-0 space-y-5">
          {seg.items.map((entry, itemIdx) => {
            const part = partitionNodeMaterialRefs(entry.nodeSpec.materialRefs, publicItems);
            return (
              <Fragment key={entry.nodeSpec.nodeId}>
                {itemIdx > 0 ? (
                  <LessonLectureSliceList refs={part.beforeLectures} publicItems={publicItems} readOnly={readOnly} position="before" inSplitColumn />
                ) : null}
                {renderQuestionCard(entry, true)}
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
