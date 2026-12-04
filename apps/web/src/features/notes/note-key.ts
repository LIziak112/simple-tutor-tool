/**
 * 草稿键编解码、文档物化与相等判定原语（零 IDB / 测试夹具依赖）：
 * - 六元 JSON 数组键 `["note", origin, studentId, attemptId, questionId, phase]`；
 * - 生产代码严格解析入口 `parseNoteDocOrThrow`、WeakMap 缓存解析与存储口径判等。
 */
import {
  NOTE_PAPER_HEIGHT_DEFAULT,
  type NoteDoc,
  type NoteDocInput,
  noteDocSchema,
  type NotePhase,
} from "@tutor/contract";
import { sameStoredNoteDoc } from "@/features/persistence/stored-ink-doc";

export interface NoteSessionRef {
  origin: string;
  studentId: string;
}

export interface NoteScope {
  attemptId: string;
  questionId: string;
  phase: NotePhase;
}

export function noteKeyOf(session: NoteSessionRef, scope: NoteScope): string {
  return JSON.stringify([
    "note",
    session.origin,
    session.studentId,
    scope.attemptId,
    scope.questionId,
    scope.phase,
  ]);
}

export function sessionPrefix(session: NoteSessionRef): string {
  return JSON.stringify(["note", session.origin, session.studentId]).slice(
    0,
    -1,
  );
}

export function attemptPrefix(
  session: NoteSessionRef,
  attemptId: string,
): string {
  return JSON.stringify([
    "note",
    session.origin,
    session.studentId,
    attemptId,
  ]).slice(0, -1);
}

export function parseNoteKey(
  key: string,
): { session: NoteSessionRef; scope: NoteScope } | null {
  try {
    const parts = JSON.parse(key) as unknown[];
    if (
      Array.isArray(parts) &&
      parts.length === 6 &&
      parts[0] === "note" &&
      typeof parts[1] === "string" &&
      typeof parts[2] === "string" &&
      typeof parts[3] === "string" &&
      typeof parts[4] === "string" &&
      typeof parts[5] === "string"
    ) {
      return {
        session: { origin: parts[1], studentId: parts[2] },
        scope: {
          attemptId: parts[3],
          questionId: parts[4],
          phase: parts[5] as NotePhase,
        },
      };
    }
  } catch {
    // 非本模块键：忽略
  }
  return null;
}

/**
 * 严格解析并物化 NoteDoc（缺省高度/背景补默认）。
 * 形态非法时抛可读中文错误，供 note-store 播种、note-sync keepCloud、image-sync 与版本查看共用。
 */
export function parseNoteDocOrThrow(
  raw: unknown,
  subject = "草稿正文",
  hint = "",
): NoteDoc {
  const parsed = noteDocSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0]?.message ?? "形状错误";
    throw new Error(`${subject}损坏或版本不兼容：${first}${hint}`);
  }
  return parsed.data;
}

const parseMemo = new WeakMap<NoteDocInput, NoteDoc | null>();

/** 视图标量物化：书写热路径只补两个标量默认值，零全文档 Zod 重解析。 */
export function materializeDoc(doc: NoteDocInput): NoteDoc {
  return {
    version: 1,
    ink: doc.ink,
    paperHeightLogical:
      typeof doc.paperHeightLogical === "number"
        ? doc.paperHeightLogical
        : NOTE_PAPER_HEIGHT_DEFAULT,
    background: doc.background ?? "grid",
  };
}

export function safeParseDoc(doc: NoteDocInput): NoteDoc | null {
  const cached = parseMemo.get(doc);
  if (cached !== undefined) return cached;
  const parsed = noteDocSchema.safeParse(doc);
  const result = parsed.success ? parsed.data : null;
  parseMemo.set(doc, result);
  return result;
}

export function noteDocsEqual(local: NoteDocInput, server: NoteDoc): boolean {
  const parsedLocal = safeParseDoc(local);
  if (parsedLocal === null) return false;
  return sameStoredNoteDoc(parsedLocal, server);
}
