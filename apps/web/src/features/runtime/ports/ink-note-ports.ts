import type {
  AnnotationBaseImageMeta,
  AnnotationBaseImageReceipt,
  AnnotationBasePreviewData,
  AnnotationPhase,
  AnnotationReceipt,
  AnnotationSealData,
  AnnotationSurfaceLayout,
  AnnotationUploadMetaInput,
  AnnotationViewData,
  CorrectionCreateRequest,
  CorrectionSealRequest,
  InkDoc,
  InkProfile,
  InkProfileWrite,
  InkUploadData,
  InkWriteMeta,
  Memo,
  MemoCreateMedia,
  MemoCreateText,
  MemoListData,
  MemoListQuery,
  MemoSourceQuestion,
  MemoSourceTarget,
  memoShareStateSchema,
  NoteHeadData,
  NoteImageMeta,
  NoteImageUploadMeta,
  NoteUploadMetaInput,
  NoteVersionReceipt,
  SharedMemo,
  StudentNotebookData,
} from "@tutor/contract";
import type { z } from "zod";
import type { InkProfileAccount } from "@/features/ink/ink-profile-store";
import type { NoteRole } from "@/features/runtime/client-types";
import type { UploadMemoMediaOptions } from "./memos-types";

type MemoShareState = z.infer<typeof memoShareStateSchema>;

export interface InkPorts {
  fetchAttemptInkApi(
    attemptId: string,
    questionId: string,
  ): Promise<InkDoc | null>;
  putAttemptInkApi(
    attemptId: string,
    questionId: string,
    strokesGzip: Blob,
    snapshotPng: Blob,
    meta?: InkWriteMeta,
  ): Promise<InkUploadData>;
  studentInkPngUrl(attemptId: string, questionId: string): string;
  fetchTeacherInkStrokesApi(inkId: string): Promise<unknown>;
}

export interface InkProfilesPorts {
  fetchInkProfiles(account: InkProfileAccount): Promise<InkProfile[]>;
  saveInkProfileApi(
    account: InkProfileAccount,
    body: InkProfileWrite,
    id?: string,
    revision?: number,
  ): Promise<InkProfile>;
  deleteInkProfileApi(account: InkProfileAccount, id: string): Promise<void>;
}

export interface NoteReadPorts {
  fetchStudentNoteHeadsApi(
    attemptId: string,
    questionIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<NoteHeadData[]>;
  fetchStudentNoteEvidenceApi(
    attemptId: string,
    questionId: string,
  ): Promise<NoteHeadData>;
  fetchTeacherNoteEvidenceApi(
    attemptId: string,
    questionId: string,
  ): Promise<NoteHeadData>;
  fetchStudentNoteDocumentApi(versionId: string): Promise<unknown>;
  fetchTeacherNoteDocumentApi(versionId: string): Promise<unknown>;
  studentNoteImagePngUrl(versionId: string, imageId: string): string;
  teacherNoteImagePngUrl(versionId: string, imageId: string): string;
  postNoteImageApi(
    role: NoteRole,
    versionId: string,
    png: Blob,
    meta: NoteImageUploadMeta,
  ): Promise<NoteImageMeta>;
}

export interface NoteWritePorts {
  putNoteDocumentApi(
    attemptId: string,
    questionId: string,
    body: Blob,
    meta: NoteUploadMetaInput,
    signal?: AbortSignal,
  ): Promise<NoteVersionReceipt>;
  createCorrectionApi(
    attemptId: string,
    questionId: string,
    body: CorrectionCreateRequest,
  ): Promise<NoteHeadData>;
  sealCorrectionApi(
    attemptId: string,
    questionId: string,
    body: CorrectionSealRequest,
  ): Promise<NoteHeadData>;
  fetchStudentNotebookApi(questionId: string): Promise<StudentNotebookData>;
}

export interface AnnotationPorts {
  postAnnotationBaseApi(
    attemptId: string,
    questionId: string,
    phase?: AnnotationPhase,
    layout?: AnnotationSurfaceLayout,
    signal?: AbortSignal,
    resetVersion?: number,
  ): Promise<AnnotationBasePreviewData>;
  postAnnotationBaseImageApi(
    attemptId: string,
    questionId: string,
    png: Blob,
    meta: Omit<AnnotationBaseImageMeta, "phase"> & { phase?: AnnotationPhase },
    signal?: AbortSignal,
  ): Promise<AnnotationBaseImageReceipt>;
  putAnnotationDocApi(
    attemptId: string,
    questionId: string,
    body: Blob,
    meta: AnnotationUploadMetaInput,
    signal?: AbortSignal,
  ): Promise<AnnotationReceipt>;
  fetchAnnotationViewApi(
    attemptId: string,
    questionId: string,
    phase?: AnnotationPhase,
  ): Promise<AnnotationViewData>;
  sealAttemptAnnotationsApi(
    attemptId: string,
    phase?: AnnotationPhase,
  ): Promise<AnnotationSealData>;
  fetchTeacherAnnotationViewApi(
    attemptId: string,
    questionId: string,
    phase?: AnnotationPhase,
  ): Promise<AnnotationViewData>;
  studentAnnotationBasePngUrl(attemptId: string, baseId: string): string;
  teacherAnnotationBasePngUrl(baseId: string): string;
}

export interface MemosPorts {
  listMemosApi(query?: MemoListQuery): Promise<MemoListData>;
  createTextMemoApi(input: MemoCreateText, account: string): Promise<Memo>;
  deleteMemoApi(id: string): Promise<{ id: string }>;
  uploadMemoMediaApi(
    blob: Blob,
    fields: MemoCreateMedia,
    account: string,
    options?: UploadMemoMediaOptions,
  ): Promise<Memo>;
}

export interface MemoSharingPorts {
  memoTagSuggestionsApi(): Promise<{ tags: string[] }>;
  memoSourceTargetApi(id: string): Promise<MemoSourceTarget>;
  memoSourceQuestionApi(id: string): Promise<MemoSourceQuestion>;
  memoShareStateApi(id: string): Promise<MemoShareState>;
  shareMemoApi(id: string, teacherId: string): Promise<MemoShareState>;
  revokeMemoShareApi(id: string): Promise<{ id: string }>;
  sharedMemosApi(
    studentId: string,
    cursor?: string,
  ): Promise<{ memos: SharedMemo[]; nextCursor: string | null }>;
}
