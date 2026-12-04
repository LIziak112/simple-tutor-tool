/**
 * 题干标注同步协议（无防抖/退避计时器状态）：
 * 承载单趟底图两阶段绑定、正文 gzip PUT 上传、409/403/413 错误分类、重取视图自愈与「采用云端版本」重绑。
 */
import type {
  AnnotationConflictSummary,
  AnnotationReceipt,
} from "@tutor/contract";
import {
  ANNOTATION_FROZEN_RENDER_VERSION,
  ANNOTATION_WHOLE_QUESTION_RENDER_VERSION,
  annotationConflictSummarySchema,
  annotationSurfaceLayoutCore,
} from "@tutor/contract";
import { gzipOrRaw } from "@/features/ink/gzip";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { serviceLease } from "@/features/runtime/service-leases";
import { ApiError } from "@/lib/api-response";
import {
  type AnnotationConflictKind,
  type AnnotationLocalRecord,
  type AnnotationPendingVersion,
  type AnnotationScope,
  type AnnotationSessionRef,
  adoptCloudAnnotationBase,
  applyAnnotationConflict,
  applyAnnotationDenied,
  applyAnnotationReceipt,
  applyAnnotationView,
  applyBasePreview,
  assertAdoptableCloudBasePng,
  peekAnnotationRecord,
  retainAnnotationForProtocolUpgrade,
  settleAnnotationPersistence,
} from "./annotation-store";

export const ANNOTATION_SYNC_PUT_TIMEOUT_MS = 30_000;

export type UploadPassAction = "done" | "due-immediately" | "backoff";

export type PutVerdict =
  | { kind: "aborted" }
  | {
      kind: "conflict";
      conflictKind: AnnotationConflictKind;
      current: AnnotationConflictSummary["current"];
      reason: string;
    }
  | { kind: "denied"; deniedKind: "access" | "content"; reason: string }
  | { kind: "upgrade" }
  | { kind: "refetch-view"; reason: string }
  | { kind: "retry" };

export function uploadable(
  record: AnnotationLocalRecord | null,
): record is AnnotationLocalRecord & { pending: AnnotationPendingVersion } {
  return (
    record !== null &&
    record.pending !== null &&
    record.conflict === null &&
    record.denied === null &&
    record.retained === null
  );
}

export function bridgePutSignal(sessionSignal: AbortSignal): {
  signal: AbortSignal;
  finish: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("标注上传超时（30s）"));
  }, ANNOTATION_SYNC_PUT_TIMEOUT_MS);
  const onSessionAbort = () => controller.abort();
  sessionSignal.addEventListener("abort", onSessionAbort, { once: true });
  return {
    signal: controller.signal,
    finish: () => {
      clearTimeout(timer);
      sessionSignal.removeEventListener("abort", onSessionAbort);
    },
  };
}

export function classifyPutError(err: unknown): PutVerdict {
  if (err instanceof Error && err.name === "AbortError") {
    return { kind: "aborted" };
  }
  if (!(err instanceof ApiError)) return { kind: "retry" };
  const { status, code, message } = err;
  if (status === 403 && code === "ANNOTATION_PROTOCOL_UPGRADE_REQUIRED")
    return { kind: "upgrade" };
  if (status === 409 && code === "ANNOTATION_REVISION_CONFLICT") {
    const parsed = annotationConflictSummarySchema.safeParse({
      current: err.extra?._current ?? null,
    });
    if (parsed.success && parsed.data.current !== null) {
      return {
        kind: "conflict",
        conflictKind: "revision",
        current: parsed.data.current,
        reason: message,
      };
    }
    return { kind: "retry" };
  }
  if (status === 409 && code === "ANNOTATION_RESET_REQUIRED")
    return { kind: "refetch-view", reason: "标画已重置，请重新读取" };
  if (status === 409 && code === "ANNOTATION_BASE_LAYOUT_CONFLICT") {
    return {
      kind: "conflict",
      conflictKind: "layout",
      current: null,
      reason: message,
    };
  }
  if (status === 409 && code === "ANNOTATION_MUTATION_MISMATCH") {
    return {
      kind: "conflict",
      conflictKind: "mutation",
      current: null,
      reason: `${message}（同一上传标识已对应不同正文，请重试以本机为准）`,
    };
  }
  if (
    status === 409 &&
    (code === "ANNOTATION_BASE_ALREADY_READY" ||
      code === "ANNOTATION_BASE_STALE")
  ) {
    return { kind: "refetch-view", reason: message };
  }
  if (
    status === 403 ||
    status === 404 ||
    code === "ALREADY_SUBMITTED" ||
    code === "ANNOTATION_SEALED" ||
    code === "ANNOTATION_NOT_SUBMITTED"
  ) {
    return { kind: "denied", deniedKind: "access", reason: message };
  }
  if (
    code === "ANNOTATION_VALIDATION_FAILED" ||
    code === "ANNOTATION_LIMIT_EXCEEDED" ||
    (status === 400 && code === "VALIDATION_ERROR")
  ) {
    return { kind: "denied", deniedKind: "content", reason: message };
  }
  return { kind: "retry" };
}

export async function executeAnnotationUploadPass(params: {
  session: AnnotationSessionRef;
  scope: AnnotationScope;
  resetVersion: number;
  signal: AbortSignal;
  gzipMemo: WeakMap<object, Uint8Array<ArrayBuffer>>;
  isStale: () => boolean;
  canRefetchView: () => boolean;
  markRefetched: () => void;
}): Promise<UploadPassAction> {
  const {
    session,
    scope,
    resetVersion,
    signal,
    gzipMemo,
    isStale,
    canRefetchView,
    markRefetched,
  } = params;
  const {
    postAnnotationBaseApi,
    postAnnotationBaseImageApi,
    studentAnnotationBasePngUrl,
    putAnnotationDocApi,
    fetchAnnotationViewApi,
  } = serviceLease(session);

  const record = peekAnnotationRecord(session, scope);
  if (!uploadable(record)) return "done";
  const { mutationId, doc, expectedFrozenAt } = record.pending;
  const baseRevision = record.baseRevision;
  let receipt: AnnotationReceipt;

  try {
    if (
      record.localBase !== null &&
      (record.base?.state !== "ready" ||
        record.localBase.boundBaseId !== record.base.baseId)
    ) {
      if (record.local !== "saved") return "done";
      const local = record.localBase;
      const preview = await postAnnotationBaseApi(
        scope.attemptId,
        scope.questionId,
        scope.phase,
        local.layout,
        signal,
        ...(record.resetVersion ? ([record.resetVersion] as const) : []),
      );
      if (isStale()) return "done";
      if (preview.base.state === "ready") {
        const cloudLayout = preview.base.layout;
        if (
          cloudLayout === undefined ||
          JSON.stringify(annotationSurfaceLayoutCore(cloudLayout)) !==
            JSON.stringify(annotationSurfaceLayoutCore(local.layout))
        )
          throw new ApiError(
            "ANNOTATION_BASE_LAYOUT_CONFLICT",
            "服务器已有另一布局，保留本机稿并查看原标画",
            409,
          );
        await applyBasePreview(session, scope, preview, local.png);
        await settleAnnotationPersistence();
        if (isStale()) return "done";
      } else {
        if (
          JSON.stringify(preview.base.layout) !== JSON.stringify(local.layout)
        )
          throw new ApiError(
            "ANNOTATION_BASE_LAYOUT_CONFLICT",
            "服务器已有另一布局，保留本机稿并查看原标画",
            409,
          );
        let image: Awaited<ReturnType<ApiServices["postAnnotationBaseImageApi"]>>;
        try {
          image = await postAnnotationBaseImageApi(
            scope.attemptId,
            scope.questionId,
            local.png,
            {
              questionRevisionId: local.layout.questionRevisionId,
              baseRenderVersion: local.layout.renderVersion,
              phase: scope.phase,
              ...(record.resetVersion
                ? { resetVersion: record.resetVersion }
                : {}),
            },
            signal,
          );
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.code === "ANNOTATION_BASE_ALREADY_READY"
          )
            throw new ApiError(
              "ANNOTATION_BASE_LAYOUT_CONFLICT",
              "本机底图与服务器固定底图不同，已保留本机稿",
              409,
            );
          throw error;
        }
        if (isStale()) return "done";
        if (
          image.baseId !== preview.base.baseId ||
          image.pixelWidth !==
            Math.ceil(local.layout.cssWidth * local.layout.pixelRatio) ||
          image.pixelHeight !==
            Math.ceil(local.layout.cssHeight * local.layout.pixelRatio)
        )
          throw new ApiError(
            "ANNOTATION_BASE_LAYOUT_CONFLICT",
            "服务器底图回执与本机布局不匹配，已保留本机稿",
            409,
          );
        await applyBasePreview(
          session,
          scope,
          {
            ...preview,
            base: {
              ...preview.base,
              state: "ready",
              pixelWidth: image.pixelWidth,
              pixelHeight: image.pixelHeight,
              downloadUrl: studentAnnotationBasePngUrl(
                scope.attemptId,
                image.baseId,
              ),
            },
          },
          local.png,
        );
        await settleAnnotationPersistence();
        if (isStale()) return "done";
      }
    }
    let bytes = gzipMemo.get(doc);
    if (bytes === undefined) {
      bytes = await gzipOrRaw(JSON.stringify(doc));
      gzipMemo.set(doc, bytes);
    }
    if (isStale()) return "done";
    const renderVersion =
      record.localBase?.layout.renderVersion ??
      record.base?.layout?.renderVersion;
    receipt = await putAnnotationDocApi(
      scope.attemptId,
      scope.questionId,
      new Blob([bytes], { type: "application/gzip" }),
      {
        baseRevision,
        mutationId,
        ...(expectedFrozenAt !== undefined ? { expectedFrozenAt } : {}),
        ...(renderVersion === ANNOTATION_FROZEN_RENDER_VERSION ||
        renderVersion === ANNOTATION_WHOLE_QUESTION_RENDER_VERSION
          ? { protocolVersion: renderVersion }
          : {}),
        ...(record.resetVersion ? { resetVersion: record.resetVersion } : {}),
        ...(scope.phase !== "scratch" ? { phase: scope.phase } : {}),
      },
      signal,
    );
  } catch (err) {
    if (isStale()) return "done";
    const verdict = classifyPutError(err);
    if (verdict.kind === "aborted") return "done";
    if (verdict.kind === "conflict") {
      await applyAnnotationConflict(
        session,
        scope,
        verdict.conflictKind,
        verdict.current,
        verdict.reason,
      );
      return "done";
    }
    if (verdict.kind === "denied") {
      await applyAnnotationDenied(
        session,
        scope,
        verdict.deniedKind,
        verdict.reason,
      );
      return "done";
    }
    if (verdict.kind === "upgrade") {
      await retainAnnotationForProtocolUpgrade(session, scope);
      return "done";
    }
    if (verdict.kind === "refetch-view" && canRefetchView()) {
      markRefetched();
      try {
        const view = await fetchAnnotationViewApi(
          scope.attemptId,
          scope.questionId,
          scope.phase,
        );
        if (isStale()) return "done";
        await applyAnnotationView(session, scope, view);
        if (isStale()) return "done";
        return "due-immediately";
      } catch {
        return "backoff";
      }
    }
    return "backoff";
  }

  if (isStale()) return "done";
  await applyAnnotationReceipt(
    session,
    scope,
    mutationId,
    receipt,
    resetVersion,
  );
  return "done";
}

async function downloadCloudBasePng(
  attemptId: string,
  baseId: string,
  clients: ApiServices,
): Promise<Blob> {
  try {
    return await clients.readPrivateBlob(
      clients.studentAnnotationBasePngUrl(attemptId, baseId),
      AbortSignal.timeout(15_000),
    );
  } catch (err) {
    throw new Error(
      `云端底图下载失败，请重试（${err instanceof Error ? err.message : "网络异常"}）`,
    );
  }
}

export async function executeKeepCloudResolution(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
  isSessionActive: () => boolean,
): Promise<void> {
  const clients = serviceLease(session);
  const record = peekAnnotationRecord(session, scope);
  if (record === null || (record.conflict === null && record.retained === null))
    return;
  const expectedMutationId = record.pending?.mutationId ?? null;
  const view = await clients.fetchAnnotationViewApi(
    scope.attemptId,
    scope.questionId,
    scope.phase,
  );
  if (!isSessionActive()) throw new Error("账号已切换，请重新进入作答页");
  if (!view.doc) throw new Error("云端标画正文不可读取，请重试");
  const cloudLayout = view.base?.layout;
  if (view.base?.state === "ready" && cloudLayout !== undefined) {
    const png = await downloadCloudBasePng(
      scope.attemptId,
      view.base.baseId,
      clients,
    );
    if (!isSessionActive()) throw new Error("账号已切换，请重新进入作答页");
    assertAdoptableCloudBasePng(png);
    await applyAnnotationView(session, scope, view, { expectedMutationId });
    await adoptCloudAnnotationBase(session, scope, {
      png,
      layout: cloudLayout,
      boundBaseId: view.base.baseId,
    });
  } else {
    await applyAnnotationView(session, scope, view, { expectedMutationId });
  }
  await settleAnnotationPersistence();
}
