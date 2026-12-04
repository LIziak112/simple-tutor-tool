import type { InkProfileConfig } from "@tutor/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { createAtramentSurface } from "@/features/ink/engine/atrament-adapter";
import { InkStore } from "@/features/ink/engine/history";
import type { ToolAwareSurface } from "@/features/ink/engine/surface";
import { createFeelSurface } from "@/features/ink/lab/feel-surface";
import { PaperPresentation } from "@/features/ink/PaperPresentation";

/**
 * 命令式笔感试写画布（严禁在外层与祖先容器挂载任何 `transform` / `filter` / `backdrop-filter` / `contain` 样式，
 * 确保 `PaperPresentation` 全屏试写 `fixed inset-0` 坐标系与指针采样零偏移）。
 */
export function InkFeelTrialPaper({
  config,
}: {
  readonly config: InkProfileConfig;
}) {
  const host = useRef<HTMLDivElement>(null);
  const store = useRef(new InkStore());
  const surface = useRef<ToolAwareSurface | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [history, setHistory] = useState({ undo: false, redo: false });
  const [tool, setTool] = useState<"pen" | "eraser">("pen");

  const update = useCallback(
    () =>
      setHistory({
        undo: surface.current?.canUndo() ?? false,
        redo: surface.current?.canRedo() ?? false,
      }),
    [],
  );

  useEffect(() => {
    if (!host.current) return;
    const active =
      config.renderer === "freehand"
        ? createFeelSurface(config, { store: store.current })
        : createAtramentSurface({
            store: store.current,
            smoothing: config.smoothing,
            inputMode: config.inputMode,
          });
    surface.current = active;
    active.mount(host.current);
    active.setInputMode?.(config.inputMode);
    active.setTool({ type: "pen", color: config.color, size: config.size });
    setTool("pen");
    update();
    const off = active.onChange(update);
    return () => {
      active.finish?.();
      off();
      active.destroy();
      surface.current = null;
    };
  }, [config, update]);

  return (
    <section
      aria-label="试写"
      className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]"
    >
      <PaperPresentation
        fullscreen={fullscreen}
        label="全屏试写"
        heading="试写手感"
        onClose={() => {
          surface.current?.finish?.();
          setFullscreen(false);
        }}
      >
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              className="min-h-9 min-w-12"
              variant={tool === "pen" ? "default" : "outline"}
              onClick={() => {
                surface.current?.setTool({
                  type: "pen",
                  color: config.color,
                  size: config.size,
                });
                setTool("pen");
              }}
            >
              笔
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant={tool === "eraser" ? "default" : "outline"}
              onClick={() => {
                surface.current?.setTool({ type: "eraser" });
                setTool("eraser");
              }}
            >
              整笔橡皮
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant="outline"
              disabled={!history.undo}
              onClick={() => surface.current?.undo()}
            >
              撤销
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant="outline"
              disabled={!history.redo}
              onClick={() => surface.current?.redo()}
            >
              重做
            </Button>
            <Button
              size="sm"
              className="min-h-9"
              variant="outline"
              onClick={() => surface.current?.clear()}
            >
              清空试写
            </Button>
            {!fullscreen && (
              <Button
                size="sm"
                className="min-h-9 sm:ml-auto"
                variant="outline"
                onClick={() => {
                  surface.current?.finish?.();
                  setFullscreen(true);
                }}
              >
                全屏试写
              </Button>
            )}
          </div>
          <div
            data-testid="feel-paper"
            ref={host}
            className="relative h-[380px] w-full overflow-hidden rounded-xl border border-[var(--border-control)] bg-[var(--paper-surface,#F1EFE9)]"
          />
          <p className="text-xs leading-5 text-muted-foreground">
            写几个字、数学符号和连笔，比较轻重与转折。试写笔迹不会作为作答提交；深夜模式下纸面仍自动保持护眼浅底。
          </p>
        </div>
      </PaperPresentation>
    </section>
  );
}
