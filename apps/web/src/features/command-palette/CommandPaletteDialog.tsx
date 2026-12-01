import type { AccountKind } from "@tutor/contract";
import {
  BookOpen,
  CheckSquare,
  CornerDownLeft,
  FileBarChart2,
  Keyboard,
  type LucideIcon,
  Moon,
  NotebookPen,
  PanelLeft,
  Search,
  Sun,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { UI_COPY } from "@/lib/copy";
import { buildPortalNavGroups } from "@/portals/nav-config";
import type { PortalId } from "@/portals/registry";
import { createPortalRoutes } from "@/portals/routes";

interface PaletteActionItem {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly keywords: string;
  readonly shortcut?: string | undefined;
  readonly icon: LucideIcon;
  readonly run: () => void;
}

const THEME_ICONS: Record<ThemeId, LucideIcon> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

/**
 * 独立四端感知全局命令面板（`⌘K` / `Ctrl+K`，对齐 v11 规格）：
 * - 与单题作答快捷键注册表 `features/keyboard/command-registry.ts` 完全隔离；
 * - 按当前 `portal` + `view` 动态装载导航与动作，彻底隔离教师/学生/管理端跳转范围；
 * - 所有页面跳转统一经过外部传入的 `onNavigate`（由宿主包裹 `settingsNavigation?.leave`）。
 */
export function CommandPaletteDialog({
  open,
  onOpenChange,
  portal,
  view,
  accountKind,
  onNavigate,
  onToggleSidebar,
  onOpenShortcuts,
  onOpenMemo,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly portal: PortalId;
  readonly view: PortalView;
  readonly accountKind: AccountKind;
  readonly onNavigate: (to: string) => void;
  readonly onToggleSidebar?: (() => void) | undefined;
  readonly onOpenShortcuts: () => void;
  readonly onOpenMemo?: (() => void) | undefined;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const { themeId, themes, setTheme } = useTheme();

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const actions = useMemo<readonly PaletteActionItem[]>(() => {
    const groups = buildPortalNavGroups(portal, view, accountKind);
    const routes = createPortalRoutes(portal);
    const items: PaletteActionItem[] = [];

    const navPrefix =
      portal === "admin"
        ? "系统管理"
        : view === "learning"
          ? "学习导航"
          : "工作台导航";

    for (const group of groups) {
      for (const nav of group.items) {
        items.push({
          id: `nav:${nav.id}`,
          group: `${navPrefix} · ${group.label}`,
          label: `前往 ${nav.label}`,
          keywords: `${nav.label} ${nav.shortLabel} ${group.label} ${nav.id} ${nav.chordKey ? `g${nav.chordKey} g ${nav.chordKey}` : ""}`,
          shortcut: nav.chordKey ? `G ${nav.chordKey.toUpperCase()}` : undefined,
          icon: nav.icon,
          run: () => onNavigate(nav.to),
        });
      }
    }

    if (view === "learning") {
      if (accountKind === "class") {
        items.push({
          id: "nav:reports",
          group: "学习导航 · 复盘",
          label: "前往 AI 学习报告",
          keywords: "报告 学情 ai reports gp xxbg",
          shortcut: "G P",
          icon: FileBarChart2,
          run: () => onNavigate(routes.learning("reports")),
        });
      }
      if (onOpenMemo) {
        items.push({
          id: "act:memo",
          group: "快速记录",
          label: UI_COPY.commandPalette.openMemoAction,
          keywords: "随手记 随笔 笔记 memo ssj",
          shortcut: "⌘J",
          icon: NotebookPen,
          run: onOpenMemo,
        });
      }
    } else if (portal !== "admin") {
      items.push({
        id: "nav:pending-marks",
        group: "工作台导航 · 分析",
        label: "前往 待批主观题队列",
        keywords: "待批 批改 主观题 队列 pending gp dpdl",
        shortcut: "G P",
        icon: CheckSquare,
        run: () => onNavigate(routes.management("data/pending")),
      });
    }

    if (onToggleSidebar) {
      items.push({
        id: "act:sidebar",
        group: "界面视图",
        label: UI_COPY.commandPalette.toggleSidebarAction,
        keywords: "侧边栏 导航栏 折叠 展开 sidebar cbl",
        shortcut: "[",
        icon: PanelLeft,
        run: onToggleSidebar,
      });
    }

    items.push({
      id: "act:shortcuts",
      group: "帮助",
      label: UI_COPY.commandPalette.openShortcutsAction,
      keywords: "快捷键 热键 键盘流快捷键速查 帮助 keyboard shortcuts ? kjj",
      shortcut: "?",
      icon: Keyboard,
      run: onOpenShortcuts,
    });

    for (const spec of themes) {
      items.push({
        id: `theme:${spec.id}`,
        group: "外观皮肤",
        label: `切换皮肤：${spec.label}${themeId === spec.id ? "（当前）" : ""}`,
        keywords: `主题 皮肤 外观 ${spec.label} ${spec.shortLabel} ${spec.description} ${spec.id}`,
        icon: THEME_ICONS[spec.id],
        run: () => setTheme(spec.id),
      });
    }

    return items;
  }, [
    portal,
    view,
    accountKind,
    onNavigate,
    onToggleSidebar,
    onOpenShortcuts,
    onOpenMemo,
    themes,
    themeId,
    setTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q),
    );
  }, [actions, query]);

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(0);
    }
  }, [activeIndex, filtered.length]);

  const executeItem = (item: PaletteActionItem | undefined) => {
    if (!item) return;
    onOpenChange(false);
    item.run();
  };

  const placeholder =
    portal === "admin"
      ? UI_COPY.commandPalette.adminPlaceholder
      : view === "learning"
        ? UI_COPY.commandPalette.learningPlaceholder
        : UI_COPY.commandPalette.managementPlaceholder;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        hideCloseButton
        className="max-w-xl gap-0 overflow-hidden border-[var(--border-subtle)] p-0 shadow-[var(--overlay-shadow)]"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{UI_COPY.commandPalette.dialogTitle}</DialogTitle>
          <DialogDescription>
            {UI_COPY.commandPalette.dialogDescription}
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-4 py-3 transition-colors focus-within:bg-muted/30">
          <Search
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((prev) =>
                  filtered.length === 0 ? 0 : (prev + 1) % filtered.length,
                );
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((prev) =>
                  filtered.length === 0
                    ? 0
                    : (prev - 1 + filtered.length) % filtered.length,
                );
              } else if (e.key === "Enter" && filtered.length > 0) {
                e.preventDefault();
                executeItem(filtered[activeIndex]);
              }
            }}
            placeholder={placeholder}
            aria-label="搜索命令或页面"
            className="h-7 w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <DialogClose asChild>
            <button
              type="button"
              aria-label="关闭命令面板"
              className="shrink-0 rounded border border-[var(--border-hairline)] bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ESC
            </button>
          </DialogClose>
        </div>
        <div
          role="listbox"
          aria-label="可用命令"
          className="max-h-80 overflow-y-auto overscroll-contain p-1.5"
        >
          {filtered.length === 0 ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              {UI_COPY.commandPalette.emptyResult}
            </p>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const selected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeItem(item)}
                  className={`flex min-h-9.5 w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-[13px] transition-colors ${
                    selected
                      ? "bg-accent text-accent-foreground"
                      : "text-foreground hover:bg-muted/50"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      aria-hidden
                      className={`size-4 shrink-0 ${
                        selected ? "text-foreground" : "text-muted-foreground"
                      }`}
                    />
                    <span className="truncate font-medium">{item.label}</span>
                    <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                      {item.group}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {item.shortcut ? (
                      <kbd className="rounded border border-[var(--border-control)] bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {item.shortcut}
                      </kbd>
                    ) : null}
                    {selected ? (
                      <CornerDownLeft
                        aria-hidden
                        className="size-3.5 text-muted-foreground"
                      />
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-muted/35 px-4 py-2 text-[11px] text-muted-foreground">
          <span>{UI_COPY.commandPalette.footerLeft}</span>
          <span>{UI_COPY.commandPalette.footerRight}</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
