/**
 * 题目笔记本历史订正与补充稿只读手写笔迹预览原语（`B-M3`）：
 * - 支持内联 `NoteDoc` / `InkDoc` / 矢量笔画数组的即时只读渲染；
 * - 支持历史 `NoteRecordMeta.currentVersionId` 的按需点开加载（初始挂载零旧版笔记请求）；
 * - 支持 V3 订正演算纸（`GET /api/v3/scratch-drafts/:runId/:nodeId?phase=correction` 及账号隔离本机保险库兜底）只读回显。
 */
import {
  type NoteBackground,
  type NotebookKernelEvidence,
  type NoteDoc,
  type NoteRecordMeta,
  noteDocSchema,
} from "@tutor/contract";
import { PenLine } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { getInkAccountSwitchEpoch } from "@/features/ink/annotation-brush-preset-store";
import {
  type EvidenceStroke,
  KernelEvidenceCanvas,
} from "@/features/ink/components/ink-evidence-canvas";
import { useInkProfileSelection } from "@/features/ink/ink-profile-store";
import { useExtendedPracticePreference } from "@/features/practice-prefs/practice-preference-store";
import { useOptionalPortalRuntime } from "@/features/runtime/portal-runtime";
import { inkDraftVault } from "@/kernel/ink-vault/ink-draft-vault";
import {
  type CorrectionPadScopeInput,
  correctionPadStorageKey,
  mergeCorrectionPadNoteDocs,
  readStoredCorrectionPadRecord,
} from "@/kernel/KernelCorrectionWorkspace";

export interface ReadableInkPreview {
  readonly width: number;
  readonly height: number;
  readonly background: NoteBackground;
  readonly strokes: readonly EvidenceStroke[];
}

const loosePointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  p: z.number().finite().optional(),
  pressure: z.number().finite().optional(),
  t: z.number().finite().optional(),
  timestampMs: z.number().finite().optional(),
});

const looseStrokeSchema = z.object({
  tool: z.enum(["pen", "highlighter"]).optional(),
  color: z.string().min(1).optional(),
  weight: z.number().positive().optional(),
  width: z.number().positive().optional(),
  deleted: z.boolean().optional(),
  points: z.array(loosePointSchema).min(1),
});

const cloudCorrectionPadReadSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    revision: z.number().int().nonnegative(),
    document: noteDocSchema.nullable(),
  }),
});

function notePaperStyle(height: number, background: NoteBackground) {
  return {
    aspectRatio: `1000/${Math.max(200, height)}`,
    backgroundColor: "var(--paper-surface, #f1efe9)",
    backgroundImage:
      background === "white"
        ? "none"
        : background === "line"
          ? "linear-gradient(to bottom, #0002 1px, transparent 1px)"
          : "linear-gradient(to bottom, #0002 1px, transparent 1px), linear-gradient(to right, #0002 1px, transparent 1px)",
    backgroundSize: `2% ${2000 / Math.max(200, height)}%`,
  };
}

function noteDocToPreview(doc: NoteDoc): ReadableInkPreview | null {
  if (doc.ink.strokes.length === 0) return null;
  return {
    width: doc.ink.width,
    height: doc.paperHeightLogical,
    background: doc.background,
    strokes: doc.ink.strokes,
  };
}

export function extractNotebookInkPreview(raw: unknown): ReadableInkPreview | null {
  if (typeof raw !== "object" || raw === null) return null;

  const directNote = noteDocSchema.safeParse(raw);
  if (directNote.success) return noteDocToPreview(directNote.data);

  const nestedDoc: unknown = Reflect.get(raw, "document");
  if (nestedDoc !== undefined && nestedDoc !== null) {
    const parsedDoc = noteDocSchema.safeParse(nestedDoc);
    if (parsedDoc.success) return noteDocToPreview(parsedDoc.data);
    const rec = extractNotebookInkPreview(nestedDoc);
    if (rec) return rec;
  }

  for (const wrapperKey of ["data", "value", "ink"] as const) {
    const child: unknown = Reflect.get(raw, wrapperKey);
    if (typeof child === "object" && child !== null && !Array.isArray(child)) {
      const rec = extractNotebookInkPreview(child);
      if (rec) return rec;
    }
  }

  const rawStrokes: unknown = Reflect.get(raw, "strokes");
  if (Array.isArray(rawStrokes)) {
    const parsedStrokes = z.array(looseStrokeSchema).safeParse(rawStrokes);
    if (parsedStrokes.success) {
      let maxY = 0;
      const strokes: EvidenceStroke[] = [];
      for (const s of parsedStrokes.data) {
        if (s.deleted === true) continue;
        const points = s.points.map((pt) => {
          if (pt.y > maxY) maxY = pt.y;
          return {
            x: pt.x,
            y: pt.y,
            p: pt.p ?? pt.pressure ?? 0.5,
            t: Math.max(0, pt.t ?? pt.timestampMs ?? 0),
          };
        });
        strokes.push({
          tool: s.tool ?? "pen",
          color: s.color ?? "#1f2328",
          weight: s.weight ?? s.width ?? 2.5,
          points,
        });
      }
      if (strokes.length === 0) return null;
      const rawHeight: unknown = Reflect.get(raw, "paperHeightLogical") ?? Reflect.get(raw, "height");
      const height =
        typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight >= 200
          ? Math.min(4000, Math.round(rawHeight))
          : Math.min(4000, Math.max(400, Math.ceil(maxY + 64)));
      const rawBg: unknown = Reflect.get(raw, "background");
      const background: NoteBackground =
        rawBg === "white" || rawBg === "line" || rawBg === "grid" ? rawBg : "grid";
      return { width: 1000, height, background, strokes };
    }
  }
  return null;
}

export function NotebookReadOnlyInkPreview({
  preview,
  label,
}: {
  readonly preview: ReadableInkPreview;
  readonly label: string;
}) {
  return (
    <div
      data-slot="notebook-readonly-ink"
      className="w-full overflow-hidden rounded-md border border-[var(--border-hairline)]"
      style={notePaperStyle(preview.height, preview.background)}
    >
      <KernelEvidenceCanvas
        width={preview.width}
        height={preview.height}
        strokes={preview.strokes}
        label={label}
        className="block h-full w-full"
      />
    </div>
  );
}

export function HistoricalNoteVersionInkBlock({
  row,
  label,
}: {
  readonly row: NoteRecordMeta;
  readonly label: string;
}) {
  const inlinePreview = useMemo(() => extractNotebookInkPreview(row), [row]);
  const [fetchedPreview, setFetchedPreview] = useState<ReadableInkPreview | null>(null);
  const [fetchState, setFetchState] = useState<"idle" | "loading" | "empty" | "error">("idle");

  if (inlinePreview) {
    return <NotebookReadOnlyInkPreview preview={inlinePreview} label={label} />;
  }
  if (fetchedPreview) {
    return <NotebookReadOnlyInkPreview preview={fetchedPreview} label={label} />;
  }
  if (!row.currentVersionId) {
    return null;
  }

  const versionId = row.currentVersionId;
  const loadVersionDetail = async () => {
    setFetchState("loading");
    try {
      const res = await fetch(
        `/api/student/note-versions/${encodeURIComponent(versionId)}`,
        {
          credentials: "include",
          headers: { "x-portal": "student" },
        },
      );
      if (res.status === 404) {
        setFetchState("empty");
        return;
      }
      if (!res.ok) {
        setFetchState("error");
        return;
      }
      const preview = extractNotebookInkPreview(await res.json());
      if (preview) {
        setFetchedPreview(preview);
        setFetchState("idle");
      } else {
        setFetchState("empty");
      }
    } catch {
      setFetchState("error");
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      {fetchState === "empty" ? (
        <p className="text-xs text-muted-foreground">
          该历史版本未保留矢量笔迹快照，可进入本轮结果页核对。
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={fetchState === "loading"}
            onClick={() => void loadVersionDetail()}
            className="min-h-11 gap-1.5 text-xs"
          >
            <PenLine aria-hidden className="size-3.5" />
            <span>
              {fetchState === "loading"
                ? "正在读取历史手写笔迹…"
                : fetchState === "error"
                  ? "重试读取历史手写笔迹"
                  : "查看历史手写笔迹"}
            </span>
          </Button>
          {fetchState === "error" ? (
            <span role="status" className="text-xs text-destructive">
              历史手写笔迹读取失败，请稍后重试。
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function useRoundCorrectionPadPreview(
  kernelEvidence: NotebookKernelEvidence | null | undefined,
  scope?: CorrectionPadScopeInput | string | null,
): { readonly preview: ReadableInkPreview | null; readonly revision: number } {
  const runId = kernelEvidence?.runId;
  const nodeId = kernelEvidence?.nodeId;
  const runtime = useOptionalPortalRuntime();
  const extendedPref = useExtendedPracticePreference();
  const inkProfileSel = useInkProfileSelection();
  const inkEpoch = getInkAccountSwitchEpoch();

  const effectiveScope = useMemo<CorrectionPadScopeInput>(() => {
    if (typeof scope === "string") {
      return scope.startsWith("[") ? { localScope: scope } : { accountId: scope };
    }
    return {
      localScope: scope?.localScope,
      namespaceId: scope?.namespaceId,
      accountId: scope?.accountId ?? runtime?.subject?.id ?? extendedPref.accountId ?? undefined,
    };
  }, [extendedPref.accountId, runtime?.subject?.id, scope]);

  const storageScopeKey = useMemo(
    () => (runId && nodeId ? correctionPadStorageKey(runId, nodeId, effectiveScope) : ""),
    [effectiveScope, inkEpoch, inkProfileSel.profileId, nodeId, runId],
  );

  const [result, setResult] = useState<{
    readonly key: string;
    readonly preview: ReadableInkPreview | null;
    readonly revision: number;
  }>({ key: "", preview: null, revision: 0 });

  useEffect(() => {
    if (!runId || !nodeId || !storageScopeKey) return;
    const ac = new AbortController();
    void (async () => {
      await inkDraftVault.ensureHydrated().catch(() => {});
      if (ac.signal.aborted) return;

      const localRecord = readStoredCorrectionPadRecord(runId, nodeId, effectiveScope);
      const localFallback = localRecord ? noteDocToPreview(localRecord.document) : null;

      try {
        const res = await fetch(
          `/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}?phase=correction`,
          {
            credentials: "include",
            headers: { "x-portal": "student" },
            signal: ac.signal,
          },
        );
        if (ac.signal.aborted) return;
        if (!res.ok) {
          if (localFallback) {
            setResult({ key: storageScopeKey, preview: localFallback, revision: localRecord?.revision ?? 0 });
          }
          return;
        }
        const json: unknown = await res.json();
        if (ac.signal.aborted) return;

        const cloudParsed = cloudCorrectionPadReadSchema.safeParse(json);
        if (cloudParsed.success) {
          const { revision, document: cloudDoc } = cloudParsed.data.value;
          if (cloudDoc !== null) {
            const effectiveDoc =
              localRecord?.dirty === true
                ? mergeCorrectionPadNoteDocs(localRecord.document, cloudDoc)
                : cloudDoc;
            setResult({ key: storageScopeKey, preview: noteDocToPreview(effectiveDoc), revision });
            return;
          }
          if (revision > 0) {
            const preview = localRecord?.dirty === true ? localFallback : null;
            setResult({ key: storageScopeKey, preview, revision });
            return;
          }
          setResult({ key: storageScopeKey, preview: localFallback, revision: 0 });
          return;
        }

        const valObj: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "value") : undefined;
        const revRaw: unknown = typeof valObj === "object" && valObj !== null ? Reflect.get(valObj, "revision") : 0;
        const revision = typeof revRaw === "number" && Number.isInteger(revRaw) && revRaw > 0 ? revRaw : 0;
        const hasCloudDocObj =
          typeof valObj === "object" &&
          valObj !== null &&
          typeof Reflect.get(valObj, "document") === "object" &&
          Reflect.get(valObj, "document") !== null;
        const extracted = extractNotebookInkPreview(json);
        const preview =
          extracted ??
          (revision > 0 || hasCloudDocObj
            ? (localRecord?.dirty === true ? localFallback : null)
            : localFallback);
        setResult({ key: storageScopeKey, preview, revision });
      } catch {
        if (!ac.signal.aborted && localFallback) {
          setResult({ key: storageScopeKey, preview: localFallback, revision: localRecord?.revision ?? 0 });
        }
      }
    })();
    return () => ac.abort();
  }, [effectiveScope, nodeId, runId, storageScopeKey]);

  if (!storageScopeKey || result.key !== storageScopeKey) {
    return { preview: null, revision: 0 };
  }
  return { preview: result.preview, revision: result.revision };
}
