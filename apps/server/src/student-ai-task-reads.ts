import type { ActorContext, ActorOpaqueId } from '@learning-kernel/core';
import {
  AI_TASK_QUEUE_BUCKETS, aiTaskListDataSchema, aiTaskPublicSchema, type AiTaskListData, type AiTaskListQuery, type AiTaskPublic,
} from '@tutor/contract';
import { z } from 'zod';
import type { MountStudentPortalDeps } from './student-portal-routes.js';

const companionAiTaskRecordSchema = z.object({
  kind: z.literal('student_ai_task'),
  id: z.string().min(1).optional(),
  prompt: z.string().optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed']).optional(),
  resultText: z.string().optional(),
  openedAt: z.string().nullable().optional(),
  createdAt: z.string().optional(),
});

const companionAiTaskSummaryRecordSchema = z.object({
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  openedAt: z.string().nullable().optional(),
});

type TaskStore = Pick<MountStudentPortalDeps, 'cognitiveStore' | 'resolveActorOpaqueId'>;
// Older stores keyed transcripts by the authenticated principal's string ID.
const legacyOpaqueId = z.custom<ActorOpaqueId>(value => typeof value === 'string');
const taskEnvelope = z.object({ task: aiTaskPublicSchema });

export function readTaskRecords({ cognitiveStore, resolveActorOpaqueId }: TaskStore, actor: ActorContext) {
  if (!cognitiveStore) return null;
  const owner = resolveActorOpaqueId ? resolveActorOpaqueId(actor) : legacyOpaqueId.parse(actor.principalId);
  return cognitiveStore.listChatTranscriptRecords(actor.namespaceId, owner, 'ai_task_');
}

type TaskRecords = NonNullable<ReturnType<typeof readTaskRecords>>;

function formalTask(content: unknown) {
  const direct = aiTaskPublicSchema.safeParse(content);
  if (direct.success) return direct.data;
  const envelope = taskEnvelope.safeParse(content);
  return envelope.success ? envelope.data.task : null;
}

export function publicTasks(records: TaskRecords) {
  return records.flatMap(record => formalTask(record.content) ?? []);
}

export function companionTasks(records: TaskRecords) {
  const tasks = records.flatMap(record => {
    const parsed = companionAiTaskRecordSchema.safeParse(record.content);
    if (!parsed.success) return [];
    const task = parsed.data;
    return [{
      id: task.id ?? record.transcriptId.slice('ai_task_'.length),
      prompt: task.prompt ?? '',
      status: task.status ?? 'queued',
      resultText: task.resultText ?? '',
      openedAt: task.openedAt ?? null,
      createdAt: task.createdAt ?? record.createdAt,
    }];
  });
  return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}

export function queueCounts(records: TaskRecords) {
  let pendingCount = 0;
  let processingCount = 0;
  let unreadReplyCount = 0;
  for (const record of records) {
    const formal = formalTask(record.content);
    if (formal !== null) {
      pendingCount += Number(AI_TASK_QUEUE_BUCKETS.pending.includes(formal.status));
      processingCount += Number(AI_TASK_QUEUE_BUCKETS.processing.includes(formal.status));
      unreadReplyCount += Number(formal.status === 'replied' && formal.replyDeliveredAt === null);
      continue;
    }
    const companion = companionAiTaskSummaryRecordSchema.safeParse(record.content);
    if (!companion.success) continue;
    const { status, openedAt } = companion.data;
    pendingCount += Number(status === 'queued');
    processingCount += Number(status === 'running');
    unreadReplyCount += Number(status === 'completed' && openedAt == null);
  }
  return { pendingCount, processingCount, unreadReplyCount };
}

const aiTaskListCursorPayloadSchema = z
  .object({
    createdAt: z.string().min(1),
    id: z.uuid(),
  })
  .strict();
type AiTaskListCursorPayload = z.infer<typeof aiTaskListCursorPayloadSchema>;

function compareAiTaskOrder(
  left: Pick<AiTaskPublic, 'createdAt' | 'id'>,
  right: Pick<AiTaskPublic, 'createdAt' | 'id'>
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

function encodeAiTaskListCursor(task: Pick<AiTaskPublic, 'createdAt' | 'id'>): string {
  return Buffer.from(
    JSON.stringify({ createdAt: task.createdAt, id: task.id }),
    'utf8'
  ).toString('base64url');
}

function decodeAiTaskListCursor(cursor: string): AiTaskListCursorPayload {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('分页游标无效。');
  }
  const parsed = aiTaskListCursorPayloadSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('分页游标无效。');
  return parsed.data;
}

function filteredAiTasks(tasks: readonly AiTaskPublic[], query: AiTaskListQuery) {
  return tasks
    .filter((task) => query.attemptId === undefined || task.attemptId === query.attemptId)
    .filter((task) => query.questionId === undefined || task.questionId === query.questionId)
    .filter((task) => query.status === undefined || task.status === query.status)
    .filter((task) => {
      if (query.archived === 'exclude') return task.archivedAt === null;
      if (query.archived === 'only') return task.archivedAt !== null;
      return true;
    })
    .sort(compareAiTaskOrder);
}

export function paginateStudentAiTasks(tasks: readonly AiTaskPublic[], query: AiTaskListQuery): AiTaskListData {
  const filtered = filteredAiTasks(tasks, query);
  const cursor = query.cursor === undefined ? null : decodeAiTaskListCursor(query.cursor);
  const remaining = cursor === null
    ? filtered
    : filtered.filter((task) => compareAiTaskOrder(task, cursor) > 0);
  const page = remaining.slice(0, query.limit);
  const last = page.at(-1);
  const nextCursor = remaining.length > query.limit && last !== undefined
    ? encodeAiTaskListCursor(last)
    : null;
  return aiTaskListDataSchema.parse({ tasks: page, nextCursor });
}
