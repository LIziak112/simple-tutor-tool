/**
 * 草稿记录形态与同步状态转移纯函数（零 IDB / 队列依赖）：
 * 承载本地写笔增量点数维护、服务端 head 代际回退检测、回执/冲突/被拒与订正行封存重置转换。
 */
import type {
  NoteDoc,
  NoteDocInput,
  NoteHeadData,
  NoteImageMeta,
  NoteLocalBodyState,
  NoteRevisionConflictCurrent,
  NoteServerBodyState,
  NoteStatusOverview,
  NoteVersionReceipt,
} from "@tutor/contract";
import {
  NOTE_MAX_POINTS_PER_STROKE,
  NOTE_MAX_TOTAL_POINTS,
} from "@tutor/contract";
import { worstImageState } from "@/features/notes/note-image-state";
import { randomUuid } from "@/lib/uuid";
import { noteDocsEqual } from "./note-key";

export interface NotePendingVersion {
  expectedFrozenAt?: string | null;
  mutationId: string;
  doc: NoteDocInput;
}

export interface NoteConflictInfo {
  reason: string;
  current: NoteRevisionConflictCurrent | null;
  localDoc: NoteDocInput;
}

export interface NoteDeniedInfo {
  kind: "access" | "content";
  reason: string;
}

export interface NoteLocalRecord {
  doc: NoteDocInput;
  pending: NotePendingVersion | null;
  baseRevision: number;
  noteId: string | null;
  lastHead: NoteHeadData | null;
  conflict: NoteConflictInfo | null;
  denied: NoteDeniedInfo | null;
  local: NoteLocalBodyState;
  localError: string | null;
  editedAt: number;
  docVersion: number;
  totalPoints: number;
}

export function countPoints(strokes: readonly { points: unknown[] }[]): number {
  let total = 0;
  for (const stroke of strokes) total += stroke.points.length;
  return total;
}

export function freshRecord(): NoteLocalRecord {
  return {
    doc: { version: 1, ink: { width: 1000, strokes: [] } },
    pending: null,
    baseRevision: 0,
    noteId: null,
    lastHead: null,
    conflict: null,
    denied: null,
    local: "saved",
    localError: null,
    editedAt: 0,
    docVersion: 0,
    totalPoints: 0,
  };
}

export function replaceDoc(record: NoteLocalRecord, doc: NoteDocInput): void {
  record.doc = doc;
  record.docVersion += 1;
}

export function deriveServerState(
  record: NoteLocalRecord,
  uploading: boolean,
): NoteServerBodyState {
  if (record.denied !== null) return "denied";
  if (record.conflict !== null) return "conflict";
  if (uploading) return "uploading";
  if (record.pending !== null) return "dirty";
  return "synced";
}

function deriveImagesState(images: readonly NoteImageMeta[]) {
  if (images.length === 0) return "pending" as const;
  return worstImageState(images);
}

export function deriveNoteStatusOverview(
  record: NoteLocalRecord,
  uploading: boolean,
): NoteStatusOverview {
  return {
    local: record.local,
    server: deriveServerState(record, uploading),
    images: deriveImagesState(record.lastHead?.images ?? []),
    evidence: record.lastHead?.evidence?.state ?? "none",
  };
}

export function applyWriteNoteDocMutation(
  record: NoteLocalRecord,
  input: NoteDocInput,
  expectedFrozenAt?: string | null,
): void {
  const prevStrokes = record.doc.ink.strokes;
  const nextStrokes = input.ink.strokes;
  if (nextStrokes.length > prevStrokes.length) {
    for (let i = prevStrokes.length; i < nextStrokes.length; i++) {
      const added = nextStrokes[i];
      if (
        added === undefined ||
        added.points.length > NOTE_MAX_POINTS_PER_STROKE
      ) {
        console.warn("草稿新笔超单笔点数上限（保留本机，同步由服务端裁决）");
      } else {
        record.totalPoints += added.points.length;
      }
    }
    if (record.totalPoints > NOTE_MAX_TOTAL_POINTS) {
      console.warn("草稿累计点数超全稿预算（保留本机，同步由服务端裁决）");
    }
  } else {
    record.totalPoints = countPoints(nextStrokes);
  }
  replaceDoc(record, input);
  const token =
    expectedFrozenAt !== undefined
      ? expectedFrozenAt
      : record.pending?.expectedFrozenAt;
  record.pending = {
    mutationId: randomUuid(),
    doc: input,
    ...(token !== undefined ? { expectedFrozenAt: token } : {}),
  };
  record.editedAt = Date.now();
  if (record.denied?.kind === "content") record.denied = null;
}

/** 返回 true 表示检测到服务端代际回退并已置 conflict，调用方不得继续覆盖本地稿。 */
export function applyHeadInfo(
  record: NoteLocalRecord,
  head: NoteHeadData,
): boolean {
  record.lastHead = head;
  const headRevision = head.note?.revision ?? 0;
  if (headRevision < record.baseRevision) {
    record.conflict = {
      reason:
        "服务端数据比本机已知版本更旧（可能恢复了备份），已停止自动同步，请确认保留哪一份",
      current: {
        noteId: head.note?.noteId ?? null,
        revision: headRevision,
        versionId: head.note?.currentVersionId ?? null,
        hash: null,
        serverSavedAt: head.note?.serverSavedAt ?? null,
      },
      localDoc: record.pending?.doc ?? record.doc,
    };
    return true;
  }
  record.baseRevision = headRevision;
  record.noteId = head.note?.noteId ?? record.noteId ?? null;
  return false;
}

export function applyLoadMutations(
  record: NoteLocalRecord,
  serverDoc: NoteDoc,
  head: NoteHeadData | null | undefined,
): void {
  if (
    head?.note &&
    record.pending !== null &&
    !noteDocsEqual(record.pending.doc, serverDoc) &&
    head.note.revision > record.baseRevision
  ) {
    record.lastHead = head;
    record.conflict = {
      reason: "当前设备与云端都修改了本题草稿，请选择保留版本",
      current: {
        noteId: head.note.noteId,
        revision: head.note.revision,
        versionId: head.note.currentVersionId,
        hash: null,
        serverSavedAt: head.note.serverSavedAt,
      },
      localDoc: record.pending.doc,
    };
    return;
  }
  if (head !== undefined && head !== null && applyHeadInfo(record, head)) {
    return;
  }
  if (
    record.pending !== null &&
    !noteDocsEqual(record.pending.doc, serverDoc)
  ) {
    return;
  }
  record.pending = null;
  replaceDoc(record, serverDoc);
  record.conflict = null;
}

export function applyUploadReceiptMutation(
  record: NoteLocalRecord,
  mutationId: string,
  receipt: NoteVersionReceipt,
): void {
  if (record.noteId !== null && record.noteId !== receipt.noteId) return;
  record.baseRevision = receipt.revision;
  record.noteId = receipt.noteId;
  if (record.pending?.mutationId === mutationId) {
    record.pending = null;
  }
  record.lastHead = {
    note:
      record.lastHead?.note !== null && record.lastHead?.note !== undefined
        ? {
            ...record.lastHead.note,
            revision: receipt.revision,
            currentVersionId: receipt.versionId,
            serverSavedAt: receipt.savedAt,
          }
        : null,
    images: [],
    evidence: record.lastHead?.evidence ?? null,
    corrections: record.lastHead?.corrections ?? [],
    supplements: record.lastHead?.supplements ?? [],
  };
}

export function applyUploadConflictMutation(
  record: NoteLocalRecord,
  current: NoteRevisionConflictCurrent | null,
  reason: string,
): void {
  record.conflict = {
    reason,
    current,
    localDoc: record.pending?.doc ?? record.doc,
  };
}

export function applyUploadDeniedMutation(
  record: NoteLocalRecord,
  kind: "access" | "content",
  reason: string,
): void {
  record.denied = { kind, reason };
}

export function applyResolveNoteConflictMutation(
  record: NoteLocalRecord,
  choice:
    | { keep: "local" }
    | {
        keep: "cloud";
        doc: NoteDocInput;
        expectedMutationId?: string;
      },
): void {
  const conflict = record.conflict;
  if (conflict === null) return;
  if (
    choice.keep === "cloud" &&
    choice.expectedMutationId !== undefined &&
    record.pending?.mutationId !== choice.expectedMutationId
  )
    throw new Error("裁决期间草稿已修改，请重新选择");
  record.conflict = null;
  if (conflict.current !== null) {
    record.baseRevision = conflict.current.revision;
    if (conflict.current.noteId !== null)
      record.noteId = conflict.current.noteId;
  }
  if (choice.keep === "cloud") {
    record.pending = null;
    replaceDoc(record, choice.doc);
    return;
  }
  if (conflict.current === null && record.pending !== null) {
    record.pending = {
      ...record.pending,
      mutationId: randomUuid(),
      doc: record.pending.doc,
    };
  }
}

export function applyResolveDeniedAdoptCloudMutation(
  record: NoteLocalRecord,
  input: { doc: NoteDocInput; revision: number; noteId: string | null },
): void {
  if (record.denied?.kind !== "content") return;
  record.denied = null;
  record.pending = null;
  record.baseRevision = input.revision;
  if (input.noteId !== null) record.noteId = input.noteId;
  replaceDoc(record, input.doc);
  record.editedAt = Date.now();
}

export function applyResetCorrectionSealedMutation(
  record: NoteLocalRecord,
): void {
  record.baseRevision = 0;
  record.noteId = null;
  if (record.pending !== null) {
    record.pending = {
      ...record.pending,
      mutationId: randomUuid(),
      doc: record.pending.doc,
    };
  }
}

export function applyClearCorrectionRecordMutation(
  record: NoteLocalRecord,
): void {
  replaceDoc(record, freshRecord().doc);
  record.pending = null;
  record.baseRevision = 0;
  record.noteId = null;
  record.lastHead = null;
  record.conflict = null;
  record.denied = null;
  record.editedAt = 0;
  record.totalPoints = 0;
}

export function applyClearNoteDeniedAccessMutation(
  record: NoteLocalRecord,
): boolean {
  if (record.denied?.kind !== "access") return false;
  record.denied = null;
  return true;
}
