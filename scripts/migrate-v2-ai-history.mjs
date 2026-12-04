import crypto from 'node:crypto';
import {
  AI_ATTEMPT_REVIEW_ALLOWED_ACTIONS, AI_TASK_ALLOWED_ACTIONS, aiContextSnapshotSchema,
  aiAttemptReviewSnapshotSchema, aiFactSchema, aiMessageSchema, aiTaskMaterialSchema,
} from '@tutor/contract';
import { z } from 'zod';
import { attemptReviewRecordSchema } from '../apps/server/dist/attempt-review-service.js';
import { runIdToUuid } from '../apps/server/dist/host-crypto-primitives.js';
import { formalAiTaskRecordSchema } from '../apps/server/dist/formal-ai-task-service.js';

const epoch = '1970-01-01T00:00:00.000Z';
const json = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const nonempty = z.string().min(1);
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

function archive(ctx, table, row, owner, reason, counted = true) {
  const ns = ctx.student(owner);
  if (!ns) { ctx.skip(table, 'history has no verifiable learner'); return; }
  const id = nonempty.safeParse(row.id).data;
  if (!id) { ctx.skip(table, 'history has no valid identity'); return; }
  const { lease_token: _leaseToken, ...content } = row;
  ctx.transcript(ns, owner, `v2-history:${table}:${id}`, { kind: 'legacy-ai-history-v2', table, content },
    row.created_at ?? row.server_ts ?? row.received_at ?? epoch);
  if (counted) ctx.archived(table);
  if (reason) ctx.notice(table, reason);
}

function related(ctx, table, parent, column) {
  const exists = ctx.sourceDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if (!exists.get(table)) return { forParent: () => [], orphans: () => [] };
  if (!exists.get(parent)) return { forParent: () => [], orphans: () => ctx.rows(table) };
  const matching = ctx.sourceDb.prepare(`SELECT * FROM ${table} WHERE ${column}=?`);
  const orphaned = ctx.sourceDb.prepare(`SELECT child.* FROM ${table} child
    LEFT JOIN ${parent} parent ON parent.id=child.${column} WHERE parent.id IS NULL`);
  return { forParent: (id) => matching.all(id), orphans: () => orphaned.iterate() };
}

function runOf(ctx, row, attemptOwner) {
  const ns = ctx.student(row.student_id);
  const binding = Object.hasOwn(ctx.coordinates, row.attempt_id) ? ctx.coordinates[row.attempt_id] : undefined;
  return ns && binding?.namespaceId === ns && attemptOwner?.get(row.attempt_id)?.student_id === row.student_id
    ? { ns, binding, attemptId: runIdToUuid(binding.runId) } : undefined;
}

function statusOf(status, active) {
  if (active.includes(status)) return 'paused';
  if (status === 'dispatching') return 'uncertain';
  return status;
}

function restoreQuestionTasks(ctx, attemptOwner) {
  const table = 'ai_tasks';
  const messages = related(ctx, 'ai_messages', table, 'task_id');
  const facts = related(ctx, 'ai_facts', table, 'task_id');
  const materials = related(ctx, 'ai_task_materials', table, 'task_id');
  const shares = related(ctx, 'ai_share_tickets', table, 'task_id');
  for (const row of ctx.rows(table)) {
    const run = runOf(ctx, row, attemptOwner);
    const nodeId = run?.binding.nodes[row.question_revision_id];
    const snapshot = aiContextSnapshotSchema.safeParse(json(row.context_snapshot_json));
    const messageRows = messages.forParent(row.id).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const factRows = facts.forParent(row.id).filter(fact => fact.student_id === row.student_id)
      .sort((a, b) => a.server_ts.localeCompare(b.server_ts) || a.id.localeCompare(b.id));
    const materialRows = materials.forParent(row.id).sort((a, b) => a.page_index - b.page_index);
    const mappedMessages = messageRows.flatMap(message => {
      const parsed = aiMessageSchema.safeParse({ id: message.id, taskId: row.id, role: message.role,
        contentMd: message.content_md, createdAt: message.created_at });
      return parsed.success ? [parsed.data] : [];
    });
    const mappedFacts = factRows.flatMap(fact => {
      const parsed = aiFactSchema.safeParse({ id: fact.id, taskId: row.id, type: fact.type,
        beforeSubmit: fact.before_submit === 1, serverTs: fact.server_ts });
      return parsed.success ? [parsed.data] : [];
    });
    const mappedMaterials = materialRows.flatMap(material => {
      const parsed = aiTaskMaterialSchema.safeParse({ id: material.id, taskId: row.id, kind: material.kind,
        pageIndex: material.page_index, pixelWidth: material.pixel_width, pixelHeight: material.pixel_height,
        byteSize: material.byte_size, hash: material.hash, state: material.state,
        missingReason: material.state === 'missing' ? '旧版材料缺失，无法查看历史快照。' : null });
      return parsed.success ? [parsed.data] : [];
    });
    const status = statusOf(row.status, ['created', 'claimed']);
    const record = nodeId && snapshot.success && formalAiTaskRecordSchema.safeParse({ kind: 'formal_ai_task', schemaVersion: 1,
      mutationId: row.mutation_id, contextSnapshot: { ...snapshot.data, questionId: nodeId },
      task: { id: row.id, attemptId: run.attemptId, questionId: nodeId, questionRevisionId: row.question_revision_id,
        channel: row.channel, status, modeAtSend: row.mode_at_send, beforeSubmit: row.before_submit === 1,
        question: mappedMessages.find(message => message.role === 'student')?.contentMd,
        contextVersion: hash(row.context_snapshot_json), snapshotAt: snapshot.data.capturedAt,
        hasReply: mappedMessages.some(message => message.role === 'assistant'), replyDeliveredAt: row.reply_delivered_at ?? null,
        errorText: row.error_text ?? null, retryCount: row.retry_count, archivedAt: row.archived_at ?? null,
        allowedActions: AI_TASK_ALLOWED_ACTIONS[status], materials: mappedMaterials, createdAt: row.created_at, updatedAt: row.updated_at },
      messages: mappedMessages, facts: mappedFacts, lease: null,
    });
    if (record?.success) {
      ctx.transcript(run.ns, row.student_id, `ai_task_${row.id}`, record.data, row.created_at);
      ctx.mapped(table);
      // Keep v2-only prompt, generation, timing and context fields with the historical record.
      archive(ctx, table, row, row.student_id, undefined, false);
      if (status !== row.status) ctx.notice(table, 'pending work preserved without restarting it');
    } else archive(ctx, table, row, row.student_id, 'could not restore a task with a verified run and question');

    const categories = [
      ['ai_messages', messageRows, mappedMessages], ['ai_facts', facts.forParent(row.id), mappedFacts],
      ['ai_task_materials', materialRows, mappedMaterials], ['ai_share_tickets', shares.forParent(row.id), []],
    ];
    for (const [child, rows, mapped] of categories) {
      const mappedIds = new Set(record?.success ? mapped.map(item => item.id) : []);
      for (const item of rows) {
        if (item.student_id != null && item.student_id !== row.student_id) {
          ctx.skip(child, 'history owner differs from parent task'); continue;
        }
        const projected = mappedIds.has(item.id);
        if (projected) ctx.mapped(child);
        if (child !== 'ai_messages' || !projected) {
          archive(ctx, child, item, row.student_id, projected ? undefined : child === 'ai_share_tickets'
            ? 'old shares retained as history without accepting their links' : 'retained with original task history', !projected);
        }
      }
    }
  }
  for (const [child, reader] of [['ai_messages', messages], ['ai_facts', facts], ['ai_task_materials', materials], ['ai_share_tickets', shares]]) {
    for (const row of reader.orphans()) archive(ctx, child, row, row.student_id, 'parent task unavailable');
  }
}

function restoreAttemptReviews(ctx, attemptOwner) {
  const table = 'ai_attempt_review_tasks';
  const results = related(ctx, 'ai_attempt_review_results', table, 'task_id');
  const facts = related(ctx, 'ai_attempt_review_facts', table, 'task_id');
  for (const row of ctx.rows(table)) {
    const run = runOf(ctx, row, attemptOwner);
    const raw = aiAttemptReviewSnapshotSchema.safeParse(json(row.context_snapshot_json));
    const orderedResults = results.forParent(row.id).sort((a, b) => b.generation - a.generation);
    const newest = orderedResults[0];
    const status = statusOf(row.status, ['created', 'claimed']);
    const record = run && raw.success && attemptReviewRecordSchema.safeParse({ kind: 'attempt_review', schemaVersion: 1,
      originErasureSeq: ctx.originErasureSeq, incarnation: ctx.incarnation,
      mutations: [{ id: row.mutation_id, digest: row.request_digest }],
      snapshot: { ...raw.data, attemptId: run.attemptId, questions: raw.data.questions.map(question => ({ ...question,
        questionId: run.binding.nodes[question.questionRevisionId] })) },
      result: newest ? json(newest.report_json) : null, lease: null, receipt: null,
      task: { id: row.id, attemptId: run.attemptId, status, purpose: row.purpose, questionCount: row.question_count,
        counts: json(row.counts_json), snapshotVersion: row.snapshot_version, generation: row.generation,
        retryCount: row.retry_count, errorText: row.error_text ?? null, hasResult: Boolean(newest),
        openedAt: row.opened_at ?? null, archivedAt: row.archived_at ?? null, allowedActions: AI_ATTEMPT_REVIEW_ALLOWED_ACTIONS[status],
        createdAt: row.created_at, updatedAt: status === 'replied' && newest ? newest.received_at : row.updated_at },
    });
    if (record?.success) {
      ctx.transcript(run.ns, row.student_id, `attempt_review_${row.id}`, record.data, row.created_at);
      ctx.mapped(table);
      archive(ctx, table, row, row.student_id, undefined, false);
      if (status !== row.status) ctx.notice(table, 'pending work preserved without restarting it');
    } else archive(ctx, table, row, row.student_id, 'could not restore a review with a verified run and questions');
    for (const result of orderedResults) {
      const mapped = record?.success && result === newest;
      if (mapped) ctx.mapped('ai_attempt_review_results');
      archive(ctx, 'ai_attempt_review_results', result, row.student_id, undefined, !mapped);
    }
    for (const fact of facts.forParent(row.id)) {
      if (fact.student_id !== row.student_id) ctx.skip('ai_attempt_review_facts', 'history owner differs from parent task');
      else archive(ctx, 'ai_attempt_review_facts', fact, row.student_id);
    }
  }
  for (const row of results.orphans()) archive(ctx, 'ai_attempt_review_results', row, row.student_id, 'parent review unavailable');
  for (const row of facts.orphans()) archive(ctx, 'ai_attempt_review_facts', row, row.student_id, 'parent review unavailable');
}

export function restoreLegacyAiHistory(ctx) {
  const hasAttempts = ctx.sourceDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='attempts'").get();
  const attemptOwner = hasAttempts ? ctx.sourceDb.prepare('SELECT student_id FROM attempts WHERE id=?') : null;
  restoreQuestionTasks(ctx, attemptOwner);
  restoreAttemptReviews(ctx, attemptOwner);
  for (const table of ['ai_review_v2_runs', 'ai_review_v2_tasks', 'ai_review_v2_audit']) {
    for (const row of ctx.rows(table)) archive(ctx, table, row, row.student_id, 'v3 has no matching multi-stage review workflow');
  }
}
