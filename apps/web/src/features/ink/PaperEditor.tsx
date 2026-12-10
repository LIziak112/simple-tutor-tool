import type { NoteBackground, QuestionProcessFinish } from "@tutor/contract";
import { Check, Maximize2, Minimize2, Plus } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type {
  InkChangeReason,
  InkDoc,
  InkEngine,
  InkPenColor,
  InkPenSize,
} from "./engine/ink-engine";
import {
  computeAutoGrownLogicalHeight,
  DEFAULT_GROW_STEP_LOGICAL,
  DEFAULT_PAPER_HEIGHT_LOGICAL,
  HeadlessPaperPad,
  MAX_PAPER_HEIGHT_LOGICAL,
  supportsCanvas2d,
} from "./HeadlessPaperPad";
import { InkPad, SessionPrefToggleButton } from "./InkPad";
import { useInkProfileSelection } from "./ink-profile-store";
import { NoteToolbar } from "./NoteToolbar";

export { computeAutoGrownLogicalHeight, MAX_PAPER_HEIGHT_LOGICAL };

const PAPER_BG_ITEMS: ReadonlyArray<{
  readonly value: NoteBackground;
  readonly label: string;
}> = [
  { value: "grid", label: "方格" },
  { value: "line", label: "横线" },
  { value: "white", label: "白纸" },
];

/** 草稿与正式作答共用纸面和精简 NoteToolbar，正文由调用方各自保存。 */
export function PaperEditor({
  label,
  initial,
  engineRef,
  onDocChange,
  inputEnabled,
  paperHeight,
  paperHeightLogical,
  maxPaperHeightLogical = MAX_PAPER_HEIGHT_LOGICAL,
  onPaperHeightLogicalChange,
  background = "grid",
  onBackgroundChange,
  compact = true,
  clearLabel = "清空",
  menuExtras,
  toolbarExtras,
  onClearRequest,
  onEngineRebuild,
  maxDeletedPoints,
  showToolbar = true,
  mountPad = true,
  initialHeight,
  moreTitle = "更多（重做/颜色/粗细/清空）",
  allowFingerWriting = false,
  fullscreen,
  onToggleFullscreen,
}: {
  label: string;
  initial?: InkDoc | undefined;
  engineRef: React.RefObject<InkEngine | null>;
  onDocChange: (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => void;
  inputEnabled: boolean;
  paperHeight?: number | undefined;
  paperHeightLogical?: number | undefined;
  maxPaperHeightLogical?: number | undefined;
  onPaperHeightLogicalChange?:
    | ((nextLogicalHeight: number) => void)
    | undefined;
  background?: NoteBackground;
  onBackgroundChange?: ((nextBg: NoteBackground) => void) | undefined;
  compact?: boolean;
  clearLabel: string;
  menuExtras?: ReactNode;
  toolbarExtras?: ReactNode;
  onClearRequest(): void;
  onEngineRebuild?: (() => void) | undefined;
  maxDeletedPoints?: number | undefined;
  showToolbar?: boolean;
  mountPad?: boolean;
  initialHeight?: number | undefined;
  moreTitle?: string;
  allowFingerWriting?: boolean;
  fullscreen?: boolean | undefined;
  onToggleFullscreen?: (() => void) | undefined;
}) {
  const profile = useInkProfileSelection();
  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [color, setColor] = useState<InkPenColor>(profile.config.color);
  const [size, setSize] = useState<InkPenSize>(profile.config.size);
  const [history, setHistory] = useState({ undo: false, redo: false });
  const [generation, setGeneration] = useState(0);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const hasCanvas2d = useMemo(() => supportsCanvas2d(), []);
  const hostRef = useRef<HTMLDivElement>(null);
  const [hostWidth, setHostWidth] = useState(0);

  const clampedMaxLogical = Math.min(
    MAX_PAPER_HEIGHT_LOGICAL,
    Math.max(400, maxPaperHeightLogical),
  );
  const [internalLogicalHeight, setInternalLogicalHeight] = useState<number>(
    () =>
      Math.min(
        clampedMaxLogical,
        paperHeightLogical ?? DEFAULT_PAPER_HEIGHT_LOGICAL,
      ),
  );

  useEffect(() => {
    if (paperHeightLogical !== undefined) {
      setInternalLogicalHeight(
        Math.min(clampedMaxLogical, Math.max(200, paperHeightLogical)),
      );
    }
  }, [clampedMaxLogical, paperHeightLogical]);

  const effectiveLogicalHeight = Math.min(
    clampedMaxLogical,
    paperHeightLogical ?? internalLogicalHeight,
  );

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => setHostWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setColor(profile.config.color);
    setSize(profile.config.size);
  }, [profile.config]);

  useEffect(() => {
    if (!inputEnabled) setConfirmClearOpen(false);
  }, [inputEnabled]);

  useEffect(() => {
    engineRef.current?.setTool(
      tool === "pen" ? { type: "pen", color, size } : { type: "eraser" },
    );
    setHistory({
      undo: engineRef.current?.canUndo() ?? false,
      redo: engineRef.current?.canRedo() ?? false,
    });
  }, [tool, color, size, engineRef, generation, inputEnabled]);

  const applyLogicalHeight = (nextLogical: number) => {
    const clamped = Math.min(
      clampedMaxLogical,
      Math.max(200, Math.round(nextLogical)),
    );
    if (clamped === effectiveLogicalHeight) return;
    setInternalLogicalHeight(clamped);
    onPaperHeightLogicalChange?.(clamped);
  };

  const canGrowByMenu =
    paperHeightLogical !== undefined ||
    onPaperHeightLogicalChange !== undefined;
  const resolvedCssHeight =
    paperHeight ??
    (canGrowByMenu
      ? Math.round(
          ((hostWidth > 0 ? hostWidth : 750) * effectiveLogicalHeight) / 1000,
        )
      : undefined);

  const handleEngineDocChange = (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => {
    if (reason === "stroke") {
      const grown = computeAutoGrownLogicalHeight(
        doc,
        effectiveLogicalHeight,
        clampedMaxLogical,
      );
      if (grown > effectiveLogicalHeight) {
        applyLogicalHeight(grown);
      }
    }
    onDocChange(doc, reason, finish);
    setHistory({
      undo: engineRef.current?.canUndo() ?? false,
      redo: engineRef.current?.canRedo() ?? false,
    });
  };

  const callerExtras = toolbarExtras ?? menuExtras;
  const hasBuiltInExtras =
    onBackgroundChange !== undefined ||
    canGrowByMenu ||
    onToggleFullscreen !== undefined;
  const combinedMenuExtras =
    hasBuiltInExtras || callerExtras ? (
      <>
        {onBackgroundChange
          ? PAPER_BG_ITEMS.map((item) => (
              <DropdownMenuItem
                key={item.value}
                role="menuitemradio"
                aria-checked={background === item.value}
                onSelect={() => onBackgroundChange(item.value)}
              >
                <Check
                  aria-hidden
                  className={background === item.value ? "visible" : "invisible"}
                />
                纸纹：{item.label}
              </DropdownMenuItem>
            ))
          : null}
        {onBackgroundChange && (canGrowByMenu || onToggleFullscreen) ? (
          <DropdownMenuSeparator />
        ) : null}
        {canGrowByMenu ? (
          <DropdownMenuItem
            disabled={effectiveLogicalHeight >= clampedMaxLogical}
            onSelect={() =>
              applyLogicalHeight(
                effectiveLogicalHeight + DEFAULT_GROW_STEP_LOGICAL,
              )
            }
          >
            <Plus aria-hidden />
            加一页
          </DropdownMenuItem>
        ) : null}
        {onToggleFullscreen ? (
          <DropdownMenuItem onSelect={onToggleFullscreen}>
            {fullscreen ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
            {fullscreen ? "退出全屏" : "全屏书写"}
          </DropdownMenuItem>
        ) : null}
        {hasBuiltInExtras && callerExtras ? <DropdownMenuSeparator /> : null}
        {callerExtras}
      </>
    ) : undefined;

  return (
    <div
      ref={hostRef}
      data-slot="paper-editor"
      data-paper-height-logical={effectiveLogicalHeight}
      className="flex min-w-0 flex-col gap-2"
    >
      {showToolbar ? (
        <div inert={!inputEnabled}>
          <NoteToolbar
            compact={compact}
            label={label}
            tool={tool}
            onToolChange={setTool}
            color={color}
            onColorChange={setColor}
            size={size}
            onSizeChange={setSize}
            canUndo={history.undo}
            canRedo={history.redo}
            onUndo={() => engineRef.current?.undo()}
            onRedo={() => engineRef.current?.redo()}
            onClearRequest={() => setConfirmClearOpen(true)}
            clearLabel={clearLabel}
            moreTitle={moreTitle}
            menuExtras={combinedMenuExtras}
            disabled={!inputEnabled}
            fingerToggle={
              allowFingerWriting ? (
                <SessionPrefToggleButton
                  disabled={!inputEnabled}
                  iconOnly={compact}
                  {...(compact ? { className: "size-11 shrink-0 p-0" } : {})}
                />
              ) : undefined
            }
          />
        </div>
      ) : null}
      {mountPad ? (
        hasCanvas2d ? (
          <InkPad
            engine="atrament"
            showToolbar={false}
            inputMode={allowFingerWriting ? "session" : "pen"}
            label={label}
            initial={initial}
            engineRef={engineRef}
            inputEnabled={inputEnabled}
            background={background}
            {...(initialHeight === undefined ? {} : { initialHeight })}
            {...(resolvedCssHeight === undefined
              ? {}
              : { paperHeight: resolvedCssHeight })}
            {...(maxDeletedPoints === undefined ? {} : { maxDeletedPoints })}
            onEngineRebuild={() => {
              setGeneration((value) => value + 1);
              onEngineRebuild?.();
            }}
            onDocChange={handleEngineDocChange}
          />
        ) : (
          <HeadlessPaperPad
            label={label}
            initial={initial}
            engineRef={engineRef}
            inputEnabled={inputEnabled}
            allowFingerWriting={allowFingerWriting}
            background={background}
            logicalHeight={effectiveLogicalHeight}
            maxDeletedPoints={maxDeletedPoints}
            onEngineRebuild={() => {
              setGeneration((value) => value + 1);
              onEngineRebuild?.();
            }}
            onDocChange={handleEngineDocChange}
          />
        )
      ) : null}
      <Dialog open={confirmClearOpen} onOpenChange={setConfirmClearOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{clearLabel}？</DialogTitle>
            <DialogDescription>
              将清除当前纸面的全部笔迹，清空后可用「撤销」恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              onClick={() => setConfirmClearOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="h-11"
              onClick={() => {
                setConfirmClearOpen(false);
                onClearRequest();
              }}
            >
              确认清空？
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
