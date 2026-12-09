import { cn } from "cn";
import { Loader2, PenLine, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { type RefObject, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogTitle } from "@/components/ui/dialog";
import { InkReplay } from "@/features/ink/replay/InkReplay";
import { parseInkReplayData } from "@/features/ink/replay/model";
import {
  type InkReplayPortal,
  useTeacherInkReplay,
} from "./teacher-attempt-queries";

export function InkReplayPane({
  documentUrl,
  pngUrl,
  alt,
  layout = "embed",
  hasStrokes = true,
  portal = "teacher",
}: {
  readonly documentUrl?: string | undefined;
  readonly pngUrl: string;
  readonly alt: string;
  readonly layout?: "embed" | "fill";
  readonly hasStrokes?: boolean;
  readonly portal?: InkReplayPortal | undefined;
}) {
  const canFetch = hasStrokes && Boolean(documentUrl);
  const query = useTeacherInkReplay(canFetch ? documentUrl : undefined, portal);
  const model = useMemo(
    () => (query.data === undefined ? null : parseInkReplayData(query.data)),
    [query.data],
  );

  if (canFetch && query.isPending) {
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

  if (!canFetch || model === null) {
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

  return (
    <InkReplay
      data={model}
      layout={layout}
      showEraserToggle={portal === "teacher"}
    />
  );
}

/** 快照 / 回放 双视图的取值（放大层内部自用） */
type InkViewTab = "snapshot" | "replay";

/**
 * 手写笔迹放大层：详情页、复盘页与待批队列缩略图点击后全屏查看。
 * 仅当 V3 `documentUrl` 非空且 `hasStrokes` 为真时展示「快照 / 回放」切换控件。
 */
export function InkLightbox({
  pngUrl,
  alt,
  onClose,
  triggerRef,
  documentUrl,
  hasStrokes = true,
  initialTab = "snapshot",
  portal = "teacher",
}: {
  readonly pngUrl: string;
  readonly alt: string;
  readonly onClose: () => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly documentUrl?: string | undefined;
  readonly hasStrokes?: boolean;
  readonly initialTab?: "snapshot" | "replay";
  readonly portal?: InkReplayPortal | undefined;
}) {
  const canReplay = Boolean(documentUrl) && hasStrokes;
  const [tab, setTab] = useState<InkViewTab>(
    canReplay ? initialTab : "snapshot",
  );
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
            {canReplay ? (
              <InkViewTabs value={tab} onChange={setTab} />
            ) : (
              <span />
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
            {tab === "replay" && canReplay ? (
              <InkReplayPane
                documentUrl={documentUrl}
                pngUrl={pngUrl}
                alt={alt}
                layout="fill"
                hasStrokes={hasStrokes}
                portal={portal}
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

/** 快照 / 回放 切换控件：恒定深底亮字胶囊，与页面明暗主题解耦，触屏保持 ≥44px */
function InkViewTabs({
  value,
  onChange,
}: {
  readonly value: InkViewTab;
  readonly onChange: (tab: InkViewTab) => void;
}) {
  return (
    <div className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/15 bg-white/10 p-0.5">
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
  disabled = false,
  onClick,
  children,
}: {
  readonly active: boolean;
  readonly disabled?: boolean | undefined;
  readonly onClick: () => void;
  readonly children: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      className={cn(
        "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/70 disabled:pointer-events-none disabled:opacity-40",
        active
          ? "bg-white text-zinc-950 font-medium shadow-2xs"
          : "font-medium text-white/85 hover:bg-white/10 hover:text-white",
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
