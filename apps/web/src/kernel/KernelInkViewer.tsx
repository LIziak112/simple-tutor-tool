/**
 * Decoupled Read-Only Ink Replay Viewer (`KernelInkViewer`)
 *
 * Fetches frozen `ownclass.ink` artifacts via `OwnClassKernelClient.renderArtifact`
 * and renders stroke playback directly on an isolated HTML5 Canvas with ZERO dependency
 * on legacy `features/ink/*` (`atrament` / `excalidraw`).
 * Uses `--paper-surface` (`#F1EFE9`) de-glare warm paper background across all themes.
 */
import type { ArtifactRef, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { PenLine, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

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

type InkLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready_strokes'; readonly strokes: readonly ParsedStroke[]; readonly itemCount: number }
  | { readonly kind: 'ready_scene'; readonly itemCount: number };

export interface KernelInkViewerProps {
  readonly runId: RunId;
  readonly artifactRef: ArtifactRef;
  readonly client: OwnClassKernelClient;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseInkRepresentation(raw: unknown): InkLoadState {
  if (!isPlainRecord(raw)) {
    return { kind: 'error', message: '无效的手写产物响应格式。' };
  }
  const engine = raw['engine'];
  if (engine === 'atrament' && Array.isArray(raw['strokes'])) {
    const strokes: ParsedStroke[] = [];
    for (const s of raw['strokes']) {
      if (!isPlainRecord(s) || !Array.isArray(s['points'])) continue;
      const pts: ParsedStrokePoint[] = [];
      for (const p of s['points']) {
        if (isPlainRecord(p) && typeof p['x'] === 'number' && typeof p['y'] === 'number') {
          pts.push({ x: p['x'], y: p['y'] });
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
    return { kind: 'ready_strokes', strokes, itemCount: strokes.length };
  }
  if (engine === 'excalidraw' && Array.isArray(raw['elements'])) {
    return { kind: 'ready_scene', itemCount: raw['elements'].length };
  }
  return { kind: 'error', message: '暂不支持的手写引擎格式。' };
}

function StrokeReplayCanvas({ strokes }: { readonly strokes: readonly ParsedStroke[] }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visibleCount, setVisibleCount] = useState(strokes.length);

  useEffect(() => {
    setVisibleCount(strokes.length);
  }, [strokes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = canvas.width / 1000;
    const scaleY = canvas.height / 400;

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
  }, [strokes, visibleCount]);

  return (
    <div className="space-y-2">
      <div
        className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
        style={{
          backgroundImage: 'radial-gradient(rgba(15, 23, 42, 0.12) 1px, transparent 1px)',
          backgroundSize: '20px 20px',
        }}
      >
        <canvas
          ref={canvasRef}
          width={1000}
          height={400}
          className="block h-52 w-full"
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

export function KernelInkViewer({ runId, artifactRef, client }: KernelInkViewerProps) {
  const [state, setState] = useState<InkLoadState>({ kind: 'loading' });

  useEffect(() => {
    const ac = new AbortController();
    setState({ kind: 'loading' });
    void (async () => {
      try {
        const res = await client.renderArtifact(
          {
            driverId: artifactRef.driverId,
            artifactId: artifactRef.artifactId,
            revision: artifactRef.revision,
            runId,
          },
          ac.signal
        );
        if (ac.signal.aborted) return;
        if (!res.ok) {
          setState({ kind: 'error', message: res.error.message });
        } else {
          setState(parseInkRepresentation(res.value.representation));
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : '加载手写数据异常。' });
      }
    })();
    return () => ac.abort();
  }, [artifactRef.artifactId, artifactRef.driverId, artifactRef.revision, client, runId]);

  switch (state.kind) {
    case 'loading':
      return <div className="text-xs text-muted-foreground">正在加载手写回放…</div>;
    case 'error':
      return <div className="text-xs text-destructive">手写加载失败：{state.message}</div>;
    case 'ready_strokes':
      return (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1 font-medium">
              <PenLine aria-hidden className="size-3.5" />
              手写演算原稿（{state.itemCount} 笔）
            </span>
            <span className="font-mono">rev {artifactRef.revision}</span>
          </div>
          <StrokeReplayCanvas strokes={state.strokes} />
        </div>
      );
    case 'ready_scene':
      return (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] px-3 py-2 text-xs text-neutral-700">
          图形画板产物（{state.itemCount} 个图形元素 · rev {artifactRef.revision}）
        </div>
      );
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}
