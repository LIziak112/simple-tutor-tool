import type { AccountKind } from "@tutor/contract";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { buildPortalChordRoutes } from "@/portals/nav-config";
import type { PortalId } from "@/portals/registry";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (
    target.closest(
      '[contenteditable="true"], [role="textbox"], [role="combobox"], [role="listbox"], [role="option"], [data-slot="select-content"], math-field',
    )
  ) {
    return true;
  }
  return false;
}

function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ),
  );
}

/**
 * 全局壳层快捷键控制器：
 * - `⌘K` / `Ctrl+K`：开关全局命令面板；
 * - `⌘J` / `Ctrl+J`：学习视角非作答工作区下唤起随手记；
 * - `[`：折叠/展开桌面左侧导航栏；
 * - `?`：唤起键盘快捷键速查面板（不在右上角摆问号按钮）；
 * - `G + 字母`：900ms 窗口双键序列跳转，附右下角轻量 HUD 提示胶囊。
 */
export function useGlobalShellShortcuts({
  enabled,
  portal,
  view,
  accountKind,
  onNavigate,
  onToggleCommandPalette,
  onOpenShortcuts,
  onOpenMemo,
  onToggleSidebar,
}: {
  readonly enabled: boolean;
  readonly portal: PortalId;
  readonly view: PortalView;
  readonly accountKind: AccountKind;
  readonly onNavigate: (to: string) => void;
  readonly onToggleCommandPalette: () => void;
  readonly onOpenShortcuts: () => void;
  readonly onOpenMemo?: (() => void) | undefined;
  readonly onToggleSidebar?: (() => void) | undefined;
}) {
  const [chordPending, setChordPending] = useState(false);
  const chordPendingRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  const chordRoutes = useMemo(
    () => buildPortalChordRoutes(portal, view, accountKind),
    [portal, view, accountKind],
  );

  const latestRef = useRef({
    view,
    chordRoutes,
    onNavigate,
    onToggleCommandPalette,
    onOpenShortcuts,
    onOpenMemo,
    onToggleSidebar,
  });
  latestRef.current = {
    view,
    chordRoutes,
    onNavigate,
    onToggleCommandPalette,
    onOpenShortcuts,
    onOpenMemo,
    onToggleSidebar,
  };

  useEffect(() => {
    const clearChord = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (chordPendingRef.current) {
        chordPendingRef.current = false;
        setChordPending(false);
      }
    };

    if (!enabled) {
      clearChord();
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const current = latestRef.current;
      const mod = event.metaKey || event.ctrlKey;

      if (mod && !event.altKey && !event.shiftKey) {
        const lower = event.key.toLowerCase();
        if (lower === "k") {
          event.preventDefault();
          clearChord();
          current.onToggleCommandPalette();
          return;
        }
        if (lower === "j" && current.view === "learning" && current.onOpenMemo) {
          event.preventDefault();
          clearChord();
          current.onOpenMemo();
          return;
        }
      }

      if (
        mod ||
        event.altKey ||
        isEditableElement(event.target) ||
        hasOpenModalDialog()
      ) {
        return;
      }

      if (chordPendingRef.current) {
        const targetKey = event.key.toLowerCase();
        clearChord();
        const match = current.chordRoutes.find((item) => item.key === targetKey);
        if (match) {
          event.preventDefault();
          current.onNavigate(match.to);
        }
        return;
      }

      if (event.key === "?") {
        event.preventDefault();
        current.onOpenShortcuts();
        return;
      }

      if (event.key === "[" && !event.shiftKey && current.onToggleSidebar) {
        event.preventDefault();
        current.onToggleSidebar();
        return;
      }

      if (event.key.toLowerCase() === "g" && !event.shiftKey) {
        event.preventDefault();
        chordPendingRef.current = true;
        setChordPending(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          chordPendingRef.current = false;
          setChordPending(false);
        }, 900);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      clearChord();
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled]);

  const hintSummary = useMemo(
    () =>
      chordRoutes
        .slice(0, 5)
        .map((r) => `${r.key.toUpperCase()} ${r.label}`)
        .join(" · "),
    [chordRoutes],
  );

  return {
    chordPending,
    chordRoutes,
    hintSummary,
  };
}

export function ChordSequenceHud({
  visible,
  hintSummary,
}: {
  readonly visible: boolean;
  readonly hintSummary: string;
}) {
  if (!visible) return null;
  return (
    <output
      aria-live="polite"
      data-testid="chord-sequence-hud"
      className="pointer-events-none fixed right-4 bottom-16 z-40 inline-flex items-center gap-2 rounded-xl border border-[var(--inverse-float-border)] bg-[var(--inverse-float)] px-3.5 py-2 text-xs font-medium text-[var(--inverse-float-fg)] shadow-[var(--overlay-shadow)]"
    >
      <kbd className="rounded bg-white/14 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--inverse-float-fg)]">
        G
      </kbd>
      <span>等待下一键：</span>
      <span className="text-[var(--inverse-float-muted)]">{hintSummary}</span>
    </output>
  );
}
