import type { AccountKind } from "@tutor/contract";
import { CheckSquare, FileBarChart2, Keyboard } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { UI_COPY } from "@/lib/copy";
import { buildPortalChordRoutes } from "@/portals/nav-config";
import type { PortalId } from "@/portals/registry";

const FOCUS_CABIN_DETAIL_ENTRIES = [
  { keys: "← / →", label: "切换上一题 / 下一题（单题模式）" },
  { keys: "1–9", label: "选择或切换当前单选 / 多选项（单题模式）" },
  { keys: "↵", label: "提交当前题或推进至下一题（单题模式）" },
  { keys: "?", label: UI_COPY.shortcuts.openCheatSheet },
  { keys: "Esc", label: "关闭答题卡或当前弹层" },
] as const;

export function ShortcutsCheatSheetDialog({
  open,
  onOpenChange,
  portal = "student",
  view = "learning",
  accountKind = "class",
  focusCabinMode = false,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly portal?: PortalId | undefined;
  readonly view?: PortalView | undefined;
  readonly accountKind?: AccountKind | undefined;
  readonly focusCabinMode?: boolean | undefined;
}) {
  const baseChords = buildPortalChordRoutes(portal, view, accountKind);
  const hasGp = baseChords.some((c) => c.key.toLowerCase() === "p");
  const extraChords =
    !hasGp && view === "learning" && accountKind === "class"
      ? [{ key: "p", label: "AI 学习报告", icon: FileBarChart2 }]
      : !hasGp && view === "management" && portal !== "admin"
        ? [{ key: "p", label: "待批主观题队列", icon: CheckSquare }]
        : [];
  const chords = [...baseChords, ...extraChords];

  const globalEntries = [
    { keys: "⌘K / Ctrl+K", label: UI_COPY.shortcuts.openCommandPalette },
    ...(view === "learning"
      ? [
          { keys: "⌘J / Ctrl+J", label: UI_COPY.shortcuts.openQuickMemo },
          { keys: "← / → / 1–9 / ↵", label: UI_COPY.shortcuts.focusCabinKeys },
        ]
      : portal !== "admin"
        ? [
            {
              keys: "1 / 2 / 0 / J / K",
              label: UI_COPY.shortcuts.gradingQueueKeys,
            },
          ]
        : []),
    { keys: "[", label: UI_COPY.shortcuts.toggleSidebar },
    { keys: "?", label: UI_COPY.shortcuts.openCheatSheet },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl sm:max-w-[660px] border-[var(--border-subtle)] shadow-[var(--overlay-shadow)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-semibold">
            <Keyboard aria-hidden className="size-4 text-primary" />
            <span>{UI_COPY.shortcuts.dialogTitle}</span>
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {focusCabinMode
              ? "单题专注作答时可直接按键触发；输入文字、编辑数学公式、手写演算与弹层打开时自动让位。"
              : view === "learning"
                ? UI_COPY.shortcuts.learningSubtitle
                : UI_COPY.shortcuts.managementSubtitle}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-3.5 text-xs sm:grid-cols-2">
          <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-muted/35 p-3.5">
            <p className="font-semibold text-foreground">
              {focusCabinMode ? "专注作答舱热键" : UI_COPY.shortcuts.globalGroupTitle}
            </p>
            <ul className="space-y-2">
              {(focusCabinMode
                ? [
                    {
                      keys: "← / → / 1–9 / ↵",
                      label: UI_COPY.shortcuts.focusCabinKeys,
                    },
                    ...FOCUS_CABIN_DETAIL_ENTRIES,
                  ]
                : globalEntries
              ).map((entry) => (
                <li
                  key={`${entry.keys}-${entry.label}`}
                  className="flex items-center justify-between gap-3"
                >
                  <span className="min-w-0 text-muted-foreground">
                    {entry.label}
                  </span>
                  <kbd className="shrink-0 whitespace-nowrap rounded border border-[var(--border-control)] bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground tabular-nums">
                    {entry.keys}
                  </kbd>
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-muted/35 p-3.5">
            <p className="font-semibold text-foreground">
              {UI_COPY.shortcuts.chordGroupTitle}
            </p>
            <ul className="space-y-2">
              {chords.map((chord) => {
                const Icon = chord.icon;
                return (
                  <li
                    key={chord.key}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <Icon aria-hidden className="size-3.5 shrink-0" />
                      <span className="truncate">{chord.label}</span>
                    </span>
                    <kbd className="shrink-0 whitespace-nowrap rounded border border-[var(--border-control)] bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground tabular-nums">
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
