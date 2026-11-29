import {
  ANNOTATION_BASE_IMAGE_FORM_FIELDS,
  ANNOTATION_FORM_FIELDS,
  type AnnotationBaseImageMeta,
  type AnnotationBaseImageReceipt,
  annotationBaseImageReceiptSchema,
  type AnnotationBasePreviewData,
  annotationBasePreviewDataSchema,
  type AnnotationPhase,
  type AnnotationReceipt,
  annotationReceiptSchema,
  type AnnotationSealData,
  annotationSealDataSchema,
  type AnnotationSurfaceLayout,
  type AnnotationUploadMetaInput,
  type AnnotationViewData,
  annotationViewDataSchema,
  annotationBaseImageUrl,
} from "@tutor/contract";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAnnotationClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function postAnnotationBaseApi(
    attemptId: string,
    questionId: string,
    phase?: AnnotationPhase,
    layout?: AnnotationSurfaceLayout,
    signal?: AbortSignal,
    resetVersion?: number,
  ): Promise<AnnotationBasePreviewData> {
    return api.request(
      annotationBasePreviewDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/annotation/base`,
      {
        method: "POST",
        query: { phase },
        ...(layout !== undefined || resetVersion !== undefined
          ? {
              json: {
                layout,
                ...(resetVersion !== undefined ? { resetVersion } : {}),
              },
            }
          : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  }
  function postAnnotationBaseImageApi(
    attemptId: string,
    questionId: string,
    png: Blob,
    meta: Omit<AnnotationBaseImageMeta, "phase"> & { phase?: AnnotationPhase },
    signal?: AbortSignal,
  ): Promise<AnnotationBaseImageReceipt> {
    const form = new FormData();
    const F = ANNOTATION_BASE_IMAGE_FORM_FIELDS;
    form.append(F.image, png, `annotation-base-${attemptId}-${questionId}.png`);
    form.append(F.questionRevisionId, meta.questionRevisionId);
    form.append(F.baseRenderVersion, String(meta.baseRenderVersion));
    if (meta.resetVersion !== undefined) {
      form.append(F.resetVersion, String(meta.resetVersion));
    }
    if (meta.phase !== undefined) form.append(F.phase, meta.phase);
    return callApiData(annotationBaseImageReceiptSchema, () =>
      fetch(
        `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/annotation/base/image`,
        {
          method: "POST",
          body: form,
          ...(signal !== undefined ? { signal } : {}),
        },
      ),
    );
  }
  function putAnnotationDocApi(
    attemptId: string,
    questionId: string,
    body: Blob,
    meta: AnnotationUploadMetaInput,
    signal?: AbortSignal,
  ): Promise<AnnotationReceipt> {
    const form = new FormData();
    const F = ANNOTATION_FORM_FIELDS;
    if (meta.expectedFrozenAt !== undefined) {
      form.append(
        F.expectedFrozenAt,
        meta.expectedFrozenAt === null ? "null" : meta.expectedFrozenAt,
      );
    }
    form.append(F.body, body, "annotation.json.gz");
    if (meta.resetVersion !== undefined) {
      form.append(F.resetVersion, String(meta.resetVersion));
    }
    form.append(F.baseRevision, String(meta.baseRevision));
    form.append(F.mutationId, meta.mutationId);
    if (meta.protocolVersion !== undefined) {
      form.append(F.protocolVersion, String(meta.protocolVersion));
    }
    if (meta.phase !== undefined) form.append(F.phase, meta.phase);
    return callApiData(annotationReceiptSchema, () =>
      fetch(
        `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/annotation`,
        { method: "PUT", body: form, signal: signal ?? null },
      ),
    );
  }
  function fetchAnnotationViewApi(
    attemptId: string,
    questionId: string,
    phase?: AnnotationPhase,
  ): Promise<AnnotationViewData> {
    return deps().readMaterialWithDeadline((signal) =>
      api.request(
        annotationViewDataSchema,
        `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/annotation`,
        { query: { phase }, signal },
      ),
    );
  }
  function sealAttemptAnnotationsApi(
    attemptId: string,
    phase?: AnnotationPhase,
  ): Promise<AnnotationSealData> {
    return api.request(
      annotationSealDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/annotations/seal`,
      {
        method: "POST",
        ...(phase !== undefined ? { json: { phase } } : {}),
      },
    );
  }
  function fetchTeacherAnnotationViewApi(
    attemptId: string,
    questionId: string,
    phase?: AnnotationPhase,
  ): Promise<AnnotationViewData> {
    return api.request(
      annotationViewDataSchema,
      `/api/teacher/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/annotation`,
      { query: { phase } },
    );
  }
  function studentAnnotationBasePngUrl(
    attemptId: string,
    baseId: string,
  ): string {
    return annotationBaseImageUrl("student", { attemptId, baseId });
  }
  function teacherAnnotationBasePngUrl(baseId: string): string {
    return `/api/teacher/annotation-bases/${encodeURIComponent(baseId)}/image.png`;
  }
  return {
    postAnnotationBaseApi,
    postAnnotationBaseImageApi,
    putAnnotationDocApi,
    fetchAnnotationViewApi,
    sealAttemptAnnotationsApi,
    fetchTeacherAnnotationViewApi,
    studentAnnotationBasePngUrl,
    teacherAnnotationBasePngUrl,
  };
}
