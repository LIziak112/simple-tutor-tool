import { z } from 'zod';
import {
  type NamespaceId,
  type NodeId,
  NodeIdSchema,
  type PrincipalId,
  type RunId,
  type ScopeKey,
  ScopeKeySchema,
  type SlotId,
  SlotIdSchema,
} from './brands.js';

export function resolveFrozenSlotItemKey(
  spec: { readonly specId: string; readonly version: string },
  slot: { readonly itemRef?: { readonly itemId: string; readonly version: string } | undefined }
): string {
  return slot.itemRef ? `${slot.itemRef.itemId}@${slot.itemRef.version}` : `${spec.specId}@${spec.version}`;
}

export function makeAnswerDraftRunPrefix(input: {
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
  readonly runId: RunId;
}): string {
  return `slot_draft:v1|${input.namespaceId}|${input.principalId}|${input.runId}|`;
}

export function makeAnswerDraftScopeKey(input: {
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly frozenItemKey: string;
  readonly slotId: SlotId;
}): ScopeKey {
  return ScopeKeySchema.parse(
    `${makeAnswerDraftRunPrefix(input)}${input.nodeId}|${input.frozenItemKey}|${input.slotId}`
  );
}

export const LocalAnswerDraftConflictSchema = z.object({
  localValue: z.string(),
  localUpdatedAtMs: z.number(),
  remoteValue: z.string(),
  remoteRevision: z.number().int().nonnegative(),
  remoteUpdatedAtMs: z.number(),
});

export type AnswerDraftConflict = z.infer<typeof LocalAnswerDraftConflictSchema>;

export const LocalAnswerDraftEnvelopeSchema = z.object({
  kind: z.literal('slot_answer_draft_v1'),
  nodeId: NodeIdSchema,
  frozenItemKey: z.string().min(1),
  slotId: SlotIdSchema,
  value: z.string(),
  confirmedRevision: z.number().int().nonnegative(),
  dirty: z.boolean(),
  updatedAtMs: z.number(),
  conflict: LocalAnswerDraftConflictSchema.optional(),
});

export type LocalAnswerDraftEnvelope = z.infer<typeof LocalAnswerDraftEnvelopeSchema>;

export interface SlotAnswerDraftEntry {
  readonly nodeId: NodeId;
  readonly frozenItemKey: string;
  readonly slotId: SlotId;
  readonly value: string;
  readonly confirmedRevision: number;
  readonly localSavedValue: string | null;
  readonly localSavePending: boolean;
  readonly localSaveError: string | null;
  readonly serverSyncedValue: string | null;
  readonly serverSyncPending: boolean;
  readonly serverSyncOffline: boolean;
  readonly serverSyncError: string | null;
  readonly updatedAtMs: number;
  readonly conflict: AnswerDraftConflict | null;
}

export type AnswerDraftHydrationState = 'loading' | 'ready' | 'read_error';

export type AnswerDraftSaveTone = 'saved' | 'saving' | 'offline' | 'error' | 'readonly';

export interface AnswerDraftSaveIndicator {
  readonly tone: AnswerDraftSaveTone;
  readonly label: string;
}

export function shouldProtectBeforeUnload(
  entries: Readonly<Record<string, SlotAnswerDraftEntry>>
): boolean {
  for (const entry of Object.values(entries)) {
    if (entry.localSavePending || entry.localSaveError !== null || entry.localSavedValue !== entry.value) {
      return true;
    }
  }
  return false;
}

export function deriveAnswerDraftSaveIndicator(input: {
  readonly readOnly: boolean;
  readonly hasFormalSubmitInFlight: boolean;
  readonly hydration: AnswerDraftHydrationState;
  readonly entries: Readonly<Record<string, SlotAnswerDraftEntry>>;
}): AnswerDraftSaveIndicator {
  if (input.readOnly) {
    return { tone: 'readonly', label: '已交卷 · 只读' };
  }
  if (input.hasFormalSubmitInFlight) {
    return { tone: 'saving', label: '正在提交…' };
  }

  const list = Object.values(input.entries);
  if (list.some((e) => e.localSaveError !== null)) {
    return { tone: 'error', label: '草稿未落盘 · 请勿刷新' };
  }
  if (list.some((e) => e.conflict !== null)) {
    return { tone: 'error', label: '检测到多端草稿冲突' };
  }
  if (input.hydration === 'read_error') {
    return { tone: 'error', label: '草稿读取异常' };
  }
  if (input.hydration === 'loading') {
    return { tone: 'saving', label: '正在读取草稿…' };
  }
  if (list.some((e) => e.localSavePending)) {
    return { tone: 'saving', label: '正在保存草稿…' };
  }
  if (list.some((e) => e.serverSyncError !== null)) {
    return { tone: 'error', label: '云端同步异常（本机已保存）' };
  }
  if (list.some((e) => e.serverSyncPending)) {
    return { tone: 'saving', label: '本机已保存 · 正在同步…' };
  }
  if (list.some((e) => e.serverSyncOffline || (e.localSavedValue === e.value && e.serverSyncedValue !== e.value))) {
    return { tone: 'offline', label: '已保存至本机（离线待同步）' };
  }

  let maxConfirmedRevision = 0;
  let hasServerSynced = false;
  for (const e of list) {
    if (e.serverSyncedValue === e.value && e.confirmedRevision > 0) {
      hasServerSynced = true;
      if (e.confirmedRevision > maxConfirmedRevision) {
        maxConfirmedRevision = e.confirmedRevision;
      }
    }
  }
  if (hasServerSynced) {
    return { tone: 'saved', label: `草稿已同步 · v${maxConfirmedRevision}` };
  }
  if (list.some((e) => e.localSavedValue === e.value && e.localSavedValue !== null)) {
    return { tone: 'saved', label: '已保存至本机' };
  }

  return { tone: 'readonly', label: '未修改' };
}
