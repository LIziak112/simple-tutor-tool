import { ListTree } from "lucide-react";
import { type RefObject, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LectureOutline } from "@/features/markdown/LectureOutline";
import type { OutlineItem } from "@/features/markdown/outline";
import { scrollToHeadingAt } from "@/features/markdown/use-lecture-section-focus";

/** 顶部阅读栏「展开目录 / 收起目录」触发按钮（讲义阅读页与讲练页共用） */
export function ReadingOutlineTrigger({
  hasItems,
  isDesktop,
  desktopOpen,
  mobileOpen,
  desktopControlsId,
  mobileControlsId,
  triggerRef,
  onToggleDesktop,
  onOpenMobile,
}: {
  readonly hasItems: boolean;
  readonly isDesktop: boolean;
  readonly desktopOpen: boolean;
  readonly mobileOpen: boolean;
  readonly desktopControlsId: string;
  readonly mobileControlsId: string;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly onToggleDesktop: () => void;
  readonly onOpenMobile: () => void;
}) {
  if (!hasItems) return null;
  return (
    <button
      ref={triggerRef}
      type="button"
      aria-expanded={isDesktop ? desktopOpen : mobileOpen}
      aria-haspopup={isDesktop ? undefined : "dialog"}
      aria-controls={isDesktop ? desktopControlsId : mobileControlsId}
      onClick={() => (isDesktop ? onToggleDesktop() : onOpenMobile())}
      className="flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-[var(--border-control)] bg-card px-3 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <ListTree aria-hidden className="size-4" />
      {isDesktop && desktopOpen ? "收起目录" : "展开目录"}
    </button>
  );
}

/** 窄屏目录模态弹层（关闭后按 pendingHeadingRef 滚动至目标章节或归还焦点） */
export function ReadingOutlineMobileDialog({
  id,
  title,
  open,
  isDesktop,
  items,
  contentKey,
  currentIndex,
  headingSelector,
  pendingHeadingRef,
  triggerRef,
  onOpenChange,
  onNavigate,
}: {
  readonly id: string;
  readonly title: string;
  readonly open: boolean;
  readonly isDesktop: boolean;
  readonly items: OutlineItem[];
  readonly contentKey: string | undefined;
  readonly currentIndex: number | null;
  readonly headingSelector: string;
  readonly pendingHeadingRef: RefObject<number | null>;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onNavigate: (index: number) => void;
}) {
  const mobileOutlineScrollRef = useRef<HTMLDivElement>(null);

  return (
    <Dialog open={!isDesktop && open} onOpenChange={onOpenChange}>
      {!isDesktop ? (
        <DialogContent
          id={id}
          className="w-[calc(100%-2rem)] max-w-md overflow-hidden p-4"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const index = pendingHeadingRef.current;
            pendingHeadingRef.current = null;
            if (index !== null) {
              scrollToHeadingAt(headingSelector, index);
            } else {
              triggerRef.current?.focus({ preventScroll: true });
            }
          }}
        >
          <DialogHeader className="pr-11">
            <DialogTitle className="leading-normal">{title}</DialogTitle>
            <DialogDescription>选择章节，跳转到正文</DialogDescription>
          </DialogHeader>
          <div
            ref={mobileOutlineScrollRef}
            className="min-h-0 max-h-[calc(88vh-8rem)] overflow-y-auto overscroll-contain"
          >
            <LectureOutline
              key={contentKey}
              items={items}
              currentIndex={currentIndex}
              scrollContainerRef={mobileOutlineScrollRef}
              ariaLabel={title}
              onNavigate={onNavigate}
            />
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

/** 桌面端左侧吸顶目录侧栏（讲义阅读页与讲练页共用） */
export function ReadingOutlineDesktopSidebar({
  id,
  title,
  asNav = false,
  stickyClassName = "sticky top-20",
  scrollMaxHeightClassName = "max-h-[calc(100dvh-12rem)]",
  items,
  contentKey,
  currentIndex,
  onNavigate,
}: {
  readonly id: string;
  readonly title: string;
  readonly asNav?: boolean | undefined;
  readonly stickyClassName?: string | undefined;
  readonly scrollMaxHeightClassName?: string | undefined;
  readonly items: OutlineItem[];
  readonly contentKey: string | undefined;
  readonly currentIndex: number | null;
  readonly onNavigate: (index: number) => void;
}) {
  const desktopOutlineScrollRef = useRef<HTMLDivElement>(null);
  const inner = (
    <>
      <p className="mb-3 px-3 text-xs font-semibold text-muted-foreground">
        {title}
      </p>
      <div
        ref={desktopOutlineScrollRef}
        className={`${scrollMaxHeightClassName} overflow-y-auto overscroll-contain pr-1`}
      >
        <LectureOutline
          key={contentKey}
          items={items}
          currentIndex={currentIndex}
          scrollContainerRef={desktopOutlineScrollRef}
          ariaLabel={asNav ? title : "讲义目录"}
          onNavigate={onNavigate}
        />
      </div>
    </>
  );

  const cls = `${stickyClassName} w-64 shrink-0 rounded-xl border border-[var(--border-hairline)] bg-card p-3 shadow-[var(--card-shadow)]`;

  return (
    <div id={id} className={cls}>
      {inner}
    </div>
  );
}
