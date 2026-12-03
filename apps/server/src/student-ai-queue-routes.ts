import { aiQueueSummaryDataSchema, aiTaskListQuerySchema } from '@tutor/contract';
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { ensureAdvancedSchema } from './advanced-portal-routes.js';
import { companionTasks, paginateStudentAiTasks, publicTasks, queueCounts, readTaskRecords } from './student-ai-task-reads.js';
import type { StudentAiEnv } from './student-ai-task-routes.js';
import type { MountStudentPortalDeps } from './student-portal-routes.js';

const companionAiTaskSqlRowSchema = z.object({
  id: z.string().min(1),
  prompt: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  resultText: z.string(),
  openedAt: z.string().nullable(),
  createdAt: z.string().min(1),
}).strict();

type QueueDeps = Pick<MountStudentPortalDeps, 'app' | 'getDb' | 'cognitiveStore' | 'resolveActorOpaqueId'>;

function getQueueSummary(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { getDb } = deps;
  const { actor } = c.var;
  const cognitive = queueCounts(readTaskRecords(deps, actor) ?? []);
  const db = getDb();
  ensureAdvancedSchema(db);
  const counts = aiQueueSummaryDataSchema.parse(db.prepare(`SELECT
    COUNT(*) FILTER (WHERE status = 'queued') AS pendingCount,
    COUNT(*) FILTER (WHERE status = 'running') AS processingCount,
    COUNT(*) FILTER (WHERE status = 'completed' AND opened_at IS NULL) AS unreadReplyCount
    FROM host_student_ai_tasks WHERE namespace_id = ? AND student_id = ?`)
    .get(actor.namespaceId, actor.principalId));
  return c.json({ ok: true, data: {
    pendingCount: counts.pendingCount + cognitive.pendingCount,
    processingCount: counts.processingCount + cognitive.processingCount,
    unreadReplyCount: counts.unreadReplyCount + cognitive.unreadReplyCount,
  } });
}

function listCompanionTasks(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { getDb } = deps;
  const { actor } = c.var;
  const cognitiveTasks = companionTasks(readTaskRecords(deps, actor) ?? []);
  const db = getDb();
  ensureAdvancedSchema(db);
  const tasks = companionAiTaskSqlRowSchema.array().parse(
    db.prepare(
      `SELECT id, prompt, status, result_text AS resultText,
              opened_at AS openedAt, created_at AS createdAt
       FROM host_student_ai_tasks
       WHERE namespace_id = ? AND student_id = ?
       ORDER BY created_at DESC
       LIMIT 50`
    ).all(actor.namespaceId, actor.principalId)
  );
  return c.json({ ok: true, data: { tasks: [...tasks, ...cognitiveTasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50) } });
}

function listFormalTasks(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { getDb } = deps;
  const { actor } = c.var;
  const rawLimit = c.req.query('limit');
  const query = aiTaskListQuerySchema.safeParse({
    attemptId: c.req.query('attemptId'),
    questionId: c.req.query('questionId'),
    status: c.req.query('status'),
    archived: c.req.query('archived'),
    limit: rawLimit === undefined ? undefined : Number(rawLimit),
    cursor: c.req.query('cursor'),
  });
  if (!query.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '任务查询参数无效。' },
      400
    );
  }
  try {
    const records = readTaskRecords(deps, actor);
    if (records !== null) {
      return c.json({ ok: true, data: paginateStudentAiTasks(publicTasks(records), query.data) });
    }
    // The SQLite compatibility table contains companion prompts, not formal
    // attempt/question tasks. Never fabricate authority or snapshot fields.
    ensureAdvancedSchema(getDb());
    return c.json({ ok: true, data: paginateStudentAiTasks([], query.data) });
  } catch (error) {
    if (error instanceof Error && error.message === '分页游标无效。') {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: error.message }, 400);
    }
    throw error;
  }
}

export function mountStudentAiQueueRoutes(deps: QueueDeps, requireStudent: MiddlewareHandler<StudentAiEnv>) {
  const { app } = deps;
  app.get('/api/student/ai/queue-summary', requireStudent, c => getQueueSummary(c, deps));
  app.get('/api/student/ai/companion-tasks', requireStudent, c => listCompanionTasks(c, deps));
  app.get('/api/student/ai/tasks', requireStudent, c => listFormalTasks(c, deps));
}
