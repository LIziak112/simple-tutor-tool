/**
 * Shared reading material 42% / 58% split section and MaterialInkController lifecycle
 * for KernelAttemptWorkspace.
 *
 * Uses explicit renderQuestionCard composition instead of tunneling workspace-wide prop bags,
 * and preserves zero transform / filter / backdrop-filter / contain on handwriting canvas ancestors.
 */
import type { ActorOpaqueId, NamespaceId, PrincipalId, RunId } from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { type ReactNode, useEffect, useMemo } from 'react';
import { BlockHost } from './BlockHost.js';
import { getBrowserOfflineStore } from './indexeddb-offline-adapter.js';
import {
  KernelMaterialInkFrame,
  KernelMaterialInkOverlay,
  KernelMaterialInkToolbar,
  MaterialInkController,
} from './KernelMaterialInkPanel.js';
import { SHARED_BLOCK_REGISTRY } from './KernelQuestionNodeCard.js';
import type { IndexedNode, NodeSegment, ToolPresetMode } from './kernel-attempt-formatters.js';

type PublicItem = RunBootstrapData['publicItems'][number];

export interface MaterialInkControllersParams {
  readonly runId: RunId;
  readonly namespaceId: NamespaceId | undefined;
  readonly principalId: PrincipalId | undefined;
  readonly learnerOpaqueId: ActorOpaqueId | undefined;
  readonly originErasureSeq: number | undefined;
  readonly readOnly: boolean;
  readonly nodes: PublicRunSpec['nodes'];
  readonly onResetActiveCapture: () => void;
}

function resolveMaterialControllerScope(p: MaterialInkControllersParams) {
  if (!p.namespaceId || !p.principalId || !p.learnerOpaqueId || p.originErasureSeq === undefined) return null;
  return {
    namespaceId: p.namespaceId,
    principalId: p.principalId,
    origin: { runId: p.runId, learnerOpaqueId: p.learnerOpaqueId, originErasureSeq: p.originErasureSeq },
  };
}

function createMaterialControllerMap(p: MaterialInkControllersParams): Map<string, MaterialInkController> {
  const map = new Map<string, MaterialInkController>();
  const scope = resolveMaterialControllerScope(p);
  const offlineStore = scope && p.nodes.some((n) => n.materialRefs.length > 0) ? getBrowserOfflineStore() : null;
  if (!scope || !offlineStore) return map;

  for (const node of p.nodes) {
    for (const ref of node.materialRefs) {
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
  const controllers = useMemo(
    () => createMaterialControllerMap(p),
    [p.namespaceId, p.principalId, p.learnerOpaqueId, p.originErasureSeq, p.readOnly, p.runId, p.nodes]
  );

  useEffect(() => {
    p.onResetActiveCapture();
    for (const controller of controllers.values()) void controller.hydrate();
    return () => {
      for (const controller of controllers.values()) controller.dispose();
    };
  }, [controllers]);

  return controllers;
}

function KernelMaterialItemBlock({
  matKey, item, matCtrl, readOnly, toolMode, activeCaptureKey, onToggleCapture,
}: {
  readonly matKey: string; readonly item: PublicItem | undefined; readonly matCtrl: MaterialInkController | undefined;
  readonly readOnly: boolean; readonly toolMode: ToolPresetMode; readonly activeCaptureKey: string | null;
  readonly onToggleCapture: (key: string) => void;
}) {
  if (!item) return null;
  const material = SHARED_BLOCK_REGISTRY.render({ item, mode: readOnly ? 'readonly' : 'interactive' });
  if (!matCtrl) return <BlockHost itemId={item.itemId} itemVersion={item.version}>{material}</BlockHost>;
  const captureActive = !readOnly && toolMode !== 'hidden' && activeCaptureKey === matKey;
  return (
    <div className="space-y-2.5">
      <KernelMaterialInkToolbar
        controller={matCtrl} captureActive={captureActive} onToggleCapture={() => onToggleCapture(matKey)}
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
  seg, publicItems, readOnly, toolMode, materialInkControllers, activeMaterialCaptureKey, onToggleMaterialCapture, renderQuestionCard,
}: {
  readonly seg: NodeSegment;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly readOnly: boolean;
  readonly toolMode: ToolPresetMode;
  readonly materialInkControllers: ReadonlyMap<string, MaterialInkController>;
  readonly activeMaterialCaptureKey: string | null;
  readonly onToggleMaterialCapture: (matKey: string) => void;
  readonly renderQuestionCard: (entry: IndexedNode, inMaterialSplit: boolean) => ReactNode;
}) {
  if (seg.materialRefs.length === 0) {
    const solo = seg.items[0];
    return solo ? <>{renderQuestionCard(solo, false)}</> : null;
  }
  const rangeLabel = formatMaterialRangeLabel(seg);
  return (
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
              readOnly={readOnly} toolMode={toolMode} activeCaptureKey={activeMaterialCaptureKey} onToggleCapture={onToggleMaterialCapture}
            />
          );
        })}
      </aside>
      <div className="min-w-0 space-y-5">
        {seg.items.map((entry) => renderQuestionCard(entry, true))}
      </div>
    </section>
  );
}
