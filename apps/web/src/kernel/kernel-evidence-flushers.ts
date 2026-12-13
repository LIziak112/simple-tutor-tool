/**
 * 后台未挂载题卡的演草纸与题干圈画云端刷盘器 + 已交卷只读本机离线仓幂等清理（`A-M4` / `B-D7` / `B-D10`）。
 */
import type { NodeId, ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec } from '@ownclass/web-sdk';
import { noteDocSchema, selectEffectiveNodeDelivery } from '@tutor/contract';
import { z } from 'zod';
import {
  clearAnnotationSyncEntry,
  getAnnotationSyncEntry,
  getAnnotationSyncStatus,
  isTerminalAnnotationDeniedError,
  setAnnotationSyncStatus,
  setNodeActiveAnnotationFlag,
} from './annotation-sync-registry.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import {
  compactConfirmedNativeStrokes,
  inkChange,
  mergeStrokes,
  readAnnotationDraft,
  storedInkSchema,
} from './kernel-annotation-model.js';
import {
  classifyScratchpadHttpFailure,
  parseStoredScratchpadVersion,
  type ScratchpadDeniedKind,
  scratchDraftKey,
} from './scratchpad-doc-repair.js';

const cloudScratchReadSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    revision: z.number().int().nonnegative(),
    document: noteDocSchema.nullable(),
  }),
});

const cloudScratchWriteSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    status: z.literal('saved'),
    newRevision: z.number().int().positive(),
  }),
});

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function questionAnnotationDraftKey(
  localScope: string,
  runId: string,
  nodeId: string,
): string {
  return 'ownclass:question-ink:v1:' + JSON.stringify([localScope, runId, nodeId]);
}

function scratchDraftEndpointUrl(runId: string, nodeId: string): string {
  return `/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}`;
}

export async function flushStoredScratchpadWithCircuitBreaker(
  runId: RunId,
  nodeId: string,
  scope: string,
): Promise<{
  readonly ok: boolean;
  readonly denied?: ScratchpadDeniedKind | undefined;
}> {
  try {
    await inkDraftVault.ensureHydrated();
    const key = scratchDraftKey(scope, nodeId);
    const raw = inkDraftVault.readSync(key);
    if (raw === undefined) return { ok: true };
    const parsed = parseStoredScratchpadVersion(raw);
    if (!parsed) return { ok: false };
    const { version } = parsed;
    if (!version.mutationId) return { ok: true };
    if (version.deniedReason) {
      return { ok: false, denied: version.deniedReason };
    }
    const url = scratchDraftEndpointUrl(runId, nodeId);
    const signal = AbortSignal.timeout(8_000);
    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-portal': 'student' },
      credentials: 'include',
      signal,
      body: JSON.stringify({
        expectedRevision: version.revision,
        mutationId: version.mutationId,
        document: version.document,
      }),
    });

    if (!response.ok) {
      let errCode: string | undefined;
      try {
        const errBody: unknown = await response.json();
        if (isPlainRecord(errBody) && typeof errBody['error'] === 'string') {
          errCode = errBody['error'];
        }
      } catch {
        // Ignore non-JSON error body
      }
      const kind = classifyScratchpadHttpFailure(response.status, errCode);
      if (kind === 'denied_access' || kind === 'denied_content') {
        if (inkDraftVault.readSync(key) === raw) {
          await inkDraftVault.write(
            key,
            JSON.stringify({ ...version, deniedReason: kind }),
          );
        }
        return { ok: false, denied: kind };
      }
      if (kind === 'conflict') {
        const readRes = await fetch(url, {
          headers: { 'x-portal': 'student' },
          credentials: 'include',
          signal,
        });
        if (readRes.ok) {
          const remote = cloudScratchReadSchema.safeParse(await readRes.json());
          if (
            remote.success &&
            JSON.stringify(remote.data.value.document) === JSON.stringify(version.document) &&
            inkDraftVault.readSync(key) === raw
          ) {
            const wrote = await inkDraftVault.write(
              key,
              JSON.stringify({
                revision: remote.data.value.revision,
                document: version.document,
              }),
            );
            return { ok: wrote };
          }
        }
      }
      return { ok: false };
    }

    const saved = cloudScratchWriteSchema.safeParse(await response.json());
    if (!saved.success || inkDraftVault.readSync(key) !== raw) {
      return { ok: false };
    }
    const wrote = await inkDraftVault.write(
      key,
      JSON.stringify({
        revision: saved.data.value.newRevision,
        document: version.document,
      }),
    );
    return { ok: wrote };
  } catch {
    return { ok: false };
  }
}

export async function flushStoredNodeAnnotation(
  client: OwnClassKernelClient,
  runId: RunId,
  nodeId: string,
  localScope: string,
  onConfirmed?: () => void,
): Promise<boolean> {
  try {
    await inkDraftVault.ensureHydrated();
    const key = questionAnnotationDraftKey(localScope, runId, nodeId);
    const raw = inkDraftVault.readSync(key);
    if (raw === undefined) return true;
    const parsed = storedInkSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return false;
    if (!parsed.data.pending) return true;
    if (parsed.data.syncStatus === 'denied') return false;

    let change = inkChange(parsed.data.pending);
    let confirmed = parsed.data.confirmed;

    let result = await client.saveNodeAnnotation(
      {
        runId,
        nodeId,
        mutationId: change.mutationId,
        expectedRevision: change.draft.revision,
        draft: change.payload,
      },
      AbortSignal.timeout(8_000),
    );

    if (
      result.ok &&
      result.value.status === 'revision_conflict' &&
      change.draft.kind === 'native'
    ) {
      const latest = await client.getNodeAnnotation(runId, nodeId, AbortSignal.timeout(8_000));
      const remote = latest.ok ? readAnnotationDraft(latest.value, nodeId) : undefined;
      if (remote?.kind === 'native') {
        change = inkChange({
          draft: {
            ...remote,
            strokes: mergeStrokes(confirmed, change.draft, remote),
          },
          mutationId: crypto.randomUUID(),
        });
        confirmed = remote;
        result = await client.saveNodeAnnotation(
          {
            runId,
            nodeId,
            mutationId: change.mutationId,
            expectedRevision: change.draft.revision,
            draft: change.payload,
          },
          AbortSignal.timeout(8_000),
        );
      }
    }

    if (result.ok && result.value.status === 'saved' && change.draft.kind === 'native') {
      if ((inkDraftVault.readSync(key) ?? undefined) !== raw) return false;
      const nextConfirmed = {
        ...change.draft,
        revision: result.value.newRevision,
        strokes: compactConfirmedNativeStrokes(change.draft.strokes),
      };
      const ok = await inkDraftVault.write(
        key,
        JSON.stringify({ confirmed: nextConfirmed, syncStatus: 'synced' }),
      );
      setNodeActiveAnnotationFlag(
        runId,
        nodeId,
        nextConfirmed.strokes.some((s) => !s.deleted) || Boolean(nextConfirmed.marks?.length),
      );
      clearAnnotationSyncEntry(runId, nodeId);
      onConfirmed?.();
      return ok;
    }

    const denied = !result.ok && isTerminalAnnotationDeniedError(result.error);
    const nextStatus = denied ? 'denied' : 'failed';
    if ((inkDraftVault.readSync(key) ?? undefined) === raw) {
      await inkDraftVault.write(
        key,
        JSON.stringify({ ...parsed.data, syncStatus: nextStatus }),
      );
    }
    setAnnotationSyncStatus(runId, nodeId, nextStatus, undefined);
    return false;
  } catch {
    return false;
  }
}

export async function flushNodeAnnotationEvidence(
  client: OwnClassKernelClient,
  runId: RunId,
  nodeId: string,
  localScope: string | undefined,
  onSettled?: () => void,
): Promise<boolean> {
  const liveEntry = getAnnotationSyncEntry(runId, nodeId);
  if (liveEntry?.flush) {
    if (liveEntry.status === 'denied') return false;
    await liveEntry.flush();
    onSettled?.();
    return getAnnotationSyncStatus(runId, nodeId) === 'synced';
  }
  if (localScope) {
    return await flushStoredNodeAnnotation(client, runId, nodeId, localScope, onSettled);
  }
  return getAnnotationSyncStatus(runId, nodeId) === 'synced';
}

/**
 * `B-D10`：已交卷只读（`readOnly === true`）且无活动冲突横幅时，幂等清理该 `runId` 遗留的提交前草稿条目。
 */
export async function pruneSettledRunVaultEntries(
  input: {
    readonly runId: RunId;
    readonly localScope: string | undefined;
    readonly readOnly: boolean;
    readonly hasActiveConflict: boolean;
  },
  onPruned?: () => void,
): Promise<number> {
  if (!input.readOnly || input.hasActiveConflict || !input.localScope) return 0;
  try {
    const parsedScope: unknown = JSON.parse(input.localScope);
    if (!Array.isArray(parsedScope) || parsedScope[3] !== input.runId) {
      return 0;
    }
  } catch {
    return 0;
  }

  await inkDraftVault.ensureHydrated();
  const scopeJson = JSON.stringify(input.localScope);
  const runJson = JSON.stringify(input.runId);
  const prefixes = [
    `ownclass:formal-answer:v1:[${scopeJson},`,
    `ownclass:scratchpad:v1:[${scopeJson},`,
    `ownclass:question-ink:v1:[${scopeJson},${runJson},`,
  ];

  const keysToRemove: string[] = [];
  for (const prefix of prefixes) {
    for (const entry of inkDraftVault.listEntriesByPrefix(prefix)) {
      keysToRemove.push(entry.key);
    }
  }
  if (keysToRemove.length === 0) return 0;

  await Promise.all(keysToRemove.map((key) => inkDraftVault.remove(key)));
  onPruned?.();
  return keysToRemove.length;
}

export function resolveNodeQuestionNo(
  view: ProjectedView | null,
  nodeId: string,
  specNodes?: PublicRunSpec['nodes'] | undefined,
): number {
  if (specNodes) {
    const idx = specNodes.findIndex((n) => n.nodeId === nodeId);
    if (idx >= 0) return idx + 1;
  }
  if (view?.nodes) {
    const idx = Object.keys(view.nodes).indexOf(nodeId);
    if (idx >= 0) return idx + 1;
  }
  return 1;
}

export function isOperationAlreadyDelivered(
  view: ProjectedView | null,
  nodeId: string,
  operationId: string,
): boolean {
  const nodeView = view?.nodes?.[nodeId as NodeId];
  return Boolean(nodeView?.attempts?.some((a) => a.deliveries.some((d) => d.operationId === operationId)));
}

export function detectDomMaterialInkIssue(nodeId: string): {
  readonly state: 'pending' | 'failed' | 'local_only' | null;
  readonly reason?: string;
} {
  if (typeof document === 'undefined') return { state: null };
  const cardEl = document.querySelector(`[data-question-id="${nodeId}"]`) ?? document.getElementById(`node-${nodeId}`);
  const section = cardEl?.closest('[data-material-group-key]');
  if (!section) return { state: null };
  for (const notice of section.querySelectorAll('[data-testid^="material-ink-local-notice-"]')) {
    const text = notice.textContent ?? '';
    if (text.includes('未保存')) return { state: 'failed', reason: '阅读材料圈画本机保存未完成' };
    if (text.includes('保存中')) return { state: 'pending', reason: '阅读材料圈画正在写入本机' };
    if (text.includes('已存')) return { state: 'local_only' };
  }
  return { state: null };
}

export function collectDeliveredInkDigests(nodeView: ProjectedNodeView | undefined): ReadonlySet<string> {
  const digests = new Set<string>();
  const effective = nodeView ? selectEffectiveNodeDelivery(nodeView) : undefined;
  if (!effective) return digests;
  for (const entry of effective.entries) {
    const direct = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
    if (direct?.kind === 'artifact_ref' && direct.ref.driverId === 'ownclass.ink') {
      digests.add(direct.ref.contentHash);
    }
  }
  return digests;
}
