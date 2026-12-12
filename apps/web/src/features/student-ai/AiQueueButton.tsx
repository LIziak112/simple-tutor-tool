import { cn } from "cn";
import { ListTodo, Loader2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  type AiQueueNavigationProps,
  AiQueuePanel,
} from "@/features/student-ai/AiQueuePanel";
import {
  aiQueueBadgeOf,
  useStudentAiQueueSummary,
} from "@/features/student-ai/ai-queue-queries";

/**
 * SAI-23 助教队列入口（B12；需求 §7.1）：支持顶栏（`topbar`）与左侧栏左下角（`sidebar`）双挂载位——
 * 待处理与新回复含义分开（不是一个角标双语义），数量为 0 不显示对应角标，
 * 加载中不显示数字（不把「未知」呈现成 0）。
 *
 * 抽屉打开时才挂载面板（列表查询按需发起）；关闭即卸载，不常驻轮询。
 * 连接配置入口不在此新增——快捷进设置统一走账号设置（/s/settings）。
 */

export interface AiQueueButtonProps extends AiQueueNavigationProps {
  readonly variant?: "topbar" | "sidebar" | undefined;
  readonly collapsed?: boolean | undefined;
}

/** 单个角标徽片（count 为 0 或未知不渲染） */
function QueueBadge({
  label,
  count,
  tone,
  compact = false,
}: {
  label: string;
  count: number | null;
  tone: "pending" | "unread";
  compact?: boolean;
}) {
  if (count === null || count === 0) return null;
  return (
    <span
      className={cn(
        "flex items-center justify-center rounded-full leading-none font-semibold tabular-nums",
        compact
          ? "h-3.5 min-w-3.5 px-1 text-[9.5px] ring-1 ring-sidebar"
          : "h-5 min-w-5 px-1 text-[11px]",
        tone === "unread"
          ? "bg-primary text-primary-foreground"
          : "bg-muted text-foreground/80",
      )}
      title={`${label} ${count}`}
    >
      {count}
    </span>
  );
}

/** 队列入口按钮 + 抽屉（顶栏/左侧边栏左下角/作答页头部动作位共用） */
export function AiQueueButton({
  variant = "topbar",
  collapsed = false,
  ...navProps
}: AiQueueButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <AiQueueTrigger
        variant={variant}
        collapsed={collapsed}
        onClick={() => setOpen(true)}
      />
      <AiQueueSheet
        {...navProps}
        variant={variant}
        collapsed={collapsed}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

function AiQueueTrigger({
  variant,
  collapsed,
  onClick,
}: {
  variant: "topbar" | "sidebar";
  collapsed: boolean;
  onClick: () => void;
}) {
  const summaryQuery = useStudentAiQueueSummary();
  const summary = summaryQuery.data;
  const badge = summary !== undefined ? aiQueueBadgeOf(summary) : null;
  const hasBadges =
    (badge?.pendingCount ?? 0) > 0 || (badge?.unreadReplyCount ?? 0) > 0;
  const ariaLabel =
    badge !== null
      ? `助教队列：待处理 ${badge.pendingCount}，新回复 ${badge.unreadReplyCount}`
      : "助教队列";

  if (variant === "sidebar") {
    return (
      <button
        type="button"
        aria-label={ariaLabel}
        title="助教答疑"
        onClick={onClick}
        className={cn(
          "group relative flex min-h-9 pointer-coarse:min-h-11 w-full items-center rounded-[9px] text-[13.5px] font-medium text-sidebar-foreground outline-offset-2 transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
          collapsed ? "justify-center px-0 py-2" : "gap-2.5 px-2.5 py-1.5",
        )}
      >
        {summaryQuery.isFetching && summary === undefined ? (
          <Loader2
            aria-hidden
            className="size-[17px] shrink-0 animate-spin text-muted-foreground"
          />
        ) : (
          <ListTodo
            aria-hidden
            className="size-[17px] shrink-0 text-muted-foreground group-hover:text-foreground"
          />
        )}
        {collapsed ? (
          hasBadges ? (
            <span
              className="pointer-events-none absolute -top-1.5 -right-1.5 flex items-center gap-px"
              aria-hidden
            >
              <QueueBadge
                compact
                label="待处理"
                count={badge?.pendingCount ?? null}
                tone="pending"
              />
              <QueueBadge
                compact
                label="新回复"
                count={badge?.unreadReplyCount ?? null}
                tone="unread"
              />
            </span>
          ) : null
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate text-left">助教答疑</span>
            {hasBadges ? (
              <span className="flex shrink-0 items-center gap-1" aria-hidden>
                <QueueBadge
                  label="待处理"
                  count={badge?.pendingCount ?? null}
                  tone="pending"
                />
                <QueueBadge
                  label="新回复"
                  count={badge?.unreadReplyCount ?? null}
                  tone="unread"
                />
              </span>
            ) : null}
          </>
        )}
      </button>
    );
  }

  return (
    <Button
      type="button"
      variant="ghost"
      className="relative flex h-11 min-w-11 shrink-0 items-center gap-1.5 px-2"
      aria-label={ariaLabel}
      title="助教队列"
      onClick={onClick}
    >
      {summaryQuery.isFetching && summary === undefined ? (
        <Loader2 aria-hidden className="size-5 animate-spin" />
      ) : (
        <ListTodo aria-hidden className="size-5" />
      )}
      <span className="hidden text-sm sm:inline">求助记录</span>
      {hasBadges ? (
        <span className="flex items-center gap-1" aria-hidden>
          <QueueBadge
            label="待处理"
            count={badge?.pendingCount ?? null}
            tone="pending"
          />
          <QueueBadge
            label="新回复"
            count={badge?.unreadReplyCount ?? null}
            tone="unread"
          />
        </span>
      ) : null}
    </Button>
  );
}

function AiQueueSheet({
  open,
  onOpenChange,
  variant,
  collapsed,
  ...props
}: AiQueueNavigationProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  variant: "topbar" | "sidebar";
  collapsed: boolean;
}) {
  const isSidebar = variant === "sidebar";
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={isSidebar ? "left" : "right"}
        className={cn(
          "flex w-full flex-col gap-0 sm:max-w-md",
          isSidebar &&
            (collapsed
              ? "md:left-16 md:border-l md:border-[var(--border-subtle)]"
              : "md:left-[208px] xl:left-[236px] md:border-l md:border-[var(--border-subtle)]"),
        )}
      >
        <SheetHeader className="border-b border-border">
          <SheetTitle className="text-left">
            {isSidebar ? "助教答疑" : "求助记录"}
          </SheetTitle>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <AiQueuePanel {...props} onNavigated={() => onOpenChange(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
