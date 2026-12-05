import type {
  InkProfile,
  InkProfileWrite,
  Memo,
  MemoCreateMedia,
  MemoCreateText,
  MemoListData,
  MemoListQuery,
  MemoSourceQuestion,
  MemoSourceTarget,
  memoShareStateSchema,
  SharedMemo,
  StudentNotebookData,
} from "@tutor/contract";
import type { z } from "zod";
import type { InkProfileAccount } from "@/features/ink/ink-profile-store";
import type { UploadMemoMediaOptions } from "./memos-types";

type MemoShareState = z.infer<typeof memoShareStateSchema>;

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

export interface NoteWritePorts {
  fetchStudentNotebookApi(questionId: string): Promise<StudentNotebookData>;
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
