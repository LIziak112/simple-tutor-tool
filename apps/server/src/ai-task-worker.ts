import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Clock, NamespaceId, ActorOpaqueId } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import { syncRubricOpinionFromAiTranscript } from './host-rubric-reviews.js';
import { activeAiLearner, completeStudentAiTask } from './student-ai-provider.js';

const companionRecord = z.object({
  kind: z.literal('student_ai_task'), id: z.uuid(), connectionId: z.string().nullable(), prompt: z.string().min(1),
  status: z.enum(['queued', 'running', 'completed', 'failed']), resultText: z.string(), openedAt: z.string().nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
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
  private runningTask: Promise<void> | undefined;
  private immediate: ReturnType<typeof setImmediate> | undefined;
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
    this.runningTask = new Promise<void>((resolve) => {
      const immediate = setImmediate(() => {
        this.immediate = undefined;
        void this.drain(controller.signal)
          .catch(() => {
            process.stderr.write('AI task worker paused after a queue read/write failure.\n');
          })
          .finally(() => {
            this.running = undefined;
            this.runningTask = undefined;
            resolve();
            if (this.pendingWake && !this.closed) this.wake();
          });
      });
      immediate.unref();
      this.immediate = immediate;
    });
  }

  interrupt(): void {
    this.running?.abort();
  }

  stopAccepting(): void {
    this.closed = true;
    this.pendingWake = false;
    clearInterval(this.timer);
  }

  async waitForIdle(graceMs?: number): Promise<void> {
    const active = this.runningTask;
    if (!active) return;
    this.immediate?.ref();
    if (graceMs === undefined) {
      await active;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.interrupt();
            resolve();
          }, graceMs);
        }),
      ]);
      this.immediate?.ref();
      if (this.runningTask) await this.runningTask;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): void {
    this.stopAccepting();
    this.interrupt();
  }

  private async drain(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.deps.isMaintenanceBusy()) {
      if (!(await this.consumeCognitive(signal))) return;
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
          if (await this.deps.formal.consumeInappTask(actor, taskId.data, signal)) {
            syncRubricOpinionFromAiTranscript({
              db: this.deps.getDb(),
              cognitiveStore: store,
              namespaceId: row.namespaceId as NamespaceId,
              learnerOpaqueId: row.learnerOpaqueId as ActorOpaqueId,
              taskId: taskId.data,
              nowIso: this.deps.clock.nowIso(),
            });
            return true;
          }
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
}
