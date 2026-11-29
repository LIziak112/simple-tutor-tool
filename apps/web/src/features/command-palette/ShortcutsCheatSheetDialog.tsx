import type { AccountKind } from "@tutor/contract";
import { Keyboard } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { buildPortalChordRoutes } from "@/portals/nav-config";
import type { PortalId } from "@/portals/registry";

export function ShortcutsCheatSheetDialog({
  open,
  onOpenChange,
  portal,
  view,
  accountKind,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly portal: PortalId;
  readonly view: PortalView;
  readonly accountKind: AccountKind;
}) {
  const chords = buildPortalChordRoutes(portal, view, accountKind);
  const globalEntries = [
    { keys: "⌘K / Ctrl+K", label: "打开全局搜索与命令面板" },
    ...(view === "learning"
      ? [{ keys: "⌘J / Ctrl+J", label: "打开随手记快速记录" }]
      : []),
    { keys: "[", label: "折叠 / 展开桌面左侧导航栏" },
    { keys: "?", label: "打开键盘快捷键速查面板" },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Keyboard aria-hidden className="size-4 text-muted-foreground" />
            <span>键盘流快捷键速查</span>
          </DialogTitle>
          <DialogDescription>
            {view === "learning"
              ? "学习空间全局热键与 G 序列导航（输入框聚焦时不误触）"
              : "教学管理工作台全局热键与 G 序列导航（输入框聚焦时不误触）"}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-4 text-xs sm:grid-cols-2">
          <div className="space-y-2 rounded-xl border border-border bg-muted/30 p-3.5">
            <p className="font-semibold text-foreground">全局效率热键</p>
            <ul className="space-y-2">
              {globalEntries.map((entry) => (
                <li
                  key={entry.keys}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="text-muted-foreground">{entry.label}</span>
                  <kbd className="shrink-0 rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    {entry.keys}
                  </kbd>
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-2 rounded-xl border border-border bg-muted/30 p-3.5">
            <p className="font-semibold text-foreground">G + 字母 序列跳转</p>
            <ul className="space-y-2">
              {chords.map((chord) => {
                const Icon = chord.icon;
                return (
                  <li
                    key={chord.key}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <Icon aria-hidden className="size-3.5 shrink-0" />
                      <span className="truncate">{chord.label}</span>
                    </span>
                    <kbd className="shrink-0 rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      G {chord.key.toUpperCase()}
                    </kbd>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
