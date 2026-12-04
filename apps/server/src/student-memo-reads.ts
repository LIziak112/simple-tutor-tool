import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { memoListDataSchema, memoSchema, type Memo, type MemoListData, type MemoListQuery } from '@tutor/contract';
import { z } from 'zod';
import { readHostMemoMetadata, type HostMemoMetadata } from './host-memo-store.js';
import { readHostMemoPresentation } from './memo-media-service.js';

export function toUuidLike(id: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  const h = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const hostMemoRowSchema = z
  .object({
    memo_id: z.string().min(1),
    content: z.string(),
    tags_json: z.string(),
    created_at: z.string().min(1),
    memo_seq: z.number().int().positive(),
    origin_erasure_seq: z.number().int().nonnegative(),
    recorded_at_utc: z.string().min(1),
  })
  .strict();
type HostMemoRow = z.infer<typeof hostMemoRowSchema>;

const memoListCursorSchema = z
  .object({
    recordedAt: z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
    seq: z.number().int().positive(),
    id: z.uuid(),
  })
  .strict();
type MemoListCursor = z.infer<typeof memoListCursorSchema>;

export function formatMemoRow(row: HostMemoRow, metadata: HostMemoMetadata): Memo {
  return memoSchema.parse({
    id: toUuidLike(row.memo_id),
    seq: row.memo_seq,
    parentMemoSeq: metadata.parentMemoSeq,
    context: metadata.context,
    deviceId: metadata.deviceId,
    ...readHostMemoPresentation(row.tags_json, row.content),
    anchor: metadata.anchor,
    sourceUnavailable: metadata.sourceUnavailable,
    tags: metadata.tags,
    source: metadata.source,
    device: metadata.device,
    createdAt: row.created_at,
    recordedAt: row.recorded_at_utc,
  });
}

interface OwnedMemo {
  readonly row: HostMemoRow;
  readonly metadata: HostMemoMetadata;
  readonly memo: Memo;
}

export function readOwnedMemos(
  db: Database.Database,
  namespaceId: string,
  principalId: string,
): readonly OwnedMemo[] {
  const rows = z.array(hostMemoRowSchema).parse(
    db
      .prepare(
        `SELECT memo_id, content, tags_json, created_at, memo_seq,
                origin_erasure_seq, recorded_at_utc
         FROM host_memos
         WHERE namespace_id = ? AND owner_principal_id = ?
         ORDER BY created_at ASC, memo_id ASC`,
      )
      .all(namespaceId, principalId),
  );
  return rows.map((row) => {
    const metadata = readHostMemoMetadata(row.tags_json, row.created_at);
    return { row, metadata, memo: formatMemoRow(row, metadata) };
  });
}

export function findOwnedMemo(
  db: Database.Database,
  namespaceId: string,
  principalId: string,
  publicId: string,
): OwnedMemo | null {
  return (
    readOwnedMemos(db, namespaceId, principalId).find(
      (entry) => entry.memo.id === publicId,
    ) ?? null
  );
}

function compareMemoOrder(
  left: Pick<Memo, 'recordedAt' | 'seq' | 'id'>,
  right: MemoListCursor,
): number {
  return (
    Date.parse(right.recordedAt) - Date.parse(left.recordedAt) ||
    (right.seq ?? 0) - (left.seq ?? 0) ||
    right.id.localeCompare(left.id)
  );
}

function encodeMemoListCursor(memo: Memo): string {
  return Buffer.from(
    JSON.stringify({ recordedAt: memo.recordedAt, seq: memo.seq, id: memo.id }),
    'utf8',
  ).toString('base64url');
}

function decodeMemoListCursor(cursor: string): MemoListCursor {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('随笔分页游标无效。');
  }
  const parsed = memoListCursorSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('随笔分页游标无效。');
  return parsed.data;
}

function matchesFilter<T>(value: T | null | undefined, filter: T | undefined): boolean {
  return filter === undefined || value === filter;
}

function matchesMemoLocation(memo: Memo, query: MemoListQuery): boolean {
  const content = memo.context?.content;
  const session = memo.context?.session;
  const anchor = memo.anchor;
  return (
    matchesFilter(content?.courseId, query.courseId) &&
    matchesFilter(content?.unitId, query.unitId) &&
    matchesFilter(anchor.kind === 'question' ? anchor.questionId : content?.questionId, query.questionId) &&
    matchesFilter(anchor.kind === 'question' ? anchor.attemptId : session?.attemptId, query.attemptId) &&
    matchesFilter(anchor.kind === 'lecture' ? anchor.lectureId : content?.lectureId, query.lectureId)
  );
}

function matchesMemoSequence(memo: Memo, query: MemoListQuery): boolean {
  const seq = memo.seq ?? 0;
  return (
    matchesFilter(memo.seq, query.seq) &&
    (query.seqFrom === undefined || seq >= query.seqFrom) &&
    (query.seqTo === undefined || seq <= query.seqTo) &&
    matchesFilter(memo.parentMemoSeq, query.parentMemoSeq)
  );
}

function memoMatchesListQuery(memo: Memo, query: MemoListQuery): boolean {
  return (
    matchesMemoSequence(memo, query) &&
    matchesFilter(memo.kind, query.kind) &&
    (query.tag === undefined || memo.tags.includes(query.tag)) &&
    (query.since === undefined || Date.parse(memo.recordedAt) >= Date.parse(query.since)) &&
    matchesMemoLocation(memo, query)
  );
}

export function paginateOwnedMemos(memos: readonly Memo[], query: MemoListQuery): MemoListData {
  const ordered = memos.filter((memo) => memoMatchesListQuery(memo, query))
    .sort((left, right) =>
      compareMemoOrder(left, {
        recordedAt: right.recordedAt,
        seq: right.seq ?? 1,
        id: right.id,
      }),
    );
  const cursor = query.cursor === undefined ? null : decodeMemoListCursor(query.cursor);
  const remaining =
    cursor === null
      ? ordered
      : ordered.filter((memo) => compareMemoOrder(memo, cursor) > 0);
  const limit = query.limit ?? 30;
  const page = remaining.slice(0, limit);
  const lastMemo = page[page.length - 1];
  return memoListDataSchema.parse({
    memos: page,
    nextCursor:
      remaining.length > limit && lastMemo !== undefined
        ? encodeMemoListCursor(lastMemo)
        : null,
  });
}
