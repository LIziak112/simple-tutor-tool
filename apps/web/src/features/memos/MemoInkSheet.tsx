import type { InkDoc } from "@tutor/contract";
import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import type { InkEngine } from "@/features/ink/engine/ink-engine";
import { PaperEditor } from "@/features/ink/PaperEditor";
import { renderInkSnapshot } from "@/features/ink/render-ink-snapshot";
import { UI_COPY } from "@/lib/copy";

/**
 * 手写随笔（模块 5 第一步）：抽屉里一张纸（复用 PaperEditor 笔迹能力——Pencil /
 * 手指、撤销、橡皮、颜色粗细同作答纸），「完成」把笔迹渲染成 PNG 交给调用方入队。
 * 随笔只存快照 PNG（原始随笔不可变、不需要再编辑），矢量不上传。
 * PR-9 防误触：当纸面已有未保存手写笔迹时，拦截抽屉关闭/取消，需二次确认才放弃笔迹。
 */
export default function MemoInkSheet({
  open,
  onOpenChange,
  onComplete,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete: (png: Blob) => void;
}) {
  const engineRef = useRef<InkEngine | null>(null);
  const [doc, setDoc] = useState<InkDoc | null>(null);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const hasStrokes =
    doc !== null &&
    (doc.engine === "atrament"
      ? doc.data.strokes.length > 0
      : doc.data.scene.elements.length > 0);

  function resetDraftState(): void {
    engineRef.current?.clear();
    setDoc(null);
    setError(null);
    setConfirmDiscardOpen(false);
  }

  function handleRequestOpenChange(nextOpen: boolean): void {
    if (nextOpen) {
      setConfirmDiscardOpen(false);
      onOpenChange(true);
      return;
    }
    if (rendering) return;
    if (hasStrokes) {
      setConfirmDiscardOpen(true);
      return;
    }
    resetDraftState();
    onOpenChange(false);
  }

  function confirmDiscardAndClose(): void {
    resetDraftState();
    onOpenChange(false);
  }

  async function finish(): Promise<void> {
    const current = engineRef.current?.getData() ?? doc;
    if (current === null) return;
    setRendering(true);
    setError(null);
    setConfirmDiscardOpen(false);
    try {
      const png = await renderInkSnapshot(current);
      resetDraftState();
      onComplete(png);
    } catch (err) {
      setError(err instanceof Error ? err.message : "手写内容渲染失败，请重试");
    } finally {
      setRendering(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={handleRequestOpenChange}>
      <SheetContent closeLabel="关闭手写随笔" className="gap-3 p-4">
        <SheetHeader className="pr-12">
          <SheetTitle>手写随笔</SheetTitle>
          <SheetDescription>
            写完点「完成」，保存为一张图片；原稿不可再改，想补充就再记一条。
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PaperEditor
            label="手写随笔纸面"
            engineRef={engineRef}
            onDocChange={(next) => {
              setDoc(next);
              const nextHasStrokes =
                next.engine === "atrament"
                  ? next.data.strokes.length > 0
                  : next.data.scene.elements.length > 0;
              if (!nextHasStrokes) {
                setConfirmDiscardOpen(false);
              }
            }}
            inputEnabled
            allowFingerWriting
            background="white"
            clearLabel="清空纸面"
            onClearRequest={() => {
              engineRef.current?.clear();
              setDoc(null);
              setConfirmDiscardOpen(false);
            }}
            initialHeight={480}
          />
        </div>
        {confirmDiscardOpen && hasStrokes && (
          <div
            role="alertdialog"
            aria-label={UI_COPY.memoGuards.discardInkTitle}
            className="flex flex-col gap-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3 text-xs"
          >
            <p className="font-medium text-foreground">
              {UI_COPY.memoGuards.discardInkTitle}
            </p>
            <p className="text-muted-foreground">
              {UI_COPY.memoGuards.discardInkHint}
            </p>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
                onClick={() => setConfirmDiscardOpen(false)}
              >
                {UI_COPY.memoGuards.continueWritingAction}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
                onClick={confirmDiscardAndClose}
              >
                {UI_COPY.memoGuards.confirmDiscardInkAction}
              </Button>
            </div>
          </div>
        )}
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={rendering}
            onClick={() => handleRequestOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            disabled={!hasStrokes || rendering}
            onClick={() => void finish()}
          >
            {rendering && (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            )}
            完成
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
