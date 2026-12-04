import type { NodeId, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import type { KernelAnswerDraft } from '@tutor/contract';
import { useEffect, useReducer, useRef } from 'react';

type DraftValue = KernelAnswerDraft['value'];

export interface AnswerDraftSlot {
  readonly nodeId: NodeId;
  readonly slotId: string;
  readonly key: string;
  readonly readLocal: () => DraftValue | undefined;
  readonly normalize: (value: DraftValue) => DraftValue;
  readonly apply: (value: DraftValue) => void;
  readonly canSave: boolean;
}

interface DraftRow {
  slot: AnswerDraftSlot;
  desired?: DraftValue | undefined;
  confirmed?: KernelAnswerDraft | undefined;
  conflict?: KernelAnswerDraft | undefined;
  status?: 'pending' | 'error' | 'locked' | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
  work?: Promise<void> | undefined;
}

function sameValue(a: DraftValue | undefined, b: DraftValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function useAnswerDrafts(client: OwnClassKernelClient, runId: RunId) {
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  const rows = useRef(new Map<string, DraftRow>());
  const lifecycle = useRef<AbortController>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    const entries = rows.current;
    const flushPending = () => { if (document.visibilityState === 'hidden') void flush(); };
    const retryOnline = () => { void flush(); };
    document.addEventListener('visibilitychange', flushPending, { signal: controller.signal });
    window.addEventListener('online', retryOnline, { signal: controller.signal });
    window.addEventListener('pagehide', retryOnline, { signal: controller.signal });
    return () => {
      controller.abort();
      for (const row of entries.values()) clearTimeout(row.timer);
      entries.clear();
    };
  }, [client, runId]);

  function register(slot: AnswerDraftSlot) {
    const existing = rows.current.get(slot.key);
    if (existing) {
      existing.slot = slot;
      return existing;
    }
    let existingValue: DraftValue | undefined;
    try {
      existingValue = slot.readLocal();
    } catch {
      // An unreadable local record never grants permission to overwrite cloud state.
    }
    const row: DraftRow = { slot, desired: existingValue };
    rows.current.set(slot.key, row);
    return row;
  }

  function process(row: DraftRow) {
    clearTimeout(row.timer);
    if (row.work || row.conflict || (row.confirmed && row.desired === undefined)) return row.work;
    const ac = lifecycle.current;
    if (!ac || ac.signal.aborted) return;
    const requestSignal = () => AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]);
    row.status = 'pending';
    redraw();
    row.work = (async () => {
      const { nodeId, slotId, normalize } = row.slot;
      if (!row.confirmed) {
        const result = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
        if (ac.signal.aborted) return;
        if (result.status !== 'saved') {
          row.status = 'error';
          return;
        }
        const remote = { ...result.draft, value: normalize(result.draft.value) };
        if (row.desired !== undefined && !sameValue(row.desired, remote.value) && remote.revision !== 0) {
          row.conflict = remote;
          return;
        }
        row.confirmed = remote;
        if (row.desired === undefined && remote.revision !== 0) row.slot.apply(remote.value);
      }
      while (row.desired !== undefined && row.confirmed) {
        const desired = row.desired;
        if (sameValue(desired, row.confirmed.value)) {
          row.desired = undefined;
          break;
        }
        if (!row.slot.canSave) {
          row.conflict = row.confirmed;
          row.status = 'locked';
          return;
        }
        const expectedRevision = row.confirmed.revision;
        const result = await client.saveAnswerDraft(runId, nodeId, slotId, {
          expectedRevision, value: desired,
        }, requestSignal());
        if (ac.signal.aborted) return;
        if (result.status === 'locked') {
          row.status = 'locked';
          const latest = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
          if (ac.signal.aborted) return;
          if (latest.status === 'saved') row.conflict = { ...latest.draft, value: normalize(latest.draft.value) };
          return;
        }
        if (result.status === 'conflict') {
          const latest = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
          if (ac.signal.aborted) return;
          const current = latest.status === 'saved' && latest.draft.revision >= result.draft.revision
            ? latest.draft : result.draft;
          if (current.revision < expectedRevision) {
            row.status = 'error';
            return;
          }
          const remote = { ...current, value: normalize(current.value) };
          if (!sameValue(row.desired, remote.value)) {
            row.conflict = remote;
            return;
          }
          row.confirmed = remote;
        } else if (result.status === 'saved') {
          const saved = { ...result.draft, value: normalize(result.draft.value) };
          if (saved.revision <= expectedRevision || !sameValue(desired, saved.value)) {
            row.status = 'error';
            return;
          }
          row.confirmed = saved;
        } else {
          row.status = 'error';
          return;
        }
      }
      row.status = undefined;
    })().catch(() => {
      row.status = 'error';
    }).finally(() => {
      row.work = undefined;
      if (!ac.signal.aborted) redraw();
    });
    return row.work;
  }

  function queue(slot: AnswerDraftSlot, value: DraftValue) {
    const row = register(slot);
    row.desired = value;
    clearTimeout(row.timer);
    row.timer = setTimeout(() => { void process(row); }, 400);
  }

  async function flush(nodeId?: NodeId) {
    const selected = [...rows.current.values()].filter(row => nodeId === undefined || row.slot.nodeId === nodeId);
    await Promise.all(selected.map(process));
    return {
      conflicted: selected.some(row => row.conflict !== undefined && row.status !== 'locked'),
      unsettled: selected.some(row => row.desired !== undefined),
    };
  }

  function resolve(row: DraftRow, choice: 'cloud' | 'local') {
    const remote = row.conflict;
    if (!remote) return;
    row.confirmed = remote;
    row.conflict = undefined;
    row.status = undefined;
    if (choice === 'cloud') {
      row.desired = undefined;
      row.slot.apply(remote.value);
      redraw();
    } else {
      void process(row);
    }
  }

  function valueAt(key: string) {
    const row = rows.current.get(key);
    if (row?.desired !== undefined) return row.desired;
    return row?.confirmed?.revision ? row.confirmed.value : undefined;
  }

  return { register, process, queue, flush, resolve, valueAt, rows: [...rows.current.values()] };
}
