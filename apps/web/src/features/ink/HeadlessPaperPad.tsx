import type { NoteBackground, QuestionProcessFinish } from "@tutor/contract";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type EvidenceStroke,
  KernelEvidenceCanvas,
} from "./components/ink-evidence-canvas";
import type {
  InkChangeReason,
  InkDoc,
  InkEngine,
} from "./engine/ink-engine";
import { createInkKitPaperAdapter, type InkKitPaperAdapter } from "./ink-kit-paper-bridge";
import { useInkProfileSelection } from "./ink-profile-store";
import {
  getSessionInputPreference,
  onSessionInputPreferenceChange,
} from "./input-preference";

export const MAX_PAPER_HEIGHT_LOGICAL = 4000;
export const DEFAULT_PAPER_HEIGHT_LOGICAL = 600;
export const DEFAULT_GROW_TRIGGER_LOGICAL = 120;
export const DEFAULT_GROW_STEP_LOGICAL = 400;

/** 当新增笔画接近纸底时，按步长平滑扩展逻辑纸高（上限 4000）。 */
export function computeAutoGrownLogicalHeight(
  doc: InkDoc,
  currentLogicalHeight: number,
  maxLogicalHeight = MAX_PAPER_HEIGHT_LOGICAL,
  triggerLogical = DEFAULT_GROW_TRIGGER_LOGICAL,
  stepLogical = DEFAULT_GROW_STEP_LOGICAL,
): number {
  const clampedCurrent = Math.min(
    maxLogicalHeight,
    Math.max(200, Math.round(currentLogicalHeight)),
  );
  if (doc.engine !== "atrament" || clampedCurrent >= maxLogicalHeight) {
    return clampedCurrent;
  }
  const last = doc.data.strokes.at(-1);
  if (!last || last.points.length === 0) return clampedCurrent;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of last.points) {
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(maxY) || maxY < clampedCurrent - triggerLogical) {
    return clampedCurrent;
  }
  const expanded = Math.max(
    clampedCurrent + stepLogical,
    Math.ceil(maxY + stepLogical),
  );
  return Math.min(maxLogicalHeight, expanded);
}

export function supportsCanvas2d(): boolean {
  if (
    typeof document === "undefined" ||
    typeof CanvasRenderingContext2D === "undefined"
  ) {
    return false;
  }
  const probe = document.createElement("canvas");
  try {
    return probe.getContext("2d") instanceof CanvasRenderingContext2D;
  } catch {
    return false;
  } finally {
    probe.width = 0;
    probe.height = 0;
  }
}

function paperFallbackSurfaceStyle(
  background: NoteBackground,
  logicalHeight: number,
) {
  return {
    aspectRatio: `1000/${logicalHeight}`,
    backgroundColor: "var(--paper-surface, #F1EFE9)",
    backgroundImage:
      background === "white"
        ? "none"
        : background === "line"
          ? "linear-gradient(to bottom, rgba(28, 27, 26, 0.12) 1px, transparent 1px)"
          : "linear-gradient(to bottom, rgba(28, 27, 26, 0.1) 1px, transparent 1px), linear-gradient(to right, rgba(28, 27, 26, 0.1) 1px, transparent 1px)",
    backgroundSize: `4% ${(4000 / Math.max(200, logicalHeight)).toFixed(3)}%`,
  };
}

function useReducerCounter(): [number, () => void] {
  const [n, setN] = useState(0);
  const bump = useCallback(() => setN((v) => v + 1), []);
  return [n, bump];
}

/**
 * 无 Canvas 2D 上下文环境（如虚拟 DOM 测试）下的同契约矢量手写面，
 * 与 `InkKitPaperPad` 共用 `@ownclass/ink-kit` (`InkCanvasEngine`) 状态与墓碑预算。
 */
export function HeadlessPaperPad({
  label,
  initial,
  engineRef,
  inputEnabled,
  allowFingerWriting,
  background,
  logicalHeight,
  maxDeletedPoints,
  onEngineRebuild,
  onDocChange,
}: {
  readonly label: string;
  readonly initial?: InkDoc | undefined;
  readonly engineRef: React.RefObject<InkEngine | null>;
  readonly inputEnabled: boolean;
  readonly allowFingerWriting: boolean;
  readonly background: NoteBackground;
  readonly logicalHeight: number;
  readonly maxDeletedPoints?: number | undefined;
  readonly onEngineRebuild?: (() => void) | undefined;
  readonly onDocChange: (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => void;
}) {
  const profile = useInkProfileSelection();
  const sessionPref = useSyncExternalStore(
    onSessionInputPreferenceChange,
    getSessionInputPreference,
    () => "pen" as const,
  );
  const [, forceRender] = useReducerCounter();
  const onDocChangeRef = useRef(onDocChange);
  onDocChangeRef.current = onDocChange;

  const adapterRef = useRef<InkKitPaperAdapter | null>(null);
  const gestureCounterRef = useRef(1);

  if (adapterRef.current === null) {
    adapterRef.current = createInkKitPaperAdapter({
      initial,
      maxDeletedPoints,
      allowTouchDraw:
        profile.config.inputMode === "finger" ||
        (allowFingerWriting && sessionPref === "finger"),
      initialColor: profile.config.color,
      initialSize: profile.config.size,
      initialInputMode: profile.config.inputMode,
      onChange: (doc, reason, finish) => {
        onDocChangeRef.current(doc, reason, finish);
      },
      onVisualUpdate: forceRender,
    });
  }
  const adapter = adapterRef.current;

  const allowTouchDraw =
    profile.config.inputMode === "finger" ||
    (allowFingerWriting && sessionPref === "finger");

  useEffect(() => {
    adapter.imperativeEngine.setInputEnabled?.(inputEnabled);
  }, [adapter, inputEnabled]);

  useEffect(() => {
    adapter.syncAllowTouchDraw(allowTouchDraw);
  }, [adapter, allowTouchDraw]);

  const onEngineRebuildRef = useRef(onEngineRebuild);
  onEngineRebuildRef.current = onEngineRebuild;

  useEffect(() => {
    engineRef.current = adapter.imperativeEngine;
    onEngineRebuildRef.current?.();
    return () => {
      if (engineRef.current === adapter.imperativeEngine) {
        engineRef.current = null;
      }
    };
  }, [adapter, engineRef]);

  const toolbar = adapter.kitEngine.getToolbar();
  const currentDoc = adapter.imperativeEngine.getData();
  const visibleStrokes =
    currentDoc.engine === "atrament" ? currentDoc.data.strokes : [];

  const handleStroke = (gesture: EvidenceStroke) => {
    if (!inputEnabled || adapter.isScrollTool() || gesture.points.length === 0) {
      return;
    }
    const pointerId = gestureCounterRef.current++;
    const first = gesture.points[0]!;
    const accepted = adapter.recordPointerSampleDown({
      pointerId,
      pointerType: "pen",
      x: first.x,
      y: first.y,
      pressure: first.p ?? 0.5,
      timestampMs: first.t ?? 0,
    });
    if (!accepted) return;
    for (let i = 1; i < gesture.points.length; i++) {
      const pt = gesture.points[i]!;
      adapter.recordPointerSampleMove({
        pointerId,
        pointerType: "pen",
        x: pt.x,
        y: pt.y,
        pressure: pt.p ?? 0.5,
        timestampMs: pt.t ?? i * 16,
      });
    }
    adapter.finishPointerSample(pointerId, "up");
  };

  return (
    <div
      data-slot="ink-pad-canvas"
      data-ink-engine="ink-kit"
      data-paper-background={background}
      className="relative w-full overflow-hidden rounded-xl border border-[var(--border-control)]"
      style={paperFallbackSurfaceStyle(background, logicalHeight)}
    >
      <KernelEvidenceCanvas
        width={1000}
        height={logicalHeight}
        strokes={visibleStrokes}
        label={label}
        tool={toolbar.activeTool === "highlighter" ? "highlighter" : "pen"}
        color={toolbar.color}
        weight={toolbar.width}
        allowTouchDraw={adapter.kitEngine.getAllowTouchDraw()}
        className="block h-full w-full"
        onStroke={inputEnabled ? handleStroke : undefined}
      />
    </div>
  );
}
