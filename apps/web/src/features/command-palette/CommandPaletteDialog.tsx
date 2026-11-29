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
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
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
 * 独立双端感知全局命令面板（`⌘K` / `Ctrl+K`）：
 * - 与单题作答快捷键注册表 `features/keyboard/command-registry.ts` 完全隔离；
 * - 按当前 `portal` + `view` 动态装载导航与动作，彻底根除教师端 `⌘K` 跳入学生端僵尸态；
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

    for (const group of groups) {
      for (const nav of group.items) {
        items.push({
          id: `nav:${nav.id}`,
          group: `${view === "learning" ? "学习导航" : "工作台导航"} · ${group.label}`,
          label: `前往 ${nav.label}`,
          keywords: `${nav.label} ${nav.shortLabel} ${group.label} ${nav.chordKey ? `g${nav.chordKey}` : ""}`,
          shortcut: nav.chordKey ? `G ${nav.chordKey.toUpperCase()}` : undefined,
          icon: nav.icon,
          run: () => onNavigate(nav.to),
        });
      }
    }

    if (view === "learning") {
      items.push({
        id: "nav:reports",
        group: "学习导航 · 复盘",
        label: "前往 AI 学习报告",
        keywords: "报告 学情 ai reports gp",
        shortcut: "G P",
        icon: FileBarChart2,
        run: () => onNavigate(routes.learning("reports")),
      });
      if (onOpenMemo) {
        items.push({
          id: "act:memo",
          group: "快捷操作",
          label: "新建随手记（支持离线暂存）",
          keywords: "随手记 随笔 笔记 memo",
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
        keywords: "待批 批改 主观题 队列 pending gp",
        shortcut: "G P",
        icon: CheckSquare,
        run: () => onNavigate(routes.management("data/pending")),
      });
    }

    if (onToggleSidebar) {
      items.push({
        id: "act:sidebar",
        group: "界面与视图",
        label: "折叠 / 展开左侧导航栏",
        keywords: "侧边栏 折叠 展开 sidebar",
        shortcut: "[",
        icon: PanelLeft,
        run: onToggleSidebar,
      });
    }

    items.push({
      id: "act:shortcuts",
      group: "界面与视图",
      label: "查看键盘流快捷键速查",
      keywords: "快捷键 热键 帮助 keyboard shortcuts ?",
      shortcut: "?",
      icon: Keyboard,
      run: onOpenShortcuts,
    });

    for (const spec of themes) {
      items.push({
        id: `theme:${spec.id}`,
        group: "外观皮肤",
        label: `切换皮肤：${spec.label}${themeId === spec.id ? "（当前）" : ""}`,
        keywords: `主题 皮肤 外观 ${spec.label} ${spec.shortLabel} ${spec.id}`,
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl gap-0 overflow-hidden p-0">
        <DialogHeader className="sr-only">
          <DialogTitle>全局搜索与命令跳转</DialogTitle>
          <DialogDescription>
            输入页面名称或操作指令快速跳转与切换主题
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 pr-12">
          <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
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
            placeholder={
              view === "learning"
                ? "搜索学习页面、随手记或切换皮肤…"
                : "搜索教学页面、待批队列或切换皮肤…"
            }
            aria-label="搜索命令或页面"
            className="h-7 w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div
          role="listbox"
          aria-label="可用命令"
          className="max-h-80 overflow-y-auto p-2"
        >
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              未找到匹配的命令或页面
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
                  className={`flex min-h-10 w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                    selected
                      ? "bg-accent text-accent-foreground"
                      : "text-foreground hover:bg-muted/60"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="truncate font-medium">{item.label}</span>
                    <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                      {item.group}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {item.shortcut ? (
                      <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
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
        <div className="flex items-center justify-between border-t border-border bg-muted/40 px-4 py-2 text-[11px] text-muted-foreground">
          <span>↑↓ 选择 · ↵ 执行 · Esc 关闭</span>
          <span>G + 字母 序列跳转 · ? 快捷键速查</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
