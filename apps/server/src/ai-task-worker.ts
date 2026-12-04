import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Clock, NamespaceId, PrincipalId, ActorOpaqueId } from '@learning-kernel/core';
import { isAccountDisabled, personalAccountOwner } from './sqlite-session-store.js';
import { readStudentLoginSettings } from './student-login-settings.js';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import { activeAiLearner, completeStudentAiTask } from './student-ai-provider.js';

const companionRecord = z.object({
  kind: z.literal('student_ai_task'), id: z.uuid(), connectionId: z.string().nullable(), prompt: z.string().min(1),
  status: z.enum(['queued', 'running', 'completed', 'failed']), resultText: z.string(), openedAt: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
const legacyRecord = z.object({ id: z.uuid(), namespace_id: z.string(), student_id: z.string(),
  connection_id: z.string().nullable(), prompt: z.string(), status: z.enum(['queued', 'running']), updated_at: z.string() });
const pending = [
  { kind: 'formal_ai_task', channel: 'inapp', statePath: '$.task.status', states: ['created', 'dispatching'] },
  { kind: 'student_ai_task', statePath: '$.status', states: ['queued', 'running'] },
];

interface AiWorkerDeps {
  getDb: () => Database.Database;
  cognitiveStore: SqliteCognitiveStore;
  formal: FormalAiTaskService;
  clock: Clock;
  isMaintenanceBusy: () => boolean;
}

/** The database owns the queue. A single in-flight provider call bounds concurrency across both task types. */
export class AiTaskWorker {
  private running: AbortController | undefined;
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private pendingWake = false;

  constructor(private readonly deps: AiWorkerDeps) {
    this.timer = setInterval(() => this.wake(), 30_000);
    this.timer.unref();
    this.wake();
  }

  wake(): void {
    if (this.closed) return;
    if (this.running || this.deps.isMaintenanceBusy()) {
      this.pendingWake = true;
      return;
    }
    this.pendingWake = false;
    const controller = new AbortController();
    this.running = controller;
    setImmediate(() => {
      void this.drain(controller.signal).catch(() => {
        process.stderr.write('AI task worker paused after a queue read/write failure.\n');
      }).finally(() => {
        this.running = undefined;
        if (this.pendingWake) this.wake();
      });
    }).unref();
  }

  interrupt(): void {
    this.running?.abort();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.interrupt();
  }

  private async drain(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.deps.isMaintenanceBusy()) {
      const cognitive = await this.consumeCognitive(signal);
      const legacy = await this.consumeLegacy(signal);
      if (!legacy && !cognitive) return;
    }
  }

  private async consumeCognitive(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let after: { createdAt: string; transcriptId: string } | null = null;
    const store = this.deps.cognitiveStore;
    for (;;) {
      const page = store.listChatTranscriptWork(pending, after);
      if (page.length === 0) return false;
      for (const row of page) {
        const actor = activeAiLearner(this.deps.getDb(), row.namespaceId, row.learnerOpaqueId);
        if (!actor) continue;
        const taskId = z.uuid().safeParse(row.transcriptId.slice('ai_task_'.length));
        if (!row.transcriptId.startsWith('ai_task_') || !taskId.success) continue;
        const companion = companionRecord.safeParse(row.content);
        if (!companion.success) {
          const formal = z.object({ kind: z.literal('formal_ai_task'), task: z.object({ id: z.uuid() }) }).safeParse(row.content);
          if (!formal.success || taskId.data !== formal.data.task.id) continue;
          if (await this.deps.formal.consumeInappTask(actor, taskId.data, signal)) return true;
          if (signal.aborted) return false;
          continue;
        }
        if (taskId.data !== companion.data.id) continue;
        const write = (status: 'running' | 'completed' | 'failed', resultText: string) => {
          if (signal.aborted || !activeAiLearner(this.deps.getDb(), row.namespaceId, row.learnerOpaqueId)) return;
          const scope = { namespaceId: row.namespaceId as NamespaceId, learnerOpaqueId: row.learnerOpaqueId as ActorOpaqueId };
          const current = companionRecord.safeParse(store.getChatTranscript(scope.namespaceId, scope.learnerOpaqueId, row.transcriptId)?.content);
          if (!current.success || current.data.id !== companion.data.id || !['queued', 'running'].includes(current.data.status)) return;
          store.updateChatTranscript({ ...scope, transcriptId: row.transcriptId,
            content: { ...current.data, status, resultText, updatedAt: this.deps.clock.nowIso() } });
        };
        if (companion.data.status === 'running') {
          write('failed', '上次发送中断。请确认后重新提出问题。');
          return true;
        }
        write('running', '');
        try {
          const reply = await completeStudentAiTask(this.deps.getDb(), actor, companion.data.connectionId, companion.data.prompt, signal);
          write('completed', reply.slice(0, 32 * 1024));
        } catch {
          write('failed', 'AI 服务未返回可用的回信。请检查连接后重试。');
        }
        return true;
      }
      after = page.at(-1) ?? null;
    }
  }

  private async consumeLegacy(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const db = this.deps.getDb();
    const task = legacyRecord.optional().parse(db.prepare(`SELECT t.id,t.namespace_id,t.student_id,t.connection_id,t.prompt,t.status,t.updated_at
      FROM host_student_ai_tasks t JOIN host_students s ON s.namespace_id=t.namespace_id AND s.student_id=t.student_id
      WHERE t.status IN ('queued','running') ORDER BY t.created_at,t.id LIMIT 1`).get());
    if (!task) return false;
    const write = (status: 'running' | 'completed' | 'failed', text: string, previous: 'queued' | 'running') => {
      if (signal.aborted) return;
      this.deps.getDb().prepare(`UPDATE host_student_ai_tasks SET status=?, result_text=?, updated_at=?
        WHERE id=? AND namespace_id=? AND student_id=? AND status=?`)
        .run(status, text, this.deps.clock.nowIso(), task.id, task.namespace_id, task.student_id, previous);
    };
    const owner = personalAccountOwner(db, task.namespace_id);
    const settings = readStudentLoginSettings(db, task.namespace_id, task.student_id);
    if (!settings || settings.archived || (owner ? isAccountDisabled(db, owner) : !settings.linkEnabled && !settings.passwordEnabled)) {
      write('failed', '学生账号无法使用 AI。', task.status);
      return true;
    }
    if (task.status === 'running') {
      write('failed', '上次发送中断。请确认后重新提出问题。', 'running');
      return true;
    }
    write('running', '', 'queued');
    try {
      const reply = await completeStudentAiTask(db, {
        namespaceId: task.namespace_id as NamespaceId, principalId: task.student_id as PrincipalId,
      }, task.connection_id, task.prompt, signal);
      write('completed', reply.slice(0, 32 * 1024), 'running');
    } catch {
      write('failed', 'AI 服务未返回可用的回信。请检查连接后重试。', 'running');
    }
    return true;
  }
}
