import type { NoteBackground } from "@tutor/contract";
import {
  Eraser,
  Highlighter,
  Maximize2,
  Minimize2,
  PenLine,
  Plus,
  Redo2,
  Trash2,
  Undo2,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { InkPenColor, InkPenSize } from "./engine/ink-engine";
import { SessionPrefToggleButton } from "./InkPad";

export type PaperActiveTool = "pen" | "highlighter" | "eraser";

const PEN_SWATCHES: ReadonlyArray<{
  readonly value: InkPenColor;
  readonly label: string;
  readonly hex: string;
}> = [
  { value: "black", label: "墨黑", hex: "#1f2328" },
  { value: "blue", label: "靛蓝", hex: "#1d4ed8" },
  { value: "red", label: "朱砂", hex: "#dc2626" },
];

const PEN_SIZES: ReadonlyArray<{
  readonly value: InkPenSize;
  readonly label: string;
  readonly dotPx: number;
}> = [
  { value: "thin", label: "细", dotPx: 5 },
  { value: "medium", label: "中", dotPx: 8 },
  { value: "thick", label: "粗", dotPx: 11 },
];

const PAPER_BACKGROUNDS: ReadonlyArray<{
  readonly value: NoteBackground;
  readonly label: string;
}> = [
  { value: "grid", label: "方格" },
  { value: "line", label: "横线" },
  { value: "white", label: "白纸" },
];

const BTN_BASE =
  "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium select-none transition-colors disabled:opacity-45";
const BTN_IDLE =
  "border-[var(--border-control)] bg-card text-foreground hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]";
const BTN_ACTIVE =
  "border-primary bg-[var(--surface-selected)] text-primary shadow-2xs";

export interface PaperToolbarProps {
  readonly label: string;
  readonly tool: PaperActiveTool;
  readonly onToolChange: (tool: PaperActiveTool) => void;
  readonly color: InkPenColor;
  readonly onColorChange: (color: InkPenColor) => void;
  readonly size: InkPenSize;
  readonly onSizeChange: (size: InkPenSize) => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onClearRequest: () => void;
  readonly clearLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly allowFingerWriting?: boolean | undefined;
  readonly onAddPage?: (() => void) | undefined;
  readonly canAddPage?: boolean | undefined;
  readonly background?: NoteBackground | undefined;
  readonly onBackgroundChange?: ((bg: NoteBackground) => void) | undefined;
  readonly fullscreen?: boolean | undefined;
  readonly onToggleFullscreen?: (() => void) | undefined;
  readonly extraActions?: ReactNode | undefined;
}

/** 正式手写与演算草稿共用的完整工具栏（所有触控热区 >= 44×44px，清空强制二次确认）。 */
export function PaperToolbar({
  label,
  tool,
  onToolChange,
  color,
  onColorChange,
  size,
  onSizeChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onClearRequest,
  clearLabel = "清空",
  disabled = false,
  allowFingerWriting = false,
  onAddPage,
  canAddPage = true,
  background,
  onBackgroundChange,
  fullscreen,
  onToggleFullscreen,
  extraActions,
}: PaperToolbarProps) {
  const [confirmingClear, setConfirmingClear] = useState(false);

  useEffect(() => {
    if (disabled) setConfirmingClear(false);
  }, [disabled]);

  return (
    <div
      role="toolbar"
      aria-label={`${label}工具栏`}
      className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 p-1.5"
    >
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          aria-pressed={tool === "pen"}
          disabled={disabled}
          onClick={() => onToolChange("pen")}
          className={`${BTN_BASE} ${tool === "pen" ? BTN_ACTIVE : BTN_IDLE}`}
        >
          <PenLine aria-hidden className="size-3.5 shrink-0" />
          <span>画笔</span>
        </button>
        <button
          type="button"
          aria-pressed={tool === "highlighter"}
          disabled={disabled}
          onClick={() => onToolChange("highlighter")}
          className={`${BTN_BASE} ${tool === "highlighter" ? BTN_ACTIVE : BTN_IDLE}`}
        >
          <Highlighter aria-hidden className="size-3.5 shrink-0" />
          <span>荧光笔</span>
        </button>
        <button
          type="button"
          aria-pressed={tool === "eraser"}
          disabled={disabled}
          onClick={() => onToolChange("eraser")}
          className={`${BTN_BASE} ${tool === "eraser" ? BTN_ACTIVE : BTN_IDLE}`}
        >
          <Eraser aria-hidden className="size-3.5 shrink-0" />
          <span>橡皮擦</span>
        </button>

        <div className="flex items-center gap-1" role="group" aria-label="画笔颜色">
          {PEN_SWATCHES.map((swatch) => {
            const active = tool === "pen" && color === swatch.value;
            return (
              <button
                key={swatch.value}
                type="button"
                aria-label={swatch.label}
                title={swatch.label}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => {
                  onColorChange(swatch.value);
                  onToolChange("pen");
                }}
                className={`${BTN_BASE} px-2 ${active ? BTN_ACTIVE : BTN_IDLE}`}
              >
                <span
                  aria-hidden
                  className="size-3.5 rounded-full border border-black/15"
                  style={{ backgroundColor: swatch.hex }}
                />
                <span>{swatch.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1" role="group" aria-label="笔迹粗细">
          {PEN_SIZES.map((item) => {
            const active = tool === "pen" && size === item.value;
            return (
              <button
                key={item.value}
                type="button"
                aria-label={`粗细：${item.label}`}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => {
                  onSizeChange(item.value);
                  onToolChange("pen");
                }}
                className={`${BTN_BASE} px-2 ${active ? BTN_ACTIVE : BTN_IDLE}`}
              >
                <span
                  aria-hidden
                  className="rounded-full bg-current"
                  style={{ width: `${item.dotPx}px`, height: `${item.dotPx}px` }}
                />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {allowFingerWriting ? (
          <SessionPrefToggleButton
            disabled={disabled}
            className={`${BTN_BASE} ${BTN_IDLE}`}
          />
        ) : null}

        {onBackgroundChange && background !== undefined ? (
          <div className="flex items-center gap-1" role="group" aria-label="背景纸纹">
            {PAPER_BACKGROUNDS.map((bg) => {
              const active = background === bg.value;
              return (
                <button
                  key={bg.value}
                  type="button"
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => onBackgroundChange(bg.value)}
                  className={`${BTN_BASE} px-2 ${active ? BTN_ACTIVE : BTN_IDLE}`}
                >
                  {bg.label}
                </button>
              );
            })}
          </div>
        ) : null}

        {onAddPage ? (
          <button
            type="button"
            disabled={disabled || !canAddPage}
            onClick={onAddPage}
            className={`${BTN_BASE} ${BTN_IDLE}`}
          >
            <Plus aria-hidden className="size-3.5 shrink-0" />
            <span>+ 加一页</span>
          </button>
        ) : null}

        <button
          type="button"
          aria-label="撤销"
          disabled={disabled || !canUndo}
          onClick={onUndo}
          className={`${BTN_BASE} ${BTN_IDLE}`}
        >
          <Undo2 aria-hidden className="size-3.5 shrink-0" />
          <span>撤销</span>
        </button>
        <button
          type="button"
          aria-label="重做"
          disabled={disabled || !canRedo}
          onClick={onRedo}
          className={`${BTN_BASE} ${BTN_IDLE}`}
        >
          <Redo2 aria-hidden className="size-3.5 shrink-0" />
          <span>重做</span>
        </button>

        {confirmingClear ? (
          <div className="flex items-center gap-1" role="group" aria-label="确认清空操作">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setConfirmingClear(false);
                onClearRequest();
              }}
              className={`${BTN_BASE} border-destructive bg-destructive text-destructive-foreground`}
            >
              确认清空？
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => setConfirmingClear(false)}
              className={`${BTN_BASE} ${BTN_IDLE}`}
            >
              取消
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setConfirmingClear(true)}
            className={`${BTN_BASE} ${BTN_IDLE} text-destructive`}
          >
            <Trash2 aria-hidden className="size-3.5 shrink-0" />
            <span>{clearLabel}</span>
          </button>
        )}

        {onToggleFullscreen ? (
          <button
            type="button"
            aria-pressed={Boolean(fullscreen)}
            onClick={onToggleFullscreen}
            className={`${BTN_BASE} ${fullscreen ? BTN_ACTIVE : BTN_IDLE}`}
          >
            {fullscreen ? (
              <Minimize2 aria-hidden className="size-3.5 shrink-0" />
            ) : (
              <Maximize2 aria-hidden className="size-3.5 shrink-0" />
            )}
            <span>{fullscreen ? "退出全屏" : "全屏书写"}</span>
          </button>
        ) : null}

        {extraActions}
      </div>
    </div>
  );
}
