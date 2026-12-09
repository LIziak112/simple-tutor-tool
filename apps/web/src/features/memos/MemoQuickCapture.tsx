import { cn } from "cn";
import { NotebookPen } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation } from "react-router";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  captureLearningSource,
  type LearningSource,
} from "@/features/learning-context/learning-context-store";
import { LearningPrincipalContext } from "@/features/learning-context/learning-principal";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { MemoComposer } from "./MemoComposer";
import { useMemoOutbox } from "./memo-outbox";

export type ShellTriggerVariant = "topbar" | "sidebar" | "floating";

interface MemoQuickCaptureController {
  readonly open: boolean;
  readonly openCapture: (opts?: { readonly initialText?: string | undefined }) => void;
  readonly setOpen: (open: boolean) => void;
}

const MemoQuickCaptureScopeContext =
  createContext<MemoQuickCaptureController | null>(null);

/**
 * 随手记全局共享作用域（供侧边栏左下角入口、顶栏按钮、`⌘J` 与 `⌘K` 命令面板共用同一弹窗实例，保留离线补传队列）。
 */
export function MemoQuickCaptureScopeProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [prefillText, setPrefillText] = useState<string | undefined>(undefined);
  const openCapture = useCallback(
    (opts?: { readonly initialText?: string | undefined }) => {
      setPrefillText(opts?.initialText);
      setOpen(true);
    },
    [],
  );
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) setPrefillText(undefined);
  }, []);
  const value = useMemo(
    () => ({ open, openCapture, setOpen: handleOpenChange }),
    [open, openCapture, handleOpenChange],
  );
  return (
    <MemoQuickCaptureScopeContext value={value}>
      {children}
      <MemoQuickCaptureDialog
        open={open}
        onOpenChange={handleOpenChange}
        initialText={prefillText}
      />
    </MemoQuickCaptureScopeContext>
  );
}

export function useMemoQuickCaptureScope(): MemoQuickCaptureController | null {
  return useContext(MemoQuickCaptureScopeContext);
}

/**
 * 「随手记」入口（模块 5 第一步）共用同一浮层：
 * - 壳层侧边栏左下角 / 顶栏 / 浮动入口：学生与个人学习普通页面由布局渲染；
 *   作答 / 结果 / 讲练 / 讲义阅读这些「工作区」页面自带吸底操作条，不叠加外层按钮；
 * - 工具栏图标按钮：工作区页面顶栏用；
 * - 浮层本体：也可由「练习更多」菜单项或 `⌘J` 快捷键打开。
 * 角标 = 本机待补传条数（离线时让人知道「记下了、还没传」）。
 */
export function MemoQuickCaptureDialog({
  open,
  onOpenChange,
  source,
  initialText,
  onReturnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source?: LearningSource | undefined;
  initialText?: string | undefined;
  onReturnFocus?: () => void;
}) {
  const principal = useContext(LearningPrincipalContext);
  const snapshot = useRef<LearningSource | undefined>(undefined);
  const wasOpen = useRef(false);
  const opening = useRef(0);
  if (open && !wasOpen.current) {
    opening.current++;
    const current = captureLearningSource(principal);
    const selected = source ?? current;
    snapshot.current = structuredClone({
      ...selected,
      principal: selected.principal ?? current.principal ?? null,
    });
  }
  wasOpen.current = open;
  const currentOpening = opening.current;
  const sourcePrincipal = snapshot.current?.principal;
  useEffect(() => {
    if (open && principal !== undefined && sourcePrincipal !== principal)
      onOpenChange(false);
  }, [open, principal, sourcePrincipal, onOpenChange]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-lg"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (event.target instanceof HTMLElement)
            event.target
              .querySelector<HTMLTextAreaElement>("textarea")
              ?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (onReturnFocus) {
            event.preventDefault();
            onReturnFocus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>随手记</DialogTitle>
          <DialogDescription>
            记下来就行，整理交给之后的 Agent；离线也能记。
          </DialogDescription>
        </DialogHeader>
        <MemoComposer
          key={currentOpening}
          source={snapshot.current}
          initialText={initialText}
          autoFocus
          onQueued={() => {
            // 旧记录的迟到本机/网络回执不能关闭新打开的记录。
            if (opening.current === currentOpening) onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function PendingBadge({ pending }: { pending: number }) {
  if (pending === 0) return null;
  return (
    <span
      aria-hidden
      className="absolute -top-1 -right-1 flex size-5 items-center justify-center rounded-full bg-destructive text-[10px] font-semibold text-white"
    >
      {pending > 9 ? "9+" : pending}
    </span>
  );
}

function captureMemoLabel(pending: number): string {
  return pending > 0 ? `随手记（${pending} 条待补传）` : "随手记";
}

/** 工作区顶栏用的图标按钮（44px 触控面），自带浮层。 */
export function MemoQuickCaptureButton({
  unanchored = false,
}: {
  unanchored?: boolean;
} = {}) {
  const [open, setOpen] = useState(false);
  const pending = useMemoOutbox().length;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        aria-label={captureMemoLabel(pending)}
        title="随手记"
        onClick={() => setOpen(true)}
        className="relative size-11 shrink-0 p-0"
      >
        <NotebookPen aria-hidden className="size-5" />
        <PendingBadge pending={pending} />
      </Button>
      <MemoQuickCaptureDialog
        source={unanchored ? { anchor: { kind: "none" } } : undefined}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

/**
 * 壳层侧边栏/顶栏/右下角通用随手记入口按钮：
 * - 若外层已挂载 `MemoQuickCaptureScopeProvider`，复用共享浮层（与 `⌘J` 同步）；
 * - 独立渲染时自带本地浮层；随笔页本身有常驻记录端，不再叠加。
 */
export function MemoQuickCapture({
  variant = "topbar",
  collapsed = false,
  onTrigger,
}: {
  variant?: ShellTriggerVariant | undefined;
  collapsed?: boolean | undefined;
  onTrigger?: (() => void) | undefined;
} = {}) {
  const routes = usePortalRoutes();
  const scope = useMemoQuickCaptureScope();
  const [localOpen, setLocalOpen] = useState(false);
  const location = useLocation();
  const pending = useMemoOutbox().length;
  if (location.pathname.startsWith(routes.learning("memos"))) return null;

  const handleOpen = () => {
    if (scope) {
      onTrigger?.();
      scope.openCapture();
    } else {
      setLocalOpen(true);
    }
  };

  if (variant === "sidebar") {
    return (
      <>
        <button
          type="button"
          aria-label={captureMemoLabel(pending)}
          title="随手记 (⌘J)"
          onClick={handleOpen}
          className={cn(
            "group relative flex min-h-9 pointer-coarse:min-h-10 w-full items-center rounded-[9px] text-[13.5px] font-medium text-sidebar-foreground outline-offset-2 transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
            collapsed ? "justify-center px-0 py-2" : "gap-2.5 px-2.5 py-1.5",
          )}
        >
          <NotebookPen
            aria-hidden
            className="size-[17px] shrink-0 text-muted-foreground group-hover:text-foreground"
          />
          {collapsed ? (
            <PendingBadge pending={pending} />
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate text-left">随手记</span>
              {pending > 0 ? (
                <span
                  aria-hidden
                  className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold tabular-nums text-white"
                >
                  {pending > 9 ? "9+" : pending}
                </span>
              ) : null}
              <kbd
                aria-hidden
                className="shrink-0 rounded border border-[var(--border-hairline)] bg-[var(--surface-sunken)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
              >
                ⌘J
              </kbd>
            </>
          )}
        </button>
        {!scope && (
          <MemoQuickCaptureDialog open={localOpen} onOpenChange={setLocalOpen} />
        )}
      </>
    );
  }

  if (variant === "topbar") {
    return (
      <>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={captureMemoLabel(pending)}
          title="随手记 (⌘J)"
          onClick={handleOpen}
          className="relative min-h-11 gap-1.5 rounded-lg px-2.5 sm:min-h-9"
        >
          <NotebookPen aria-hidden className="size-4 shrink-0" />
          <span className="hidden sm:inline">随手记</span>
          <kbd className="hidden rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground lg:inline">
            ⌘J
          </kbd>
          <PendingBadge pending={pending} />
        </Button>
        {!scope && (
          <MemoQuickCaptureDialog open={localOpen} onOpenChange={setLocalOpen} />
        )}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        aria-label={captureMemoLabel(pending)}
        title="随手记 (⌘J)"
        onClick={handleOpen}
        className="fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-40 flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg outline-none transition-transform hover:scale-105 focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <NotebookPen aria-hidden className="size-5" />
        <PendingBadge pending={pending} />
      </button>
      {!scope && (
        <MemoQuickCaptureDialog open={localOpen} onOpenChange={setLocalOpen} />
      )}
    </>
  );
}
