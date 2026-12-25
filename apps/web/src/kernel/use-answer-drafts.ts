import type { ArtifactRef, NodeId, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  type KernelAnswerDraft,
  parseFrozenKernelInkDraft,
  parseKernelInkDraftString,
  serializeKernelInkDoc,
  studentAnswerSchema,
} from '@tutor/contract';
import { createRef, useEffect, useMemo, useReducer } from 'react';
import { randomUuid } from '@/lib/uuid';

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
  intent?: DraftIntent | undefined;
  unverified?: UnverifiedSave | undefined;
  readonly desired?: DraftValue | undefined;
  confirmed?: KernelAnswerDraft | undefined;
  conflict?: KernelAnswerDraft | undefined;
  status?: 'pending' | 'error' | 'locked' | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
  work?: Promise<void> | undefined;
}

interface DraftIntent {
  readonly value: DraftValue;
  readonly clientMutationId: string;
}

type UnverifiedSave =
  | { kind: 'sent'; intent: DraftIntent }
  | { kind: 'replayed'; receipt: KernelAnswerDraft };

function createDraftIntent(value: DraftValue): DraftIntent {
  return { value: Array.isArray(value) ? [...value] : value, clientMutationId: randomUuid() };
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
  // 离开场次后才执行的回调也只能看到原场次的行。
  const { rows, lifecycle } = useMemo(() => ({
    rows: new Map<string, DraftRow>(),
    lifecycle: createRef<AbortController>(),
  }), [client, runId]);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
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
      for (const row of rows.values()) clearTimeout(row.timer);
      rows.clear();
    };
  }, [rows, lifecycle]);

  function register(slot: AnswerDraftSlot) {
    const existing = rows.get(slot.key);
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
    const row: DraftRow = {
      slot,
      intent: existingValue === undefined ? undefined : createDraftIntent(existingValue),
      get desired() {
        return this.intent?.value;
      },
    };
    rows.set(slot.key, row);
    return row;
  }

  function process(row: DraftRow) {
    const ac = lifecycle.current;
    if (!ac || ac.signal.aborted || rows.get(row.slot.key) !== row) return;
    clearTimeout(row.timer);
    row.timer = undefined;
    if (row.work || row.conflict || (row.confirmed && row.desired === undefined)) return row.work;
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
        if (row.desired !== undefined && !sameValue(row.desired, remote.value) && remote.revision !== 0) {
          row.conflict = remote;
          return;
        }
        row.confirmed = remote;
        if (row.desired === undefined && remote.revision !== 0) row.slot.apply(remote.value);
      }
      while (row.intent && row.confirmed) {
        // 同号重发只会拿到当时的收据。读回失败时，下次只重试读取。
        if (row.unverified?.kind === 'replayed') {
          const { receipt } = row.unverified;
          const latest = await client.getAnswerDraft(runId, nodeId, slotId, requestSignal());
          if (ac.signal.aborted) return;
          if (latest.status !== 'saved' || latest.draft.revision < receipt.revision) {
            row.status = 'error';
            return;
          }
          const remote = { ...latest.draft, value: normalizeSlotValue(row.slot, latest.draft.value) };
          if (remote.revision !== receipt.revision || !sameValue(remote.value, receipt.value)) {
            row.conflict = remote;
            return;
          }
          row.confirmed = remote;
          row.unverified = undefined;
          continue;
        }
        const intent = row.intent;
        if (!row.unverified && sameValue(intent.value, row.confirmed.value)) {
          row.intent = undefined;
          break;
        }
        if (!row.slot.canSave) {
          row.conflict = row.confirmed;
          row.status = 'locked';
          return;
        }
        const expectedRevision = row.confirmed.revision;
        const retry = row.unverified?.intent === intent;
        row.unverified = { kind: 'sent', intent };
        const result = await client.saveAnswerDraft(
          runId,
          nodeId,
          slotId,
          { expectedRevision, ...intent },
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
          if (!sameValue(row.desired, remote.value)) {
            row.conflict = remote;
            return;
          }
          row.confirmed = remote;
        } else if (result.status === 'saved') {
          const saved = { ...result.draft, value: normalizeSlotValue(row.slot, result.draft.value) };
          if (saved.revision <= expectedRevision || !sameValue(intent.value, saved.value)) {
            row.status = 'error';
            return;
          }
          if (retry) {
            row.unverified = { kind: 'replayed', receipt: saved };
            continue;
          }
          row.confirmed = saved;
        } else {
          if (row.intent !== intent) continue;
          row.status = 'error';
          return;
        }
        row.unverified = undefined;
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
    const normalized = normalizeSlotValue(slot, value);
    if (!sameValue(row.desired, normalized)) row.intent = createDraftIntent(normalized);
    clearTimeout(row.timer);
    row.timer = setTimeout(() => {
      void process(row);
    }, 400);
  }

  async function flush(nodeId?: NodeId) {
    const ac = lifecycle.current;
    const selectRows = () =>
      [...rows.values()].filter((row) => nodeId === undefined || row.slot.nodeId === nodeId);
    for (let pass = 0; pass < 2; pass += 1) {
      const selected = selectRows();
      await Promise.all(selected.map(process));
      if (!ac || ac.signal.aborted) return { conflicted: false, unsettled: true };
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
    const interrupted = { conflicted: false, unsettled: true, frozenRefs };

    const ac = lifecycle.current;
    const initialSync = await flush(targetNodeId);
    if (!shouldFreeze || initialSync.conflicted || initialSync.unsettled) {
      return { ...initialSync, frozenRefs };
    }

    if (!ac || ac.signal.aborted) return interrupted;

    const inkRows = [...rows.values()].filter(
      (row) =>
        isInkDraftRow(row) &&
        row.slot.canSave &&
        (targetNodeId === undefined || row.slot.nodeId === targetNodeId),
    );

    const frozen = new Map<DraftRow, { ref: ArtifactRef; value: DraftValue }>();
    let changed = false;
    for (const row of inkRows) {
      if (ac.signal.aborted) return interrupted;
      const candidate = row.intent ?? row.confirmed;
      const ref = await freezePendingInkDraftValue(
        client,
        runId,
        row.slot.nodeId,
        candidate?.value,
        AbortSignal.any([ac.signal, AbortSignal.timeout(15_000)]),
      );
      if (ac.signal.aborted) return interrupted;
      if (!ref) continue;
      if (candidate !== (row.intent ?? row.confirmed) || row.conflict || !row.slot.canSave) {
        changed = true;
        continue;
      }
      const frozenEnvelope = JSON.stringify({ kind: 'frozen_ink_draft_v1', ref });
      row.slot.apply(frozenEnvelope);
      row.intent = createDraftIntent(normalizeSlotValue(row.slot, frozenEnvelope));
      frozen.set(row, { ref, value: row.intent.value });
      await process(row);
    }

    const finalSync = await flush(targetNodeId);
    if (ac.signal.aborted) return interrupted;
    for (const [row, { ref, value }] of frozen) {
      if (row.intent || row.conflict || !row.slot.canSave || !sameValue(row.confirmed?.value, value)) {
        changed = true;
        continue;
      }
      frozenRefs[row.slot.key] = ref;
    }
    return { ...finalSync, unsettled: changed || finalSync.unsettled, frozenRefs };
  }

  function resolve(row: DraftRow, choice: 'cloud' | 'local') {
    const remote = row.conflict;
    if (!remote || rows.get(row.slot.key) !== row) return;
    row.confirmed = remote;
    row.conflict = undefined;
    row.unverified = undefined;
    row.status = undefined;
    if (choice === 'cloud') {
      row.intent = undefined;
      row.slot.apply(remote.value);
      redraw();
    } else {
      if (row.intent) row.intent = createDraftIntent(row.intent.value);
      void process(row);
    }
  }

  function valueAt(key: string) {
    const row = rows.get(key);
    if (row?.desired !== undefined) return row.desired;
    return row?.confirmed?.revision ? row.confirmed.value : undefined;
  }

  const rowList = [...rows.values()];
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
