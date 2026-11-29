import {
  type CorrectionCreateRequest,
  type CorrectionSealRequest,
  type NoteHeadData,
  noteHeadDataSchema,
  type NoteUploadMetaInput,
  type NoteVersionReceipt,
  noteVersionReceiptSchema,
  type StudentNotebookData,
  studentNotebookDataSchema,
} from "@tutor/contract";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createNoteWriteClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function putNoteDocumentApi(
    attemptId: string,
    questionId: string,
    body: Blob,
    meta: NoteUploadMetaInput,
    signal?: AbortSignal,
  ): Promise<NoteVersionReceipt> {
    const form = new FormData();
    form.append("body", body, "body.json.gz");
    form.append("baseRevision", String(meta.baseRevision));
    form.append("mutationId", meta.mutationId);
    if (meta.expectedFrozenAt !== undefined) {
      form.append(
        "expectedFrozenAt",
        meta.expectedFrozenAt === null ? "null" : meta.expectedFrozenAt,
      );
    }
    if (meta.phase !== undefined) form.append("phase", meta.phase);
    return callApiData(noteVersionReceiptSchema, () =>
      fetch(
        `/api/student/attempts/${encodeURIComponent(attemptId)}/notes/${encodeURIComponent(questionId)}`,
        { method: "PUT", body: form, signal: signal ?? null },
      ),
    );
  }
  function createCorrectionApi(
    attemptId: string,
    questionId: string,
    body: CorrectionCreateRequest,
  ): Promise<NoteHeadData> {
    return api.request(
      noteHeadDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/notes/${encodeURIComponent(questionId)}/corrections`,
      { method: "POST", json: body },
    );
  }
  function sealCorrectionApi(
    attemptId: string,
    questionId: string,
    body: CorrectionSealRequest,
  ): Promise<NoteHeadData> {
    return api.request(
      noteHeadDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/notes/${encodeURIComponent(questionId)}/corrections/seal`,
      { method: "POST", json: body },
    );
  }
  function fetchStudentNotebookApi(
    questionId: string,
  ): Promise<StudentNotebookData> {
    return api.request(
      studentNotebookDataSchema,
      `/api/student/notebook/questions/${encodeURIComponent(questionId)}`,
    );
  }
  return {
    putNoteDocumentApi,
    createCorrectionApi,
    sealCorrectionApi,
    fetchStudentNotebookApi,
  };
}
