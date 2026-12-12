import type { ArtifactRef, NodeId, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  type KernelAnswerDraft,
  parseFrozenKernelInkDraft,
  parseKernelInkDraftString,
  serializeKernelInkDoc,
  studentAnswerSchema,
} from '@tutor/contract';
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

/**
 * 保护结构化 JSON 作答值（如 `{ kind: 'fill', values: [...] }`）：
 * 避免通用 `unwrapLegacyAnswerValue` 将多空数组压扁成逗号拼接串引发 CAS 回执不匹配。
 */
function normalizeSlotValue(slot: AnswerDraftSlot, value: DraftValue): DraftValue {
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const parsed = studentAnswerSchema.safeParse(JSON.parse(value));
      if (parsed.success) return JSON.stringify(parsed.data);
    } catch {
      // 非标准 StudentAnswer JSON（如手写草稿信封），继续走槽位专属 normalize
    }
  }
  return slot.normalize(value);
}

function isInkDraftRow(row: DraftRow): boolean {
  return row.slot.key.startsWith('ink:') || row.slot.slotId.endsWith('__ink');
}

/** 将尚未冻结的 `ink_draft_v1` 脏手写笔迹同步调用 `/api/kernel/artifacts/freeze` 冻结为受核验 `ArtifactRef`。 */
export async function freezePendingInkDraftValue(
  client: OwnClassKernelClient,
  runId: RunId,
  nodeId: NodeId,
  draftValue: DraftValue | undefined,
  signal?: AbortSignal,
): Promise<ArtifactRef | undefined> {
  if (typeof draftValue !== 'string' || draftValue.length === 0) return undefined;
  const alreadyFrozen = parseFrozenKernelInkDraft(draftValue);
  if (alreadyFrozen) return undefined;
  const doc = parseKernelInkDraftString(draftValue);
  if (!doc) return undefined;
  const rawContent = serializeKernelInkDoc(doc);
  if (!rawContent) return undefined;
  const frozen = await client.freezeArtifact(
    { driverKey: 'ownclass.ink@1.0.0', rawContent, runId, nodeId },
    signal,
  );
  if (!frozen.ok) {
    throw new Error(frozen.error.message);
  }
  return frozen.value;
}

export function useAnswerDrafts(client: OwnClassKernelClient, runId: RunId) {
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  const rows = useRef(new Map<string, DraftRow>());
  const lifecycle = useRef<AbortController>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    const entries = rows.current;
    const flushPending = () => {
      if (document.visibilityState === 'hidden') void flush();
    };
    const retryOnline = () => {
      void flush();
    };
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
      const local = slot.readLocal();
      existingValue = local === undefined ? undefined : normalizeSlotValue(slot, local);
    } catch {
      // 本机记录损坏时绝不覆盖云端已确认状态
    }
    const row: DraftRow = { slot, desired: existingValue };
    rows.current.set(slot.key, row);
    return row;
  }

  function process(row: DraftRow) {
    clearTimeout(row.timer);
    row.timer = undefined;
    if (row.work || row.conflict || (row.confirmed && row.desired === undefined)) return row.work;
    const ac = lifecycle.current;
    if (!ac || ac.signal.aborted) return;
    const requestSignal = () => AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]);
    row.status = 'pending';
    redraw();
    row.work = (async () => {
      const { nodeId, slotId } = row.slot;
      if (!row.confirmed) {
        const result = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
        if (ac.signal.aborted) return;
        if (result.status !== 'saved') {
          row.status = 'error';
          return;
        }
        const remote = { ...result.draft, value: normalizeSlotValue(row.slot, result.draft.value) };
        if (
          row.desired !== undefined &&
          !sameValue(normalizeSlotValue(row.slot, row.desired), remote.value) &&
          remote.revision !== 0
        ) {
          row.conflict = remote;
          return;
        }
        row.confirmed = remote;
        if (row.desired === undefined && remote.revision !== 0) row.slot.apply(remote.value);
      }
      while (row.desired !== undefined && row.confirmed) {
        const desired = normalizeSlotValue(row.slot, row.desired);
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
        const result = await client.saveAnswerDraft(
          runId,
          nodeId,
          slotId,
          { expectedRevision, value: desired },
          requestSignal(),
        );
        if (ac.signal.aborted) return;
        if (result.status === 'locked') {
          row.status = 'locked';
          const latest = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
          if (ac.signal.aborted) return;
          if (latest.status === 'saved') {
            row.conflict = { ...latest.draft, value: normalizeSlotValue(row.slot, latest.draft.value) };
          }
          return;
        }
        if (result.status === 'conflict') {
          const latest = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
          if (ac.signal.aborted) return;
          const current =
            latest.status === 'saved' && latest.draft.revision >= result.draft.revision
              ? latest.draft
              : result.draft;
          if (current.revision < expectedRevision) {
            row.status = 'error';
            return;
          }
          const remote = { ...current, value: normalizeSlotValue(row.slot, current.value) };
          const currentDesired =
            row.desired === undefined ? undefined : normalizeSlotValue(row.slot, row.desired);
          if (!sameValue(currentDesired, remote.value)) {
            row.conflict = remote;
            return;
          }
          row.confirmed = remote;
        } else if (result.status === 'saved') {
          const saved = { ...result.draft, value: normalizeSlotValue(row.slot, result.draft.value) };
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
    })()
      .catch(() => {
        row.status = 'error';
      })
      .finally(() => {
        row.work = undefined;
        if (!ac.signal.aborted) redraw();
      });
    return row.work;
  }

  function queue(slot: AnswerDraftSlot, value: DraftValue) {
    const row = register(slot);
    row.desired = normalizeSlotValue(slot, value);
    clearTimeout(row.timer);
    row.timer = setTimeout(() => {
      void process(row);
    }, 400);
  }

  async function flush(nodeId?: NodeId) {
    const selectRows = () =>
      [...rows.current.values()].filter((row) => nodeId === undefined || row.slot.nodeId === nodeId);
    for (let pass = 0; pass < 2; pass += 1) {
      const selected = selectRows();
      await Promise.all(selected.map(process));
      const needsSecondPass = selected.some(
        (row) => row.desired !== undefined && !row.conflict && !row.status && !row.work,
      );
      if (!needsSecondPass) break;
    }
    const settled = selectRows();
    return {
      conflicted: settled.some((row) => row.conflict !== undefined && row.status !== 'locked'),
      unsettled: settled.some((row) => row.desired !== undefined),
    };
  }

  /**
   * 整卷交卷与单题刷盘桥：先将待存草稿刷盘，并将尚未冻结的 `slotId__ink` 脏手写笔迹
   * 同步调用 `/api/kernel/artifacts/freeze`（`ownclass.ink@1.0.0`）冻结为受核验 `ArtifactRef`。
   */
  async function flushDrafts(options?: {
    readonly nodeId?: NodeId | undefined;
    readonly freezeDirtyInk?: boolean | undefined;
  }) {
    const targetNodeId = options?.nodeId;
    const shouldFreeze = options?.freezeDirtyInk ?? true;
    const frozenRefs: Record<string, ArtifactRef> = {};

    const initialSync = await flush(targetNodeId);
    if (!shouldFreeze || initialSync.conflicted) {
      return { ...initialSync, frozenRefs };
    }

    const ac = lifecycle.current;
    if (!ac || ac.signal.aborted) {
      return { conflicted: false, unsettled: true, frozenRefs };
    }

    const inkRows = [...rows.current.values()].filter(
      (row) =>
        isInkDraftRow(row) &&
        row.slot.canSave &&
        (targetNodeId === undefined || row.slot.nodeId === targetNodeId),
    );

    for (const row of inkRows) {
      const candidate = row.desired !== undefined ? row.desired : row.confirmed?.value;
      const ref = await freezePendingInkDraftValue(
        client,
        runId,
        row.slot.nodeId,
        candidate,
        AbortSignal.any([ac.signal, AbortSignal.timeout(15_000)]),
      );
      if (!ref || ac.signal.aborted) continue;
      const frozenEnvelope = JSON.stringify({ kind: 'frozen_ink_draft_v1', ref });
      frozenRefs[row.slot.key] = ref;
      row.slot.apply(frozenEnvelope);
      row.desired = normalizeSlotValue(row.slot, frozenEnvelope);
      await process(row);
    }

    const finalSync = await flush(targetNodeId);
    return { ...finalSync, frozenRefs };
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

  const rowList = [...rows.current.values()];
  const bannerDigestByNode: Record<string, string> = {};
  for (const row of rowList) {
    if (row.conflict || row.status === 'error' || row.status === 'locked') {
      const nid = row.slot.nodeId;
      const conflictSig = row.conflict ? `${row.conflict.revision}:${JSON.stringify(row.conflict.value)}` : '';
      const entrySig = `${row.slot.key}:${row.status ?? ''}:${conflictSig}:${row.slot.canSave}`;
      bannerDigestByNode[nid] = bannerDigestByNode[nid]
        ? `${bannerDigestByNode[nid]}|${entrySig}`
        : entrySig;
    }
  }

  const controller: {
    register: typeof register;
    process: typeof process;
    queue: typeof queue;
    flush: typeof flush;
    flushDrafts: typeof flushDrafts;
    resolve: typeof resolve;
    valueAt: typeof valueAt;
    rows: DraftRow[];
    bannerDigestByNode?: Readonly<Record<string, string>> | undefined;
  } = {
    register,
    process,
    queue,
    flush,
    flushDrafts,
    resolve,
    valueAt,
    rows: rowList,
    bannerDigestByNode,
  };
  return controller;
}
