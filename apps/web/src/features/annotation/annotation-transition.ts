/**
 * 题干标注纯函数状态机与视图派生（零 IDB / 队列依赖）：
 * 承载本地写笔、底图绑定、云端视图播种、上传回执与三类冲突（revision / mutation / layout）转移。
 */
import {
  ANNOTATION_BASE_PNG_MAX_BYTES,
  type AnnotationBasePreviewData,
  type AnnotationBaseRef,
  type AnnotationConflictCurrent,
  type AnnotationDoc,
  annotationDocSchema,
  type AnnotationReceipt,
  type AnnotationSurfaceLayout,
  annotationSurfaceLayoutCore,
  annotationSurfaceLayoutSchema,
  type AnnotationViewData,
} from "@tutor/contract";
import { randomUuid } from "@/lib/uuid";
import {
  type AnnotationConflictInfo,
  type AnnotationConflictKind,
  type AnnotationDeniedInfo,
  type AnnotationLocalRecord,
  annotationDocsEqual,
  emptyAnnotationDoc,
  freshRecord,
} from "./annotation-storage-codec";

export type AnnotationKeepLocalOutcome = "retained" | "rearm" | "none";

export interface AnnotationRecordView {
  resetVersion?: number;
  localBase: AnnotationLocalRecord["localBase"];
  doc: AnnotationDoc | null;
  local: "saving" | "saved" | "failed";
  localError: string | null;
  server: "denied" | "conflict" | "retained" | "uploading" | "dirty" | "synced";
  baseRevision: number;
  annotationId: string | null;
  sealedAt: string | null;
  base: AnnotationBaseRef | null;
  baseDisabledReason: string | null;
  pendingMutationId: string | null;
  conflict: AnnotationConflictInfo | null;
  retained: { reason: string } | null;
  denied: AnnotationDeniedInfo | null;
  docVersion: number;
}

/** 服务端维度派生：denied > conflict > retained > uploading > dirty > synced */
export function deriveAnnotationServerState(
  record: AnnotationLocalRecord,
  uploading: boolean,
): "denied" | "conflict" | "retained" | "uploading" | "dirty" | "synced" {
  if (record.denied !== null) return "denied";
  if (record.conflict !== null) return "conflict";
  if (record.retained !== null) return "retained";
  if (uploading) return "uploading";
  if (record.pending !== null) return "dirty";
  return "synced";
}

export function buildAnnotationRecordView(
  record: AnnotationLocalRecord,
  uploading: boolean,
): AnnotationRecordView {
  return {
    resetVersion: record.resetVersion ?? 0,
    doc: record.doc,
    local: record.local,
    localError: record.localError,
    server: deriveAnnotationServerState(record, uploading),
    baseRevision: record.baseRevision,
    annotationId: record.annotationId,
    sealedAt: record.sealedAt,
    base: record.base,
    baseDisabledReason: record.baseDisabledReason,
    pendingMutationId: record.pending?.mutationId ?? null,
    localBase: record.localBase,
    conflict: record.conflict,
    retained: record.retained,
    denied: record.denied,
    docVersion: record.docVersion,
  };
}

/** 只有从未编辑、未传、未绑定且无裁决事实的本机空预备可随题目版本重建。 */
export function canRebuildUnboundAnnotationBase(
  record: AnnotationLocalRecord,
): boolean {
  return (
    record.localBase !== null &&
    record.localBase.boundBaseId === undefined &&
    record.base === null &&
    record.pending === null &&
    record.annotationId === null &&
    record.baseRevision === 0 &&
    record.sealedAt === null &&
    record.conflict === null &&
    record.retained === null &&
    record.denied === null &&
    record.editedAt === 0 &&
    emptyAnnotationDoc(record.doc)
  );
}

export function assertAdoptableCloudBasePng(png: Blob): void {
  if (
    png.size === 0 ||
    png.size > ANNOTATION_BASE_PNG_MAX_BYTES ||
    png.type !== "image/png"
  )
    throw new Error("云端底图PNG为空、格式错误或超限");
}

export function applyWriteAnnotationDoc(
  record: AnnotationLocalRecord,
  doc: AnnotationDoc,
  mode?: "sealed-finalization",
  expectedFrozenAt?: string | null,
): void {
  if (record.sealedAt !== null && mode !== "sealed-finalization")
    throw new Error("本题圈画已封存，仅供查看");
  record.doc = doc;
  record.docVersion += 1;
  const token =
    expectedFrozenAt !== undefined
      ? expectedFrozenAt
      : record.pending?.expectedFrozenAt;
  record.pending = {
    mutationId: randomUuid(),
    doc,
    ...(token !== undefined ? { expectedFrozenAt: token } : {}),
  };
  record.editedAt = Date.now();
  if (record.sealedAt !== null) {
    record.retained = {
      reason: "本题圈画已封存，在途笔迹已保留在本机，云端封存稿未改动。",
    };
    return;
  }
  if (record.denied?.kind === "content") record.denied = null;
}

export function validateLocalAnnotationBase(
  base: NonNullable<AnnotationLocalRecord["localBase"]>,
  doc: AnnotationDoc,
): AnnotationSurfaceLayout {
  const layout = annotationSurfaceLayoutSchema.parse(base.layout);
  annotationDocSchema.parse(doc);
  if (
    base.png.size === 0 ||
    base.png.size > ANNOTATION_BASE_PNG_MAX_BYTES ||
    base.png.type !== "image/png"
  )
    throw new Error("本机底图PNG为空、格式错误或超限");
  if (
    doc.baseWidth !== Math.ceil(layout.cssWidth * layout.pixelRatio) ||
    doc.baseHeight !== Math.ceil(layout.cssHeight * layout.pixelRatio)
  )
    throw new Error("本机笔迹尺寸与布局不匹配");
  return layout;
}

export function applyWriteLocalAnnotationBase(
  record: AnnotationLocalRecord,
  base: NonNullable<AnnotationLocalRecord["localBase"]>,
  layout: AnnotationSurfaceLayout,
  doc: AnnotationDoc,
  downloaded?: { boundBaseId: string },
  expectedFrozenAt?: string | null,
): void {
  if (!downloaded && record.sealedAt !== null)
    throw new Error("本题圈画已封存，仅供查看");
  if (
    !downloaded &&
    record.localBase !== null &&
    !canRebuildUnboundAnnotationBase(record)
  )
    throw new Error("已有不可变原稿，不能覆盖");
  const previous = record.localBase?.layout ?? record.base?.layout;
  if (
    previous !== undefined &&
    JSON.stringify(previous) !== JSON.stringify(layout) &&
    !canRebuildUnboundAnnotationBase(record)
  )
    throw new Error("已有另一布局的本机稿，不能覆盖");
  if (record.base !== null && record.base.layout === undefined)
    throw new Error("旧版底图只能在原布局编辑");
  if (downloaded) {
    if (
      record.base?.state !== "ready" ||
      record.base.baseId !== downloaded.boundBaseId
    )
      throw new Error("下载期间底图已变化，请重新读取");
    record.localBase = {
      png: base.png,
      layout,
      boundBaseId: downloaded.boundBaseId,
      cloudCache: true,
    };
    if (record.doc.baseWidth === 0 && record.doc.strokes.length === 0) {
      record.doc = doc;
      record.docVersion += 1;
    }
    return;
  }
  if (record.base?.state === "ready")
    throw new Error("已有云端原稿，不能覆盖");
  if (record.pending !== null && !annotationDocsEqual(record.pending.doc, doc))
    throw new Error("已有待传笔迹，不能覆盖");
  if (record.editedAt > 0 && !annotationDocsEqual(record.doc, doc))
    throw new Error("已有本机笔迹，不能覆盖");
  record.localBase = { png: base.png, layout };
  record.doc = doc;
  record.docVersion += 1;
  if (!emptyAnnotationDoc(doc) && record.pending === null) {
    record.pending = {
      mutationId: randomUuid(),
      doc,
      ...(expectedFrozenAt !== undefined ? { expectedFrozenAt } : {}),
    };
    record.editedAt = Date.now();
  }
}

export function validateBasePreview(preview: AnnotationBasePreviewData): void {
  if (
    preview.base.layout !== undefined &&
    !annotationSurfaceLayoutSchema.safeParse(preview.base.layout).success
  )
    throw new Error("云端底图布局版本未知，原记录已保留，请更新后重试");
}

export function applyBasePreviewMutation(
  record: AnnotationLocalRecord,
  preview: AnnotationBasePreviewData,
  confirmedLocalPng?: Blob,
): void {
  if (confirmedLocalPng !== undefined) {
    if (
      record.localBase === null ||
      record.localBase.png !== confirmedLocalPng ||
      preview.base.state !== "ready" ||
      preview.base.layout === undefined ||
      JSON.stringify(annotationSurfaceLayoutCore(record.localBase.layout)) !==
        JSON.stringify(annotationSurfaceLayoutCore(preview.base.layout))
    )
      throw new Error("本机底图已更新，不能确认旧的布局绑定");
    record.localBase = {
      ...record.localBase,
      png: confirmedLocalPng,
      layout: preview.base.layout,
      boundBaseId: preview.base.baseId,
    };
  }
  record.base = preview.base;
  record.baseDisabledReason = null;
}

export function applyAdoptCloudBaseMutation(
  record: AnnotationLocalRecord,
  cloud: { png: Blob; boundBaseId: string },
  layout: AnnotationSurfaceLayout,
): void {
  if (
    record.base?.state !== "ready" ||
    record.base.baseId !== cloud.boundBaseId ||
    record.base.layout === undefined ||
    JSON.stringify(record.base.layout) !== JSON.stringify(layout)
  )
    throw new Error("云端底图已变化，请重新选择");
  record.localBase = {
    png: cloud.png,
    layout,
    boundBaseId: cloud.boundBaseId,
    cloudCache: true,
  };
}

export function applyBaseCompatibilityMutation(
  record: AnnotationLocalRecord,
  base: AnnotationBaseRef,
  resetVersion: number,
  guard: () => void,
): void {
  guard();
  if (record.sealedAt !== null)
    throw new Error("本题圈画已封存，不能补写布局证据");
  const local = record.localBase;
  if (
    (record.resetVersion ?? 0) !== resetVersion ||
    record.base?.baseId !== base.baseId ||
    !local ||
    local.boundBaseId !== base.baseId ||
    !base.layout?.compatibility ||
    JSON.stringify(annotationSurfaceLayoutCore(local.layout)) !==
      JSON.stringify(annotationSurfaceLayoutCore(base.layout))
  )
    throw new Error("圈画底图已变化，不能接收旧续写证据，请重试");
  const layout = annotationSurfaceLayoutSchema.parse(base.layout);
  record.base = base;
  record.localBase = { ...local, layout };
}

export function validateAnnotationView(view: AnnotationViewData): void {
  if (
    view.base?.layout !== undefined &&
    !annotationSurfaceLayoutSchema.safeParse(view.base.layout).success
  )
    throw new Error("云端底图布局版本未知，原记录已保留，请更新后重试");
  if (view.doc !== null && !annotationDocSchema.safeParse(view.doc).success)
    throw new Error("云端圈画正文版本未知，原记录已保留，请更新后重试");
}

export function applyAnnotationViewMutation(
  record: AnnotationLocalRecord,
  view: AnnotationViewData,
  incomingVersion: number,
  archivedVersion: number | null,
  choice?: { expectedMutationId: string | null },
): void {
  if (incomingVersion < (record.resetVersion ?? 0))
    throw new Error("收到重置前的旧标画视图");
  if (incomingVersion > (record.resetVersion ?? 0)) {
    if (archivedVersion !== null && record.docVersion !== archivedVersion)
      throw new Error("归档期间标画已修改，请重新恢复");
    const nextVersion = record.docVersion + 1;
    Object.assign(record, freshRecord(), {
      resetVersion: incomingVersion,
      docVersion: nextVersion,
    });
  }

  const meta = view.annotation;
  if (record.sealedAt === null && meta?.sealedAt)
    record.sealedAt = meta.sealedAt;
  if (!choice && (meta?.revision ?? 0) < record.baseRevision) {
    record.conflict = {
      kind: "revision",
      reason: "云端标画版本比本机已确认版本更旧，请重新核对并选择",
      current: {
        annotationId: meta?.annotationId ?? null,
        revision: meta?.revision ?? 0,
        hash: meta?.hash ?? null,
        savedAt: meta?.savedAt ?? null,
      },
    };
    return;
  }
  if (
    choice &&
    (record.pending?.mutationId ?? null) !== choice.expectedMutationId
  )
    throw new Error("裁决期间标画已修改，请重新选择");
  if (
    !choice &&
    meta &&
    record.pending &&
    view.doc &&
    !annotationDocsEqual(record.pending.doc, view.doc) &&
    meta.revision > record.baseRevision
  ) {
    record.conflict = {
      kind: "revision",
      reason: "当前设备与云端都修改了本题标画，请选择保留版本",
      current: {
        annotationId: meta.annotationId,
        revision: meta.revision,
        hash: meta.hash,
        savedAt: meta.savedAt,
      },
    };
    return;
  }
  record.base = view.base;
  const cloudLayout = view.base?.layout;
  if (
    cloudLayout?.compatibility &&
    record.localBase &&
    !record.localBase.layout.compatibility &&
    record.localBase.boundBaseId === view.base?.baseId &&
    JSON.stringify(annotationSurfaceLayoutCore(record.localBase.layout)) ===
      JSON.stringify(annotationSurfaceLayoutCore(cloudLayout))
  ) {
    record.localBase = { ...record.localBase, layout: cloudLayout };
  }
  record.baseRevision = meta?.revision ?? 0;
  record.annotationId = meta?.annotationId ?? null;
  if (view.doc === null) return;
  if (
    !choice &&
    record.pending !== null &&
    !annotationDocsEqual(record.pending.doc, view.doc)
  )
    return;
  record.pending = null;
  if (annotationDocsEqual(record.doc, view.doc)) {
    record.conflict = null;
    if (choice) record.retained = null;
    return;
  }
  record.doc = view.doc;
  record.docVersion += 1;
  record.conflict = null;
  if (choice) record.retained = null;
}

export function applyAnnotationReceiptMutation(
  record: AnnotationLocalRecord,
  mutationId: string,
  receipt: AnnotationReceipt,
  resetVersion?: number,
): void {
  if (
    resetVersion !== undefined &&
    resetVersion !== (record.resetVersion ?? 0)
  )
    return;
  if (
    record.annotationId !== null &&
    record.annotationId !== receipt.annotationId
  )
    return;
  record.baseRevision = receipt.revision;
  record.annotationId = receipt.annotationId;
  if (record.pending?.mutationId === mutationId) record.pending = null;
}

export function applyAnnotationConflictMutation(
  record: AnnotationLocalRecord,
  kind: AnnotationConflictKind,
  current: AnnotationConflictCurrent | null,
  reason: string,
): void {
  record.conflict = { kind, reason, current };
}

export function applyAnnotationDeniedMutation(
  record: AnnotationLocalRecord,
  kind: "access" | "content",
  reason: string,
): void {
  record.denied = { kind, reason };
}

export function applyResolveConflictKeepLocalMutation(
  record: AnnotationLocalRecord,
): AnnotationKeepLocalOutcome {
  const conflict = record.conflict;
  if (conflict === null) return "none";
  record.conflict = null;
  if (conflict.kind === "layout") {
    record.retained = { reason: conflict.reason };
    return "retained";
  }
  if (conflict.current !== null) {
    record.baseRevision = conflict.current.revision;
    if (conflict.current.annotationId !== null)
      record.annotationId = conflict.current.annotationId;
  } else if (record.pending !== null) {
    record.pending = {
      ...record.pending,
      mutationId: randomUuid(),
      doc: record.pending.doc,
    };
  }
  return "rearm";
}

export function applyClearAnnotationRetainedMutation(
  record: AnnotationLocalRecord,
): boolean {
  if (record.retained === null) return false;
  record.retained = null;
  return true;
}

export function applyRetainForProtocolUpgradeMutation(
  record: AnnotationLocalRecord,
): void {
  if (record.pending === null) return;
  record.retained = {
    reason:
      "当前页面版本无法同步此圈画原稿。请刷新页面完成更新后，重新尝试同步；本机待传笔迹已保留。",
  };
}

export function applyClearAnnotationDeniedAccessMutation(
  record: AnnotationLocalRecord,
): boolean {
  if (record.denied?.kind !== "access") return false;
  record.denied = null;
  return true;
}
