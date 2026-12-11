import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Clock, NamespaceId, ActorOpaqueId, ActorContext } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import { syncRubricOpinionFromAiTranscript } from './host-rubric-reviews.js';
import { activeAiLearner, completeStudentAiTask } from './student-ai-provider.js';

const DEFAULT_WORKER_MAX_CONCURRENCY = 4;
const MAX_SCAN_PAGES_PER_PASS = 4;

const companionRecord = z.object({
  kind: z.literal('student_ai_task'),
  id: z.uuid(),
  connectionId: z.string().nullable(),
  prompt: z.string().min(1),
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  resultText: z.string(),
  openedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const formalPreviewSchema = z.object({
  kind: z.literal('formal_ai_task'),
  task: z.object({ id: z.uuid(), status: z.string() }),
  awaitingMaterialsUntil: z.string().nullable().optional(),
});

const pending = [
  {
    kind: 'formal_ai_task',
    channel: 'inapp',
    statePath: '$.task.status',
    states: ['created', 'dispatching'],
  },
  {
    kind: 'student_ai_task',
    statePath: '$.status',
    states: ['queued', 'running'],
  },
];

export interface AiWorkerDeps {
  getDb: () => Database.Database;
  cognitiveStore: SqliteCognitiveStore;
  formal: FormalAiTaskService;
  clock: Clock;
  isMaintenanceBusy: () => boolean;
  maxConcurrency?: number;
}

type WorkCandidate =
  | {
      readonly workKey: string;
      readonly learnerKey: string;
      readonly namespaceId: string;
      readonly learnerOpaqueId: string;
      readonly transcriptId: string;
      readonly createdAt: string;
      readonly actor: ActorContext;
      readonly kind: 'formal';
      readonly taskId: string;
    }
  | {
      readonly workKey: string;
      readonly learnerKey: string;
      readonly namespaceId: string;
      readonly learnerOpaqueId: string;
      readonly transcriptId: string;
      readonly createdAt: string;
      readonly actor: ActorContext;
      readonly kind: 'companion';
      readonly companion: z.infer<typeof companionRecord>;
    };

/**
 * Bounded concurrent worker pool (`maxConcurrency = 4` by default) with per-learner
 * concurrency caps and round-robin learner fairness so one slow upstream LLM call
 * never blocks other students' AI tasks, while preserving `waitForIdle()` safe drain.
 */
export class AiTaskWorker {
  private readonly maxConcurrency: number;
  private readonly maxPerLearner: number;
  private running: AbortController | undefined;
  private runningTask: Promise<void> | undefined;
  private immediate: ReturnType<typeof setImmediate> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly inFlightTasks = new Map<string, Promise<boolean>>();
  private readonly inFlightByLearner = new Map<string, number>();
  private readonly lastDispatchSeqByLearner = new Map<string, number>();
  private dispatchSeq = 0;
  private wakeWaiter: (() => void) | undefined;
  private closed = false;
  private pendingWake = false;

  constructor(private readonly deps: AiWorkerDeps) {
    this.maxConcurrency = Math.max(1, Math.floor(deps.maxConcurrency ?? DEFAULT_WORKER_MAX_CONCURRENCY));
    this.maxPerLearner =
      this.maxConcurrency <= 1 ? 1 : Math.max(1, Math.min(2, this.maxConcurrency - 1));
    this.timer = setInterval(() => this.wake(), 30_000);
    this.timer.unref();
    this.wake();
  }

  private notifyWakeWaiter(): void {
    const waiter = this.wakeWaiter;
    if (waiter) {
      this.wakeWaiter = undefined;
      waiter();
    }
  }

  wake(): void {
    if (this.closed) return;
    if (this.running || this.deps.isMaintenanceBusy()) {
      this.pendingWake = true;
      this.notifyWakeWaiter();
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
            if (this.pendingWake && !this.closed && !this.deps.isMaintenanceBusy()) {
              this.wake();
            }
          });
      });
      immediate.unref();
      this.immediate = immediate;
    });
  }

  interrupt(): void {
    this.running?.abort();
    this.notifyWakeWaiter();
  }

  stopAccepting(): void {
    this.closed = true;
    this.pendingWake = false;
    clearInterval(this.timer);
    this.notifyWakeWaiter();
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

  private waitForPoolEvent(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.deps.isMaintenanceBusy()) {
      return Promise.resolve();
    }
    if (this.pendingWake && this.inFlightTasks.size < this.maxConcurrency) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', finish);
        if (this.wakeWaiter === finish) {
          this.wakeWaiter = undefined;
        }
        resolve();
      };
      this.wakeWaiter = finish;
      signal.addEventListener('abort', finish, { once: true });
      for (const taskPromise of this.inFlightTasks.values()) {
        void taskPromise.then(finish, finish);
      }
    });
  }

  private async drain(signal: AbortSignal): Promise<void> {
    const skippedInDrain = new Set<string>();
    try {
      while (!signal.aborted && !this.deps.isMaintenanceBusy()) {
        if (this.pendingWake) {
          skippedInDrain.clear();
        }
        this.pendingWake = false;

        while (
          this.inFlightTasks.size < this.maxConcurrency &&
          !signal.aborted &&
          !this.deps.isMaintenanceBusy()
        ) {
          const candidate = this.selectNextFairCandidate(skippedInDrain);
          if (!candidate) break;
          this.launchCandidate(candidate, signal, skippedInDrain);
        }

        if (signal.aborted || this.deps.isMaintenanceBusy()) break;
        if (this.pendingWake && this.inFlightTasks.size < this.maxConcurrency) {
          continue;
        }
        if (this.inFlightTasks.size === 0) {
          if (this.pendingWake) continue;
          return;
        }
        await this.waitForPoolEvent(signal);
      }
    } finally {
      if (this.inFlightTasks.size > 0) {
        await Promise.allSettled([...this.inFlightTasks.values()]);
      }
    }
  }

  private selectNextFairCandidate(skippedInPass: ReadonlySet<string>): WorkCandidate | null {
    const store = this.deps.cognitiveStore;
    const nowMs = Date.parse(this.deps.clock.nowIso());
    const firstByLearner = new Map<string, WorkCandidate>();
    let after: { createdAt: string; transcriptId: string } | null = null;

    for (let pageIdx = 0; pageIdx < MAX_SCAN_PAGES_PER_PASS; pageIdx += 1) {
      const page = store.listChatTranscriptWork(pending, after);
      if (page.length === 0) break;

      for (const row of page) {
        const workKey = `${row.namespaceId}:${row.learnerOpaqueId}:${row.transcriptId}`;
        if (this.inFlightTasks.has(workKey) || skippedInPass.has(workKey)) continue;

        const learnerKey = `${row.namespaceId}:${row.learnerOpaqueId}`;
        if (firstByLearner.has(learnerKey)) continue;
        const activeCount = this.inFlightByLearner.get(learnerKey) ?? 0;
        if (activeCount >= this.maxPerLearner) continue;

        if (!row.transcriptId.startsWith('ai_task_')) continue;
        const taskId = z.uuid().safeParse(row.transcriptId.slice('ai_task_'.length));
        if (!taskId.success) continue;

        const actor = activeAiLearner(this.deps.getDb(), row.namespaceId, row.learnerOpaqueId);
        if (!actor) continue;

        const companion = companionRecord.safeParse(row.content);
        if (companion.success) {
          if (taskId.data !== companion.data.id) continue;
          firstByLearner.set(learnerKey, {
            workKey,
            learnerKey,
            namespaceId: row.namespaceId,
            learnerOpaqueId: row.learnerOpaqueId,
            transcriptId: row.transcriptId,
            createdAt: row.createdAt,
            actor,
            kind: 'companion',
            companion: companion.data,
          });
          continue;
        }

        const formal = formalPreviewSchema.safeParse(row.content);
        if (!formal.success || taskId.data !== formal.data.task.id) continue;
        if (
          formal.data.task.status === 'created' &&
          formal.data.awaitingMaterialsUntil !== null &&
          formal.data.awaitingMaterialsUntil !== undefined &&
          Date.parse(formal.data.awaitingMaterialsUntil) > nowMs
        ) {
          continue;
        }
        firstByLearner.set(learnerKey, {
          workKey,
          learnerKey,
          namespaceId: row.namespaceId,
          learnerOpaqueId: row.learnerOpaqueId,
          transcriptId: row.transcriptId,
          createdAt: row.createdAt,
          actor,
          kind: 'formal',
          taskId: taskId.data,
        });
      }

      after = page.at(-1) ?? null;
      if (page.length < 32) break;
    }

    let best: WorkCandidate | null = null;
    for (const candidate of firstByLearner.values()) {
      if (!best) {
        best = candidate;
        continue;
      }
      const candInFlight = this.inFlightByLearner.get(candidate.learnerKey) ?? 0;
      const bestInFlight = this.inFlightByLearner.get(best.learnerKey) ?? 0;
      if (candInFlight !== bestInFlight) {
        if (candInFlight < bestInFlight) best = candidate;
        continue;
      }
      const candSeq = this.lastDispatchSeqByLearner.get(candidate.learnerKey) ?? 0;
      const bestSeq = this.lastDispatchSeqByLearner.get(best.learnerKey) ?? 0;
      if (candSeq !== bestSeq) {
        if (candSeq < bestSeq) best = candidate;
        continue;
      }
      const order =
        candidate.createdAt.localeCompare(best.createdAt) ||
        candidate.transcriptId.localeCompare(best.transcriptId);
      if (order < 0) best = candidate;
    }
    return best;
  }

  private launchCandidate(
    candidate: WorkCandidate,
    signal: AbortSignal,
    skippedInPass: Set<string>,
  ): void {
    const prevCount = this.inFlightByLearner.get(candidate.learnerKey) ?? 0;
    this.inFlightByLearner.set(candidate.learnerKey, prevCount + 1);
    this.dispatchSeq += 1;
    this.lastDispatchSeqByLearner.set(candidate.learnerKey, this.dispatchSeq);

    const execution = this.executeCandidate(candidate, signal)
      .then((handled) => {
        if (!handled) {
          skippedInPass.add(candidate.workKey);
        }
        return handled;
      })
      .finally(() => {
        this.inFlightTasks.delete(candidate.workKey);
        const cur = this.inFlightByLearner.get(candidate.learnerKey) ?? 1;
        if (cur <= 1) this.inFlightByLearner.delete(candidate.learnerKey);
        else this.inFlightByLearner.set(candidate.learnerKey, cur - 1);
        this.notifyWakeWaiter();
      });

    this.inFlightTasks.set(candidate.workKey, execution);
  }

  private async executeCandidate(candidate: WorkCandidate, signal: AbortSignal): Promise<boolean> {
    const store = this.deps.cognitiveStore;
    if (candidate.kind === 'formal') {
      const handled = await this.deps.formal.consumeInappTask(
        candidate.actor,
        candidate.taskId,
        signal,
      );
      if (handled) {
        syncRubricOpinionFromAiTranscript({
          db: this.deps.getDb(),
          cognitiveStore: store,
          namespaceId: candidate.namespaceId as NamespaceId,
          learnerOpaqueId: candidate.learnerOpaqueId as ActorOpaqueId,
          taskId: candidate.taskId,
          nowIso: this.deps.clock.nowIso(),
        });
      }
      return handled;
    }

    const write = (status: 'running' | 'completed' | 'failed', resultText: string) => {
      if (
        signal.aborted ||
        !activeAiLearner(this.deps.getDb(), candidate.namespaceId, candidate.learnerOpaqueId)
      ) {
        return;
      }
      const scope = {
        namespaceId: candidate.namespaceId as NamespaceId,
        learnerOpaqueId: candidate.learnerOpaqueId as ActorOpaqueId,
      };
      const current = companionRecord.safeParse(
        store.getChatTranscript(scope.namespaceId, scope.learnerOpaqueId, candidate.transcriptId)
          ?.content,
      );
      if (
        !current.success ||
        current.data.id !== candidate.companion.id ||
        !['queued', 'running'].includes(current.data.status)
      ) {
        return;
      }
      store.updateChatTranscript({
        ...scope,
        transcriptId: candidate.transcriptId,
        content: { ...current.data, status, resultText, updatedAt: this.deps.clock.nowIso() },
      });
    };

    if (candidate.companion.status === 'running') {
      write('failed', '上次发送中断。请确认后重新提出问题。');
      return true;
    }
    write('running', '');
    try {
      const reply = await completeStudentAiTask(
        this.deps.getDb(),
        candidate.actor,
        candidate.companion.connectionId,
        candidate.companion.prompt,
        signal,
      );
      write('completed', reply.slice(0, 32 * 1024));
    } catch {
      write('failed', 'AI 服务未返回可用的回信。请检查连接后重试。');
    }
    return true;
  }
}
