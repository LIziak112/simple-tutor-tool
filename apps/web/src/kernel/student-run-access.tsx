import { RunIdSchema } from '@ownclass/workspace-shell/core';
import { createContext, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Link } from 'react-router';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import { Button } from '@/components/ui/button';
import type { PortalRuntime } from '@/features/runtime/portal-runtime';
import { randomUuid } from '@/lib/uuid';
import { createV22PortalClient } from '@/v22/v22-portal-client';

export function isLearningSession(runtime: PortalRuntime): boolean {
  return runtime.view === 'learning' && runtime.subject?.type === 'student' &&
    (runtime.portal === 'student' || runtime.portal === 'personal') && !runtime.signal.aborted;
}

export const StudentQuestionContext = createContext<{
  readonly runId: string;
  readonly questionByNode: ReadonlyMap<string, string>;
} | null>(null);

const question = z.object({ id: z.string().min(1).refine(value => value === value.trim()) });

export function publicQuestionIds(
  nodes: readonly { readonly nodeId: string; readonly slots: readonly {
    readonly itemRef?: { readonly itemId: string; readonly version: string };
  }[] }[],
  items: readonly { readonly itemId: string; readonly version: string; readonly publicPayload: unknown }[],
) {
  const byRef = new Map<string, string | null>();
  const used = new Set<string>();
  const duplicate = new Set<string>();
  const byNode = new Map<string, string>();
  const seenNodes = new Set<string>();
  for (const item of items) {
    const parsed = question.safeParse(item.publicPayload);
    const key = JSON.stringify([item.itemId, item.version]);
    byRef.set(key, parsed.success && !byRef.has(key) ? parsed.data.id : null);
  }
  for (const node of nodes) {
    if (seenNodes.has(node.nodeId)) {
      byNode.delete(node.nodeId);
      continue;
    }
    seenNodes.add(node.nodeId);
    const ref = node.slots[0]?.itemRef;
    if (!ref) continue;
    const id = byRef.get(JSON.stringify([ref.itemId, ref.version]));
    if (!id) continue;
    if (used.has(id)) duplicate.add(id);
    used.add(id);
    byNode.set(node.nodeId, id);
  }
  for (const [node, id] of byNode) {
    if (duplicate.has(id)) byNode.delete(node);
  }
  return byNode;
}

const interactionSchema = z.object({
  runId: RunIdSchema,
  phase: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'LOCKED_EXPIRED', 'SUBMITTED_FROZEN', 'RELEASED']),
  allowedCommands: z.array(z.string()),
  effectiveReleased: z.boolean(),
  question: z.unknown().optional(),
});
const beginReceipt = z.object({ seq: z.number().int().positive(), phase: z.literal('IN_PROGRESS') });
type Interaction = z.infer<typeof interactionSchema>;

interface DirectRunProps {
  readonly runId: string;
  readonly baseUrl: string;
  readonly headerTitle: string;
  readonly backHref: string;
  readonly backLabel: string;
  readonly children: (access: Interaction) => ReactNode;
}

export function DirectStudentRun({ runId, baseUrl, headerTitle, backHref, backLabel, children }: DirectRunProps) {
  const [access, setAccess] = useState<Interaction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);
  const [nonce] = useState(randomUuid);

  const load = useCallback(async (begin: boolean) => {
    if (current.current) return;
    const request = new AbortController();
    current.current = request;
    setBusy(true);
    setError(null);
    const client = createV22PortalClient({
      baseUrl,
      fetchImpl: (url, init) => globalThis.fetch(url, {
        ...init,
        headers: { 'content-type': 'application/json', 'x-portal': 'student' },
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
      }),
    });
    try {
      if (begin) {
        const ack = await client.dispatchCommand(runId, nonce, { type: 'begin' });
        if (request.signal.aborted) return;
        beginReceipt.parse(ack);
      }
      const next = interactionSchema.parse(await client.fetchInteractionView(runId));
      if (request.signal.aborted) return;
      if (next.runId !== runId || (next.phase === 'RELEASED') !== next.effectiveReleased ||
        (next.phase === 'NOT_STARTED' && !next.allowedCommands.includes('begin')) ||
        (next.phase === 'IN_PROGRESS' && !next.allowedCommands.includes('attempt'))) {
        setAccess(null);
        setError('作答状态与当前答卷不符，请重新加载。');
        return;
      }
      setAccess(next);
    } catch {
      if (!request.signal.aborted) {
        setError(begin ? '未能确认是否已开始作答，请重试。' : '无法读取当前作答状态，请重试。');
      }
    } finally {
      if (current.current === request) {
        current.current = null;
        setBusy(false);
      }
    }
  }, [baseUrl, nonce, runId]);

  useEffect(() => {
    void load(false);
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [load]);

  const beforeStart = access?.phase === 'NOT_STARTED';
  const expired = access?.phase === 'LOCKED_EXPIRED';
  const showWorkspace = access && !beforeStart && !(expired && access.question === null);
  return (
    <>
      {!showWorkspace && <FocusCabinHeader title={headerTitle} backHref={backHref} backLabel={backLabel} />}
      {!access && !error && <p role="status">正在读取作答状态…</p>}
      {(beforeStart || expired || error) && (
        <div className="mx-auto my-6 flex max-w-2xl flex-wrap items-center gap-3 rounded-xl border bg-card p-5">
          {error ? <p role="alert">{error}</p> : (
            <p role="status">{beforeStart ? '本次作答还未开始。' : '作答已截止，目前只能查看。老师延期后可刷新状态。'}</p>
          )}
          <Button type="button" disabled={busy} onClick={() => void load(beforeStart)} className="pointer-coarse:min-h-11">
            {busy ? '正在确认…' : error ? '重试' : beforeStart ? '开始作答' : '刷新作答状态'}
          </Button>
        </div>
      )}
      {showWorkspace && children(access)}
    </>
  );
}

export function StudentStartPrompt({ title, busy, error, onStart, backHref, backLabel }: {
  readonly title: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onStart: () => void;
  readonly backHref: string;
  readonly backLabel: string;
}) {
  return (
    <section className="mx-auto my-6 max-w-2xl space-y-4 rounded-xl border bg-card p-5">
      <h1 className="text-lg font-semibold">{title}</h1>
      <p className="text-sm text-muted-foreground">点击开始作答。如果已有作答记录，会接着上次的进度打开。</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={onStart} disabled={busy} className="pointer-coarse:min-h-11">
          {busy ? '正在打开…' : error ? '重试' : '开始作答'}
        </Button>
        <Button asChild variant="outline" className="pointer-coarse:min-h-11">
          <Link to={backHref}>{backLabel}</Link>
        </Button>
      </div>
    </section>
  );
}
