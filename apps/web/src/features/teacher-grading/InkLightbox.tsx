import { cn } from "cn";
import { Loader2, PenLine, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { type RefObject, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogTitle } from "@/components/ui/dialog";
import { InkReplay } from "@/features/ink/replay/InkReplay";
import { parseInkReplayData } from "@/features/ink/replay/model";
import { useTeacherInkReplay } from "./teacher-attempt-queries";

export function InkReplayPane({
  inkId,
  pngUrl,
  alt,
  layout = "embed",
  hasStrokes = true,
}: {
  inkId: string;
  pngUrl: string;
  alt: string;
  layout?: "embed" | "fill";
  hasStrokes?: boolean;
}) {
  const query = useTeacherInkReplay(hasStrokes ? inkId : undefined);
  const model = useMemo(
    () => (query.data === undefined ? null : parseInkReplayData(query.data)),
    [query.data],
  );

  if (hasStrokes && query.isPending) {
    return (
      <div
        className={cn(
          "flex min-h-11 items-center justify-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-muted/40 px-3 text-sm text-muted-foreground",
          layout === "fill" && "h-full",
        )}
      >
        <Loader2 aria-hidden className="size-4 animate-spin" />
        正在加载回放数据…
      </div>
    );
  }

  if (!hasStrokes || model === null) {
    const reason = !hasStrokes
      ? "该题未书写笔迹"
      : query.error instanceof Error
        ? query.error.message
        : undefined;
    return (
      <div
        className={cn(
          "flex flex-col gap-1.5",
          layout === "fill" && "h-full min-h-0",
        )}
      >
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <img
            src={pngUrl}
            alt={alt}
            loading="lazy"
            className={cn(
              "rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]",
              layout === "fill"
                ? "max-h-full max-w-full object-contain"
                : "w-full",
            )}
          />
        </div>
        <p
          className={cn(
            "flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground",
            layout === "embed" &&
              "rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2",
          )}
        >
          <PenLine aria-hidden className="size-3.5 shrink-0" />
          无回放数据，已显示快照图片
          {reason && <span className="text-xs">（{reason}）</span>}
        </p>
      </div>
    );
  }

  return <InkReplay data={model} layout={layout} showEraserToggle />;
}

/** 快照 / 回放 双视图的取值（题卡与放大层共用） */
export type InkViewTab = "snapshot" | "replay";

/**
 * 手写笔迹放大层（T3.1，D7；T3.3 扩展双视图）：详情页缩略图点击后全屏查看。
 * 共用模态焦点管理，保留 Esc / 点击背景 / 「关闭」按钮三种退出方式。
 */
export function InkLightbox({
  pngUrl,
  alt,
  onClose,
  triggerRef,
  inkId,
  hasStrokes = true,
  initialTab = "snapshot",
}: {
  pngUrl: string;
  alt: string;
  onClose: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  inkId?: string;
  hasStrokes?: boolean;
  initialTab?: InkViewTab;
}) {
  const [tab, setTab] = useState<InkViewTab>(initialTab);
  const closeRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="ink-lightbox-overlay"
          className="fixed inset-0 z-50 bg-black/80"
        />
        {/* 仅工具栏和笔迹接收指针，空白处命中遮罩并走 Radix 的外点关闭。 */}
        <DialogPrimitive.Content
          data-slot="ink-lightbox"
          aria-describedby={undefined}
          className="pointer-events-none! fixed top-0 left-0 z-50 flex h-dvh w-dvw flex-col p-4"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            closeRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus({ preventScroll: true });
          }}
        >
          <DialogTitle className="sr-only">手写笔迹放大查看</DialogTitle>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 [&>*]:pointer-events-auto">
            {inkId === undefined ? (
              <span />
            ) : (
              <InkViewTabs value={tab} onChange={setTab} />
            )}
            <DialogClose asChild>
              <Button
                ref={closeRef}
                type="button"
                variant="outline"
                className="ml-auto min-h-11 shrink-0 bg-card"
              >
                <X aria-hidden className="size-4" />
                关闭
              </Button>
            </DialogClose>
          </div>
          <div className="flex min-h-0 w-full flex-1 items-center justify-center [&>*]:pointer-events-auto">
            {tab === "replay" && inkId !== undefined ? (
              <InkReplayPane
                inkId={inkId}
                pngUrl={pngUrl}
                alt={alt}
                layout="fill"
                hasStrokes={hasStrokes}
              />
            ) : (
              <img
                src={pngUrl}
                alt={alt}
                className="max-h-full max-w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] object-contain"
              />
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </Dialog>
  );
}

/** 快照 / 回放 切换控件（v11 分段胶囊样式，触屏保持 ≥44px） */
export function InkViewTabs({
  value,
  onChange,
}: {
  value: InkViewTab;
  onChange: (tab: InkViewTab) => void;
}) {
  return (
    <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5">
      <InkViewTabButton
        active={value === "snapshot"}
        onClick={() => onChange("snapshot")}
      >
        快照
      </InkViewTabButton>
      <InkViewTabButton
        active={value === "replay"}
        onClick={() => onChange("replay")}
      >
        回放
      </InkViewTabButton>
    </div>
  );
}

function InkViewTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={cn(
        "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "bg-card text-foreground shadow-2xs"
          : "text-muted-foreground hover:text-foreground",
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
