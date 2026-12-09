/**
 * 笔迹回放组件（T3.3，D12）：把 parseInkReplayData 收窄出的模型按时间轴重演。
 *
 * 分层（jsdom 无法测真实 canvas，故逻辑纯函数化 + 绘制薄层可替换）：
 * - 画面 = frameAt(data, tMs)（model.ts 纯函数，本组件只负责照着画）；
 * - 调度 = requestAnimationFrame 驱动 advancePlayhead（倍速只影响这里）；
 * - atrament 绘制 = draw.ts 复用引擎层 replayAtramentStroke；
 * - excalidraw 绘制 = ExcalidrawReplay 复用库的 restore + updateScene。
 *
 * 控制条：播放/暂停、上一笔/下一笔单步跳转、进度条拖动、1×/2×/4× 倍速、
 * 当前时刻/总时长；触控目标均 ≥44px。
 */

import { cn } from "cn";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  type AtramentReplayCanvas,
  createAtramentReplayCanvas,
} from "./draw.ts";
import { ExcalidrawReplay } from "./ExcalidrawReplay.tsx";
import {
  advancePlayhead,
  formatReplayTime,
  frameAt,
  type InkReplayModel,
  REPLAY_SPEEDS,
  type ReplaySpeed,
} from "./model.ts";
import { createOrderedReplay } from "./ordered-replay.ts";

const STEP_EPSILON_MS = 0.5;

/**
 * @param data parseInkReplayData 的产物（null 时调用方走「无回放数据」降级，不进本组件）
 * @param layout embed=卡片内嵌（atrament 按内容纵横比、excalidraw 固定高度）；
 *   fill=放大层填充（占满可用区域）
 */
export function InkReplay({
  data,
  className,
  layout = "embed",
  showEraserToggle = false,
}: {
  data: InkReplayModel;
  className?: string;
  layout?: "embed" | "fill";
  /** 显示「看擦改」开关（教师端回放传 true；学生侧不传） */
  showEraserToggle?: boolean;
}) {
  const [timeMs, setTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [showDeleted, setShowDeleted] = useState(false);
  /** 时间轴刻度的镜像（rAF 循环闭包里读最新值，避免过期闭包） */
  const timeRef = useRef(0);
  /** atrament 画布句柄（excalidraw 分支或无 2D 上下文环境为 null） */
  const canvasRef = useRef<AtramentReplayCanvas | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  const durationMs = data.durationMs;
  const empty = durationMs <= 0;

  // 换数据重置回起点（渲染期状态调整模式：数据引用变化即重置，含暂停）
  const [dataKey, setDataKey] = useState(data);
  if (dataKey !== data) {
    setDataKey(data);
    timeRef.current = 0;
    setTimeMs(0);
    setPlaying(false);
  }

  // 每条笔画（或图形元素）刚好完整呈现的结束时刻表，供「上一笔 / 下一笔」精准步进
  const strokeEndTimes = useMemo(() => {
    const rawEnds =
      data.engine === "atrament"
        ? data.slots.map(
            (slot) =>
              slot.startMs +
              (slot.pointTimesMs[slot.pointTimesMs.length - 1] ?? 0),
          )
        : data.slots.map((slot, idx) =>
            idx + 1 < data.slots.length
              ? Math.max(slot.startMs, slot.endMs - 1)
              : slot.endMs,
          );
    return [
      ...new Set(rawEnds.map((t) => Math.min(Math.max(t, 0), durationMs))),
    ].sort((a, b) => a - b);
  }, [data, durationMs]);

  // 播放循环：rAF 驱动，倍速只作用于「真实流逝时长 × speed」这一步
  useEffect(() => {
    if (!playing || empty) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number): void => {
      const next = advancePlayhead(
        timeRef.current,
        now - last,
        speed,
        durationMs,
      );
      last = now;
      timeRef.current = next.timeMs;
      setTimeMs(next.timeMs);
      if (next.ended) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, durationMs, empty]);

  const drawOrdered = useMemo(
    () =>
      data.engine === "atrament" && !showDeleted
        ? createOrderedReplay(data)
        : null,
    [data, showDeleted],
  );
  const frame = useMemo(
    () => (drawOrdered === null ? frameAt(data, timeMs) : null),
    [data, timeMs, drawOrdered],
  );

  // 换一份矢量时重建画布；在无 Canvas 2D 上下文环境（如 jsdom）安全跳过底层绘制句柄以免阻断时间轴交互。
  useEffect(() => {
    if (data.engine !== "atrament") return;
    const host = hostRef.current;
    if (!host) return;
    let handle: AtramentReplayCanvas | null = null;
    try {
      handle = createAtramentReplayCanvas(host);
      canvasRef.current = handle;
    } catch {
      canvasRef.current = null;
    }
    return () => {
      handle?.destroy();
      canvasRef.current = null;
    };
  }, [data]);

  useEffect(() => {
    if (data.engine !== "atrament") return;
    const handle = canvasRef.current;
    if (!handle) return;
    if (drawOrdered !== null) {
      drawOrdered(handle, timeMs);
      return;
    }
    if (frame?.engine !== "atrament") return;
    handle.drawFrame(data.strokes, frame.visiblePoints);
    if (showDeleted && handle.drawDeleted) {
      handle.drawDeleted(data.deletedSlots, timeMs);
    }
  }, [data, frame, showDeleted, timeMs, drawOrdered]);

  function seek(next: number): void {
    const clamped = Math.min(Math.max(next, 0), durationMs);
    timeRef.current = clamped;
    setTimeMs(clamped);
  }

  function togglePlay(): void {
    if (empty) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    // 播放到底后再按播放 → 从头重演
    if (timeRef.current >= durationMs) seek(0);
    setPlaying(true);
  }

  function stepPrevStroke(): void {
    if (empty) return;
    setPlaying(false);
    const current = timeRef.current;
    let target = 0;
    for (const endMs of strokeEndTimes) {
      if (endMs < current - STEP_EPSILON_MS) {
        target = endMs;
      } else {
        break;
      }
    }
    seek(target);
  }

  function stepNextStroke(): void {
    if (empty) return;
    setPlaying(false);
    const current = timeRef.current;
    const nextEnd = strokeEndTimes.find(
      (endMs) => endMs > current + STEP_EPSILON_MS,
    );
    seek(nextEnd ?? durationMs);
  }

  const canStepPrev = !empty && timeMs > STEP_EPSILON_MS;
  const canStepNext = !empty && timeMs < durationMs - STEP_EPSILON_MS;

  // atrament 画布纵横比（内容 maxY 近似，见 model.ts contentHeight）
  const aspectStyle =
    data.engine === "atrament"
      ? { aspectRatio: `1000 / ${data.contentHeight}` }
      : undefined;

  return (
    <fieldset
      data-slot="ink-replay"
      aria-label="笔迹回放"
      className={cn(
        "m-0 flex min-w-0 flex-col gap-2.5 border-0 p-0",
        layout === "fill" && "h-full min-h-0",
        className,
      )}
    >
      {/* 画面区：护眼去眩光浅纸底 --paper-surface (#F1EFE9) */}
      {data.engine === "atrament" ? (
        layout === "fill" ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <div
              className="relative mx-auto h-full w-auto max-w-full overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
              style={aspectStyle}
            >
              <div ref={hostRef} className="absolute inset-0" />
              {empty && <EmptyNote />}
            </div>
          </div>
        ) : (
          <div
            className="relative w-full overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
            style={aspectStyle}
          >
            <div ref={hostRef} className="absolute inset-0" />
            {empty && <EmptyNote />}
          </div>
        )
      ) : (
        <div className="min-h-0 flex-1">
          <ExcalidrawReplay
            elements={data.elements}
            visibleElements={
              frame?.engine === "excalidraw" ? frame.visibleElements : 0
            }
            {...(layout === "embed"
              ? { className: "h-80 w-full sm:h-96" }
              : {})}
          />
        </div>
      )}

      {/* 长停顿标记（real 口径；显示等待已压缩到上限，此处如实标注实际时长） */}
      {data.engine === "atrament" && data.pauses.length > 0 ? (
        <ul
          aria-label="长停顿标记"
          className="m-0 flex list-none flex-wrap gap-1.5 p-0 text-xs text-muted-foreground"
        >
          {data.pauses.map((pause) => (
            <li
              key={`${pause.atMs}-${pause.realMs}`}
              className="rounded-md border border-[var(--border-hairline)] bg-muted/50 px-2 py-0.5 tabular-nums"
              title={`进度 ${formatReplayTime(pause.atMs)} 处停顿`}
            >
              此处停顿 {Math.round(pause.realMs / 1000)} 秒
            </li>
          ))}
        </ul>
      ) : null}

      {/* 控制条（触控目标均 ≥44×44px） */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-card px-2.5 py-1.5">
        <Button
          type="button"
          variant={playing ? "secondary" : "default"}
          className="min-h-11 min-w-15 px-3"
          disabled={empty}
          onClick={togglePlay}
        >
          {playing ? (
            <Pause aria-hidden className="size-4" />
          ) : (
            <Play aria-hidden className="size-4" />
          )}
          {playing ? "暂停" : "播放"}
        </Button>
        <div className="flex items-center gap-1" role="group" aria-label="单步步进">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 min-w-11 px-2.5 text-xs"
            disabled={!canStepPrev}
            onClick={stepPrevStroke}
          >
            <ChevronLeft aria-hidden className="size-4" />
            上一笔
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 min-w-11 px-2.5 text-xs"
            disabled={!canStepNext}
            onClick={stepNextStroke}
          >
            下一笔
            <ChevronRight aria-hidden className="size-4" />
          </Button>
        </div>
        <input
          type="range"
          aria-label="回放进度"
          min={0}
          max={durationMs}
          step={50}
          value={timeMs}
          disabled={empty}
          onChange={(e) => seek(Number(e.currentTarget.value))}
          className="h-9 max-md:h-11 pointer-coarse:h-11 min-w-36 flex-1 accent-primary"
        />
        <fieldset
          aria-label="倍速"
          className="m-0 flex items-center gap-1 border-0 p-0"
        >
          {REPLAY_SPEEDS.map((option) => (
            <Button
              key={option}
              type="button"
              variant={speed === option ? "secondary" : "outline"}
              aria-pressed={speed === option}
              className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 px-2.5 tabular-nums"
              disabled={empty}
              onClick={() => setSpeed(option)}
            >
              {option}×
            </Button>
          ))}
        </fieldset>
        {showEraserToggle === true &&
        data.engine === "atrament" &&
        data.deletedSlots.length > 0 ? (
          <Button
            type="button"
            variant={showDeleted ? "secondary" : "outline"}
            aria-pressed={showDeleted}
            className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 px-2.5"
            onClick={() => setShowDeleted((v) => !v)}
          >
            看擦改
          </Button>
        ) : null}
        <p className="flex items-center px-1 font-mono text-xs tabular-nums text-muted-foreground">
          {formatReplayTime(timeMs)} / {formatReplayTime(durationMs)}
        </p>
      </div>
    </fieldset>
  );
}

/** 空数据时的画面占位（有效文档但无笔画，如「有笔迹记录但无笔画」） */
function EmptyNote() {
  return (
    <p className="absolute inset-0 flex items-center justify-center px-3 text-center text-sm text-neutral-600">
      无笔画可回放
    </p>
  );
}
