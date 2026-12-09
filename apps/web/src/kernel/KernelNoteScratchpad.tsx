import {
  INK_LOGICAL_WIDTH,
  NOTE_MAX_DELETED_POINTS,
  NOTE_PAPER_HEIGHT_MAX,
  type InkDoc,
  type NoteBackground,
  type NoteDoc,
} from '@tutor/contract';
import { Columns2, Maximize2, Rows2 } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import type { InkEngine } from '@/features/ink/engine/ink-engine';
import { PaperEditor } from '@/features/ink/PaperEditor';
import { PaperPresentation } from '@/features/ink/PaperPresentation';

export type ScratchpadLayoutMode = 'bottom' | 'side' | 'fullscreen';

const LAYOUT_OPTIONS: ReadonlyArray<{
  readonly value: ScratchpadLayoutMode;
  readonly label: string;
}> = [
  { value: 'bottom', label: '下方展开' },
  { value: 'side', label: '右侧并排' },
  { value: 'fullscreen', label: '全屏对照' },
];

const LAYOUT_BTN_BASE =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors';
const LAYOUT_BTN_IDLE =
  'border-[var(--border-control)] bg-card text-foreground hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]';
const LAYOUT_BTN_ACTIVE =
  'border-primary bg-[var(--surface-selected)] text-primary shadow-2xs';

function noteDocToAtramentDoc(doc: NoteDoc): InkDoc {
  return {
    engine: 'atrament',
    version: 1,
    data: {
      width: INK_LOGICAL_WIDTH,
      strokes: doc.ink.strokes,
      ...(doc.ink.deleted && doc.ink.deleted.length > 0 ? { deleted: doc.ink.deleted } : {}),
    },
    updatedAt: doc.ink.strokes.length + (doc.ink.deleted?.length ?? 0),
  };
}

function noteSignature(doc: NoteDoc): string {
  return JSON.stringify([
    doc.background,
    doc.paperHeightLogical,
    doc.ink.strokes.map((s) => [s.id ?? '', s.points.length]),
    doc.ink.deleted?.length ?? 0,
  ]);
}

export interface KernelNoteScratchpadProps {
  readonly document: NoteDoc;
  readonly inputEnabled: boolean;
  readonly layout: ScratchpadLayoutMode;
  readonly onLayoutChange: (next: ScratchpadLayoutMode) => void;
  readonly onDocumentChange: (updater: (current: NoteDoc) => NoteDoc) => void;
  readonly stemPreview?: ReactNode | undefined;
  readonly statusNode?: ReactNode | undefined;
  readonly actionSlot?: ReactNode | undefined;
  readonly limitError?: boolean | undefined;
  readonly hasPendingMutation?: boolean | undefined;
}

/**
 * 多形态草稿演算纸（继承 V2 NoteLayer，纯组合 PaperEditor 与 PaperPresentation）：
 * - 支持「下方展开 (bottom) / 右侧并排 (side) / 全屏对照 (fullscreen)」三布局；
 * - 支持方格/横线/白纸背景切换、近底自动加高与实时笔画数回传。
 */
export function KernelNoteScratchpad({
  document: doc,
  inputEnabled,
  layout,
  onLayoutChange,
  onDocumentChange,
  stemPreview,
  statusNode,
  actionSlot,
  limitError = false,
  hasPendingMutation = false,
}: KernelNoteScratchpadProps) {
  const engineRef = useRef<InkEngine | null>(null);
  const initialAtrament = useMemo(() => noteDocToAtramentDoc(doc), []);
  const lastAppliedSigRef = useRef<string>(noteSignature(doc));
  const previousNonFullscreenRef = useRef<'bottom' | 'side'>(
    layout === 'side' ? 'side' : 'bottom',
  );
  if (layout === 'bottom' || layout === 'side') {
    previousNonFullscreenRef.current = layout;
  }

  useEffect(() => {
    const incomingSig = noteSignature(doc);
    if (incomingSig === lastAppliedSigRef.current) return;
    lastAppliedSigRef.current = incomingSig;
    engineRef.current?.load(noteDocToAtramentDoc(doc));
  }, [doc]);

  const handleBackgroundChange = (nextBg: NoteBackground) => {
    onDocumentChange((current) => ({ ...current, background: nextBg }));
  };

  const handleLogicalHeightChange = (nextHeight: number) => {
    const clamped = Math.min(NOTE_PAPER_HEIGHT_MAX, Math.max(200, Math.round(nextHeight)));
    onDocumentChange((current) => ({ ...current, paperHeightLogical: clamped }));
  };

  const isFullscreen = layout === 'fullscreen';

  return (
    <section
      aria-label="本题独立演算纸"
      data-scratchpad-layout={layout}
      className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">
            本题独立演算纸
            {doc.ink.strokes.length > 0 ? ` · ${doc.ink.strokes.length} 笔` : ''}
          </span>
          {statusNode}
        </div>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="演算纸布局切换">
          {LAYOUT_OPTIONS.map((opt) => {
            const active = layout === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => onLayoutChange(opt.value)}
                className={`${LAYOUT_BTN_BASE} ${active ? LAYOUT_BTN_ACTIVE : LAYOUT_BTN_IDLE}`}
              >
                {opt.value === 'bottom' ? (
                  <Rows2 aria-hidden className="size-3.5 shrink-0" />
                ) : opt.value === 'side' ? (
                  <Columns2 aria-hidden className="size-3.5 shrink-0" />
                ) : (
                  <Maximize2 aria-hidden className="size-3.5 shrink-0" />
                )}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {hasPendingMutation ? (
        <p className="text-xs text-muted-foreground">提交时仅封存云端已确认的版本。</p>
      ) : null}
      {limitError ? (
        <p role="alert" className="text-xs text-destructive">本题演算纸已达笔迹上限。</p>
      ) : null}
      {actionSlot}

      <PaperPresentation
        fullscreen={isFullscreen}
        label="独立演算纸画布"
        heading="独立演算纸 · 全屏对照"
        contextLabel="题干对照（点击折叠或展开）"
        context={stemPreview}
        onClose={() => onLayoutChange(previousNonFullscreenRef.current)}
      >
        <PaperEditor
          label="独立演算纸画布"
          initial={initialAtrament}
          engineRef={engineRef}
          inputEnabled={inputEnabled}
          allowFingerWriting
          background={doc.background}
          onBackgroundChange={handleBackgroundChange}
          paperHeightLogical={doc.paperHeightLogical}
          maxPaperHeightLogical={NOTE_PAPER_HEIGHT_MAX}
          onPaperHeightLogicalChange={handleLogicalHeightChange}
          maxDeletedPoints={NOTE_MAX_DELETED_POINTS}
          clearLabel="清空"
          onClearRequest={() => engineRef.current?.clear()}
          fullscreen={isFullscreen}
          onToggleFullscreen={() =>
            onLayoutChange(isFullscreen ? previousNonFullscreenRef.current : 'fullscreen')
          }
          onDocChange={(nextInkDoc, reason) => {
            if (reason === 'load' || nextInkDoc.engine !== 'atrament') return;
            onDocumentChange((current) => {
              const nextNote: NoteDoc = {
                ...current,
                ink: {
                  width: INK_LOGICAL_WIDTH,
                  strokes: nextInkDoc.data.strokes,
                  ...(nextInkDoc.data.deleted && nextInkDoc.data.deleted.length > 0
                    ? { deleted: nextInkDoc.data.deleted }
                    : {}),
                },
              };
              lastAppliedSigRef.current = noteSignature(nextNote);
              return nextNote;
            });
          }}
        />
      </PaperPresentation>
    </section>
  );
}
