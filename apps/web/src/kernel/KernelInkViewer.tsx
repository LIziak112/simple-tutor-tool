/**
 * Read-Only Ink Snapshot & Dual-Portal Replay Viewer (`KernelInkViewer`)
 *
 * - Preserves `documentUrl`, `pngSize` (`width × height`, up to 4200px natural aspect ratio),
 *   and `strokeCount` in the `hasPng === true` snapshot branch (fixing K2).
 * - Opens `InkLightbox` with explicit `portal` (`student` | `teacher` | `personal`) for full-screen
 *   zoom and stroke-by-stroke `InkReplay` playback without cross-portal 401 errors.
 * - Uses `useInkCanvasSurface` on `StrokeReplayCanvas` for clamped Retina DPR (`<= 12MP`, `<= 4096`)
 *   and immediate GPU texture teardown (`canvas.width = canvas.height = 0`) on unmount.
 */
import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { Maximize2, PenLine, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  INK_SURFACE_LOGICAL_WIDTH,
  syncCanvasBackingSize,
  useInkCanvasSurface,
} from '@/features/ink/engine/use-ink-canvas-surface';
import { InkReplay } from '@/features/ink/replay/InkReplay';
import { type InkReplayModel, parseInkReplayData } from '@/features/ink/replay/model';
import { InkLightbox } from '@/features/teacher-grading/InkLightbox';
import type { InkReplayPortal } from '@/features/teacher-grading/teacher-attempt-queries';

const MAX_NATURAL_PAPER_HEIGHT = 4200;
const MIN_NATURAL_PAPER_HEIGHT = 400;

interface ParsedStrokePoint {
  readonly x: number;
  readonly y: number;
}

interface ParsedStroke {
  readonly color: string;
  readonly weight: number;
  readonly tool: 'pen' | 'highlighter';
  readonly points: readonly ParsedStrokePoint[];
}

interface PngDimensions {
  readonly width: number;
  readonly height: number;
}

type InkLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'snapshot';
      readonly url: string;
      readonly documentUrl: string;
      readonly pngSize?: PngDimensions | undefined;
      readonly strokeCount: number;
    }
  | {
      readonly kind: 'ready_strokes';
      readonly strokes: readonly ParsedStroke[];
      readonly itemCount: number;
      readonly logicalHeight: number;
      readonly documentUrl: string;
    }
  | {
      readonly kind: 'ready_scene';
      readonly itemCount: number;
      readonly model: InkReplayModel | null;
    };

export interface KernelInkViewerProps {
  readonly runId: RunId;
  readonly nodeId?: string;
  readonly artifactRef: { readonly driverId: string; readonly artifactId: string; readonly revision: number };
  readonly client: OwnClassKernelClient;
  readonly portal?: InkReplayPortal | undefined;
}

export function submittedInkLocator(
  url: string | undefined,
  runId: RunId,
  nodeId: string,
): KernelInkViewerProps['artifactRef'] | undefined {
  const match = /^\/api\/kernel\/artifacts\/ownclass\.ink\/([A-Za-z0-9_-]+)\/([1-9][0-9]*)\?(.+)$/.exec(url ?? '');
  const [, artifactId, version, scope] = match ?? [];
  if (!artifactId || !version || !scope) return;
  const revision = Number(version);
  const query = new URLSearchParams(scope);
  if (Number.isSafeInteger(revision) && query.get('runId') === runId && query.get('nodeId') === nodeId) {
    return { driverId: 'ownclass.ink', artifactId, revision };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildKernelArtifactDocumentUrl(
  driverId: string,
  artifactId: string,
  revision: number,
  runId: RunId,
  nodeId?: string,
): string {
  return `/api/kernel/artifacts/${encodeURIComponent(driverId)}/${encodeURIComponent(artifactId)}/${revision}?runId=${encodeURIComponent(runId)}${nodeId ? `&nodeId=${encodeURIComponent(nodeId)}` : ''}`;
}

function extractPngDimensions(rep: Record<string, unknown>): PngDimensions | undefined {
  const rawSize = rep['pngSize'];
  if (
    isPlainRecord(rawSize) &&
    typeof rawSize['width'] === 'number' &&
    rawSize['width'] > 0 &&
    typeof rawSize['height'] === 'number' &&
    rawSize['height'] > 0
  ) {
    return {
      width: Math.round(rawSize['width']),
      height: Math.min(MAX_NATURAL_PAPER_HEIGHT, Math.round(rawSize['height'])),
    };
  }
  if (
    typeof rep['width'] === 'number' &&
    rep['width'] > 0 &&
    typeof rep['height'] === 'number' &&
    rep['height'] > 0
  ) {
    return {
      width: Math.round(rep['width']),
      height: Math.min(MAX_NATURAL_PAPER_HEIGHT, Math.round(rep['height'])),
    };
  }
  return undefined;
}

function extractStrokeCount(rep: Record<string, unknown>): number {
  if (typeof rep['strokeCount'] === 'number' && Number.isFinite(rep['strokeCount']) && rep['strokeCount'] >= 0) {
    return Math.round(rep['strokeCount']);
  }
  if (rep['engine'] === 'atrament' && Array.isArray(rep['strokes'])) {
    return rep['strokes'].length;
  }
  if (rep['engine'] === 'excalidraw' && Array.isArray(rep['elements'])) {
    return rep['elements'].length;
  }
  return 0;
}

function parseInkRepresentation(raw: unknown, documentUrl: string): InkLoadState {
  if (!isPlainRecord(raw)) {
    return { kind: 'error', message: '无法解析手写笔迹记录格式。' };
  }
  const engine = raw['engine'];
  if (engine === 'atrament' && Array.isArray(raw['strokes'])) {
    const strokes: ParsedStroke[] = [];
    let maxY = 0;
    for (const s of raw['strokes']) {
      if (!isPlainRecord(s) || !Array.isArray(s['points'])) continue;
      const pts: ParsedStrokePoint[] = [];
      for (const p of s['points']) {
        if (isPlainRecord(p) && typeof p['x'] === 'number' && typeof p['y'] === 'number') {
          pts.push({ x: p['x'], y: p['y'] });
          if (p['y'] > maxY) maxY = p['y'];
        }
      }
      if (pts.length > 0) {
        strokes.push({
          color: typeof s['color'] === 'string' ? s['color'] : '#14171F',
          weight: typeof s['weight'] === 'number' ? s['weight'] : 2.5,
          tool: s['tool'] === 'highlighter' ? 'highlighter' : 'pen',
          points: pts,
        });
      }
    }
    const logicalHeight = Math.min(
      MAX_NATURAL_PAPER_HEIGHT,
      Math.max(MIN_NATURAL_PAPER_HEIGHT, Math.ceil(maxY + 48)),
    );
    return {
      kind: 'ready_strokes',
      strokes,
      itemCount: strokes.length,
      logicalHeight,
      documentUrl,
    };
  }
  if (engine === 'excalidraw' && Array.isArray(raw['elements'])) {
    const model = parseInkReplayData({
      version: 1,
      engine: 'excalidraw',
      data: {
        scene: {
          elements: raw['elements'],
          ...(isPlainRecord(raw['appState']) ? { appState: raw['appState'] } : {}),
        },
      },
    });
    return {
      kind: 'ready_scene',
      itemCount: raw['elements'].length,
      model,
    };
  }
  return { kind: 'error', message: '暂不支持的手写引擎格式。' };
}

function StrokeReplayCanvas({
  strokes,
  logicalHeight,
}: {
  readonly strokes: readonly ParsedStroke[];
  readonly logicalHeight: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visibleCount, setVisibleCount] = useState(strokes.length);

  useEffect(() => {
    setVisibleCount(strokes.length);
  }, [strokes]);

  const paintReplay = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    syncCanvasBackingSize(canvas, INK_SURFACE_LOGICAL_WIDTH, logicalHeight);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = canvas.width / INK_SURFACE_LOGICAL_WIDTH;
    const scaleY = canvas.height / Math.max(1, logicalHeight);

    for (let i = 0; i < Math.min(visibleCount, strokes.length); i++) {
      const s = strokes[i]!;
      if (s.points.length === 0) continue;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.weight * scaleX;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = s.tool === 'highlighter' ? 0.35 : 1;
      ctx.beginPath();
      const first = s.points[0]!;
      ctx.moveTo(first.x * scaleX, first.y * scaleY);
      for (let j = 1; j < s.points.length; j++) {
        const pt = s.points[j]!;
        ctx.lineTo(pt.x * scaleX, pt.y * scaleY);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, [logicalHeight, strokes, visibleCount]);

  useInkCanvasSurface({
    canvasRef,
    onRepaint: paintReplay,
  });

  useEffect(() => {
    paintReplay();
  }, [paintReplay]);

  return (
    <div className="space-y-2">
      <div
        className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
        style={{
          aspectRatio: `1000 / ${logicalHeight}`,
          backgroundImage: 'radial-gradient(rgba(15, 23, 42, 0.12) 1px, transparent 1px)',
          backgroundSize: '20px 20px',
        }}
      >
        <canvas
          ref={canvasRef}
          width={1000}
          height={Math.min(4096, logicalHeight)}
          className="block h-auto w-full"
        />
      </div>
      {strokes.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-card px-2.5 py-1.5 text-xs text-muted-foreground tabular-nums">
          <span>
            笔迹回放进度：{visibleCount} / {strokes.length} 笔
          </span>
          <input
            type="range"
            aria-label="笔迹回放进度"
            min={0}
            max={strokes.length}
            value={visibleCount}
            onChange={(e) => setVisibleCount(Number(e.target.value))}
            className="h-7 flex-1 accent-primary"
          />
          {visibleCount < strokes.length ? (
            <button
              type="button"
              onClick={() => setVisibleCount(strokes.length)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
            >
              <RotateCcw aria-hidden className="size-3" />
              全显
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function KernelInkViewer({
  runId,
  nodeId,
  artifactRef,
  client,
  portal = 'student',
}: KernelInkViewerProps) {
  const [state, setState] = useState<InkLoadState>({ kind: 'loading' });
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { driverId, artifactId, revision } = artifactRef;

  useEffect(() => {
    const ac = new AbortController();
    let snapshotUrl: string | undefined;
    setLightboxOpen(false);
    setState({ kind: 'loading' });
    const documentUrl = buildKernelArtifactDocumentUrl(driverId, artifactId, revision, runId, nodeId);

    void (async () => {
      try {
        const res = await client.renderArtifact(
          {
            driverId,
            artifactId,
            revision,
            runId,
            ...(nodeId ? { nodeId } : {}),
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        if (!res.ok) {
          setState({ kind: 'error', message: res.error.message });
        } else if (nodeId && isPlainRecord(res.value.representation) && res.value.representation.hasPng === true) {
          const rep = res.value.representation;
          const pngDocumentUrl =
            typeof rep['documentUrl'] === 'string' && rep['documentUrl'].length > 0
              ? rep['documentUrl']
              : documentUrl;
          const pngSize = extractPngDimensions(rep);
          const strokeCount = extractStrokeCount(rep);
          const png = await client.readInkSnapshot(runId, nodeId, { artifactId, revision }, ac.signal);
          if (ac.signal.aborted) return;
          snapshotUrl = URL.createObjectURL(png);
          setState({
            kind: 'snapshot',
            url: snapshotUrl,
            documentUrl: pngDocumentUrl,
            pngSize,
            strokeCount,
          });
        } else {
          setState(parseInkRepresentation(res.value.representation, documentUrl));
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : '加载手写数据异常。' });
      }
    })();
    return () => {
      ac.abort();
      if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
    };
  }, [driverId, artifactId, revision, client, runId, nodeId]);

  switch (state.kind) {
    case 'loading':
      return <div className="text-xs text-muted-foreground">正在加载手写回放…</div>;
    case 'error':
      return <div className="text-xs text-destructive">手写加载失败：{state.message}</div>;
    case 'snapshot': {
      const aspectStyle = state.pngSize
        ? { aspectRatio: `${state.pngSize.width} / ${state.pngSize.height}` }
        : undefined;
      return (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1 font-medium">
              <PenLine aria-hidden className="size-3.5" />
              手写作答快照
              {state.strokeCount > 0 ? <span>（{state.strokeCount} 笔）</span> : null}
            </span>
            <button
              ref={triggerRef}
              type="button"
              onClick={() => setLightboxOpen(true)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
            >
              <Maximize2 aria-hidden className="size-3.5" />
              <span>放大与逐笔回放</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            aria-label="点击放大查看手写作答与逐笔回放"
            className="block w-full cursor-zoom-in overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <img
              src={state.url}
              alt="已保存的手写作答"
              width={state.pngSize?.width}
              height={state.pngSize?.height}
              style={aspectStyle}
              className="block h-auto w-full"
            />
          </button>
          {lightboxOpen ? (
            <InkLightbox
              pngUrl={state.url}
              alt="已保存的手写作答"
              documentUrl={state.documentUrl}
              hasStrokes={state.strokeCount > 0}
              portal={portal}
              triggerRef={triggerRef}
              onClose={() => setLightboxOpen(false)}
            />
          ) : null}
        </div>
      );
    }
    case 'ready_strokes':
      return (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1 font-medium">
              <PenLine aria-hidden className="size-3.5" />
              手写演算原稿（{state.itemCount} 笔）
            </span>
            <span>第 {artifactRef.revision} 版</span>
          </div>
          <StrokeReplayCanvas strokes={state.strokes} logicalHeight={state.logicalHeight} />
        </div>
      );
    case 'ready_scene':
      return (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1 font-medium">
              <PenLine aria-hidden className="size-3.5" />
              图形作答记录（{state.itemCount} 个图形元素）
            </span>
            <span>第 {artifactRef.revision} 版</span>
          </div>
          {state.model && state.itemCount > 0 ? (
            <InkReplay data={state.model} layout="embed" />
          ) : (
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] px-3 py-2 text-xs text-neutral-700">
              图形作答记录（{state.itemCount} 个图形元素 · 第 {artifactRef.revision} 版）
            </div>
          )}
        </div>
      );
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}
