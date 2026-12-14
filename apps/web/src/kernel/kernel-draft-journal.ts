/** Local draft persistence via InkDraftVault, submission journal Zod schemas, and cloud-draft bridge. */
import {
  KERNEL_ID_PATTERN, type ArtifactRef, type AttemptId, type DeliveryId,
  type NodeId, type OperationId, type ProjectedView, type RunId, type SlotId,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { kernelInkDocSchema, parseFrozenKernelInkDraft, parseKernelInkDraftString } from '@tutor/contract';
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { encodeKernelInkDraftString, type KernelInkDoc } from './KernelInkPad.js';
import { extractScalarDraftsFromView, unwrapLegacyAnswerValue } from './kernel-attempt-formatters.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import { type AnswerDraftSlot, useAnswerDrafts } from './use-answer-drafts.js';

export type DraftReceiptState = 'loading' | 'ready' | 'saved' | 'read_error' | 'write_error';
export const SCALAR_DRAFT_VAULT_COALESCE_MS = 150;
type SpecNode = PublicRunSpec['nodes'][number];
type SpecNodeSlot = SpecNode['slots'][number];
type PublicItemMap = ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;

const kernelIdSchema = <T extends string>() => z.custom<T>((v) => typeof v === 'string' && KERNEL_ID_PATTERN.test(v));
const localInkDoc: z.ZodType<KernelInkDoc> = kernelInkDocSchema;
const slotId = kernelIdSchema<SlotId>();
const operationId = kernelIdSchema<OperationId>();

export const attemptIntent = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('start_new'), expectedAttemptCount: z.number().int().nonnegative() }),
  z.object({ mode: z.literal('continue'), attemptId: kernelIdSchema<AttemptId>() }),
]);
export const formalInkRef: z.ZodType<ArtifactRef> = z.object({
  schemaVersion: z.literal(1), revision: z.number().int().positive(),
  artifactId: kernelIdSchema<ArtifactRef['artifactId']>(), driverId: z.literal('ownclass.ink'),
  driverVersion: z.string(), mimeType: z.string(),
  contentHash: z.custom<ArtifactRef['contentHash']>((v) => typeof v === 'string' && /^sha256:jcs-v1:[a-f0-9]{64}$/.test(v)),
});
const localInkDraft = z.union([localInkDoc, formalInkRef]);
const amendments = z.record(z.string(), kernelIdSchema<DeliveryId>()).optional();
const preparedCompanionInk = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ink'), value: localInkDoc }),
  z.object({ kind: z.literal('artifact_ref'), ref: formalInkRef }),
]).optional();

export const submissionJournal = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('prepared'), operationId, attemptIntent, amendments,
    companionInk: preparedCompanionInk,
    specSlotSignature: z.string().optional(),
    clientElapsedMs: z.number().finite().nonnegative().optional(),
    entries: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('scalar'), slotId, value: z.string() }),
      z.object({ kind: z.literal('ink'), slotId, value: localInkDoc }),
      z.object({ kind: z.literal('artifact_ref'), slotId, ref: formalInkRef }),
    ])).min(1),
  }),
  z.object({
    state: z.literal('frozen'), operationId, attemptIntent, amendments,
    companionInk: formalInkRef.optional(),
    specSlotSignature: z.string().optional(),
    clientElapsedMs: z.number().finite().nonnegative().optional(),
    entries: z.array(z.object({
      slotId, payload: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('scalar'), value: z.string() }),
        z.object({ kind: z.literal('artifact_ref'), ref: formalInkRef }),
      ]),
    })).min(1),
  }),
]);
export type SubmissionJournal = z.infer<typeof submissionJournal>;
export type PreparedSubmissionJournal = Extract<SubmissionJournal, { state: 'prepared' }>;
export type FrozenSubmissionJournal = Extract<SubmissionJournal, { state: 'frozen' }>;

export function computeNodeSlotSignature(nodeSpec: SpecNode): string {
  return nodeSpec.slots
    .map((slot) => {
      const refKey = slot.itemRef ? `${slot.itemRef.itemId}@${slot.itemRef.version}` : '';
      return `${slot.slotId}:${[...slot.acceptKinds].sort().join(',')}:${slot.artifactDriverId ?? ''}:${refKey}`;
    })
    .join('|');
}

export function draftStorageKey(scope: string, kind: 'scalar' | 'ink' | 'submission', key: string): string {
  return `ownclass:formal-answer:v1:${JSON.stringify([scope, kind, key])}`;
}
export function invalidatedJournalStorageKey(journalKey: string): string {
  return `${journalKey}:invalidated`;
}
export function dirtyInkStorageKey(scope: string): string {
  return `ownclass:formal-answer:v1:${JSON.stringify([scope, 'dirty_ink'])}`;
}
export function readLocalDraft<T>(key: string, schema: z.ZodType<T>): T | undefined {
  const raw = inkDraftVault.readSync(key);
  return raw === undefined ? undefined : schema.parse(JSON.parse(raw));
}
export function invalidateSubmissionJournal(journalKey: string, reason: string, staleOperationId?: string): void {
  const marker = JSON.stringify({
    invalidatedAt: new Date().toISOString(),
    reason,
    ...(staleOperationId ? { operationId: staleOperationId } : {}),
  });
  void inkDraftVault.write(invalidatedJournalStorageKey(journalKey), marker);
  void inkDraftVault.remove(journalKey);
}
export function readSubmissionJournalSafely(journalKey: string): SubmissionJournal | undefined {
  const raw = inkDraftVault.readSync(journalKey);
  if (raw === undefined) return undefined;
  try {
    const parsed = submissionJournal.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Corrupted JSON falls through to safe invalidation
  }
  invalidateSubmissionJournal(journalKey, 'corrupted_journal_schema');
  return undefined;
}
export async function persistSubmissionJournal(journalKey: string, record: SubmissionJournal): Promise<void> {
  try {
    await inkDraftVault.writeStrict(journalKey, JSON.stringify(record));
  } catch {
    throw new Error('提交记录未能存到本机，请重试。');
  }
}
export function clearSubmissionJournal(journalKey: string, submittedOperationId: OperationId): void {
  if (readSubmissionJournalSafely(journalKey)?.operationId === submittedOperationId) {
    void inkDraftVault.remove(journalKey);
  }
}
export function hasActiveInkStrokes(doc: KernelInkDoc | undefined): boolean {
  return Boolean(doc?.strokes.some((stroke) => !stroke.deleted && stroke.points.length));
}

type HydratedLocalDrafts = {
  scalars: Record<string, string>;
  inks: Record<string, KernelInkDoc>;
  frozen: Record<string, ArtifactRef>;
  dirtyInks: string[];
};

function readSlotStoredDraft(localScope: string, nodeId: NodeId, slot: SpecNodeSlot, out: HydratedLocalDrafts): void {
  const key = `${nodeId}:${slot.slotId}`;
  if (slot.acceptKinds.includes('scalar')) {
    const value = readLocalDraft(draftStorageKey(localScope, 'scalar', key), z.string());
    if (value !== undefined) out.scalars[key] = value;
  }
  if (slot.artifactDriverId !== 'ownclass.ink' || !slot.acceptKinds.includes('artifact_ref')) return;
  const doc = readLocalDraft(draftStorageKey(localScope, 'ink', key), localInkDraft);
  if (!doc) return;
  if ('artifactId' in doc) out.frozen[key] = doc;
  else out.inks[key] = doc;
}

function readAllStoredNodeDrafts(localScope: string, nodes: PublicRunSpec['nodes']): HydratedLocalDrafts {
  const validInkKeys = new Set<string>();
  const out: HydratedLocalDrafts = { scalars: {}, inks: {}, frozen: {}, dirtyInks: [] };
  for (const node of nodes) {
    for (const slot of node.slots) {
      readSlotStoredDraft(localScope, node.nodeId, slot, out);
      if (slot.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref')) {
        validInkKeys.add(`${node.nodeId}:${slot.slotId}`);
      }
    }
  }
  const storedDirty = readLocalDraft(dirtyInkStorageKey(localScope), z.array(z.string())) ?? [];
  out.dirtyInks = storedDirty.filter((k) => validInkKeys.has(k));
  return out;
}

function canNodeSaveCloudDraft(view: ProjectedView | null, nodeId: NodeId): boolean {
  if (!view || view.deadlinePassed) return false;
  const commands = view.nodes?.[nodeId]?.allowedCommands;
  return Boolean(commands?.includes('submit_delivery') || commands?.includes('amend_delivery'));
}
function slotCloudKinds(slot: SpecNodeSlot): ('scalar' | 'ink')[] {
  const kinds: ('scalar' | 'ink')[] = [];
  if (slot.acceptKinds.includes('scalar')) kinds.push('scalar');
  if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink') kinds.push('ink');
  return kinds;
}

interface CloudSlotFactoryDeps {
  readonly localScope: string; readonly nodeId: NodeId; readonly slot: SpecNodeSlot; readonly canSave: boolean;
  readonly hasPriorDelivery: boolean;
  readonly item: RunBootstrapData['publicItems'][number] | undefined;
  readonly latestScalarDraftsRef: MutableRefObject<Record<string, string>>;
  readonly latestInkDraftsRef: MutableRefObject<Record<string, KernelInkDoc>>;
  readonly latestFrozenInkRef: MutableRefObject<Record<string, ArtifactRef | undefined>>;
  readonly setScalarDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  readonly setInkDrafts: React.Dispatch<React.SetStateAction<Record<string, KernelInkDoc>>>;
  readonly setFrozenInk: React.Dispatch<React.SetStateAction<Record<string, ArtifactRef | undefined>>>;
  readonly storeDraft: (kind: 'scalar' | 'ink', key: string, value: string | KernelInkDoc | ArtifactRef, coalesceMs?: number) => void;
  readonly markInkDirty: (key: string) => void;
}

function createScalarCloudSlot(deps: CloudSlotFactoryDeps, key: string): AnswerDraftSlot {
  const storageKey = draftStorageKey(deps.localScope, 'scalar', key);
  return {
    key: `scalar:${key}`, nodeId: deps.nodeId, slotId: deps.slot.slotId, canSave: deps.canSave,
    normalize: (value) => unwrapLegacyAnswerValue(value),
    readLocal: () => readLocalDraft(storageKey, z.string()) ?? (deps.canSave ? fixedOrderingScalar(deps.item) : undefined),
    apply: (value) => {
      const scalar = unwrapLegacyAnswerValue(value);
      deps.latestScalarDraftsRef.current = { ...deps.latestScalarDraftsRef.current, [key]: scalar };
      deps.setScalarDrafts((current) => ({ ...current, [key]: scalar }));
      deps.storeDraft('scalar', key, scalar);
    },
  };
}

function createInkCloudSlot(deps: CloudSlotFactoryDeps, key: string): AnswerDraftSlot {
  const storageKey = draftStorageKey(deps.localScope, 'ink', key);
  return {
    key: `ink:${key}`, nodeId: deps.nodeId,
    slotId: deps.slot.acceptKinds.includes('scalar') ? `${deps.slot.slotId}__ink` : deps.slot.slotId,
    canSave: deps.canSave,
    normalize: (value) => {
      const ref = parseFrozenKernelInkDraft(value);
      if (ref) return JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: formalInkRef.parse(ref) });
      const doc = parseKernelInkDraftString(value);
      return doc ? encodeKernelInkDraftString(doc) || null : value;
    },
    readLocal: () => {
      const doc = readLocalDraft(storageKey, localInkDraft);
      if (doc && 'artifactId' in doc) return JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: doc });
      return doc ? encodeKernelInkDraftString(doc) || null : undefined;
    },
    apply: (value) => {
      const overwritingLocalConflict = deps.hasPriorDelivery && inkDraftVault.hasSync(storageKey);
      const frozen = parseFrozenKernelInkDraft(value);
      const ref = frozen ? formalInkRef.parse(frozen) : undefined;
      deps.latestFrozenInkRef.current = { ...deps.latestFrozenInkRef.current, [key]: ref };
      deps.setFrozenInk((current) => ({ ...current, [key]: ref }));
      const doc = parseKernelInkDraftString(value) ?? { engine: 'ink-kit', logicalWidth: 1000, strokes: [] };
      deps.latestInkDraftsRef.current = { ...deps.latestInkDraftsRef.current, [key]: doc };
      deps.setInkDrafts((current) => ({ ...current, [key]: doc }));
      deps.storeDraft('ink', key, ref ?? doc);
      if (overwritingLocalConflict) deps.markInkDirty(key);
    },
  };
}

async function flushFailedWritesToVault(
  failedWrites: Map<string, string>,
  setDraftReceipt: (s: DraftReceiptState) => void,
): Promise<boolean> {
  const entries = [...failedWrites.entries()];
  for (const [key, json] of entries) {
    try {
      await inkDraftVault.writeStrict(key, json);
      if (failedWrites.get(key) === json) {
        failedWrites.delete(key);
      }
    } catch {
      // Retain failed entry for subsequent retry
    }
  }
  const allFlushed = failedWrites.size === 0;
  setDraftReceipt(allFlushed ? 'saved' : 'write_error');
  return allFlushed;
}

function useBeforeUnloadDraftGuard(
  failedDraftWrites: MutableRefObject<Map<string, string>>,
  frozenInMemory: MutableRefObject<Map<NodeId, FrozenSubmissionJournal>>,
): void {
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      inkDraftVault.flushSyncOnTeardown();
      if (failedDraftWrites.current.size === 0 && frozenInMemory.current.size === 0) return;
      event.preventDefault(); event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => {
      inkDraftVault.flushSyncOnTeardown();
      window.removeEventListener('beforeunload', guard);
    };
  }, [failedDraftWrites, frozenInMemory]);
}

function shouldSkipInkUpdate(existing: KernelInkDoc | undefined, frozenRef: ArtifactRef | undefined, doc: KernelInkDoc): boolean {
  if (existing?.strokes === doc.strokes || (!existing && !doc.strokes.length)) return true;
  return Boolean(frozenRef && !doc.strokes.length);
}
function findSpecSlotByDraftKey(nodes: PublicRunSpec['nodes'], key: string) {
  for (const node of nodes) {
    const slot = node.slots.find((c) => `${node.nodeId}:${c.slotId}` === key);
    if (slot) return { nodeId: node.nodeId, slot };
  }
  return null;
}

function registerNodeCloudSlots(
  targetNodeId: NodeId,
  nodes: PublicRunSpec['nodes'],
  cloudDrafts: ReturnType<typeof useAnswerDrafts>,
  resolveSlot: (nodeId: NodeId, slot: SpecNodeSlot, kind: 'scalar' | 'ink') => AnswerDraftSlot | undefined,
  triggerProcess = true,
): void {
  const node = nodes.find((c) => c.nodeId === targetNodeId);
  if (!node) return;
  for (const slot of node.slots) {
    for (const kind of slotCloudKinds(slot)) {
      const entry = resolveSlot(targetNodeId, slot, kind);
      if (!entry) continue;
      const row = cloudDrafts.register(entry);
      if (triggerProcess) void cloudDrafts.process(row);
    }
  }
}

function nodeHasHydratedLocalDraft(
  node: SpecNode,
  deliveredScalars: Readonly<Record<string, string>>,
  scalarDrafts: Readonly<Record<string, string>>,
  inkDrafts: Readonly<Record<string, KernelInkDoc>>,
  frozenInk: Readonly<Record<string, ArtifactRef | undefined>>,
): boolean {
  return node.slots.some((slot) => {
    const key = `${node.nodeId}:${slot.slotId}`;
    if (inkDrafts[key] !== undefined || frozenInk[key] !== undefined) return true;
    if (!slot.acceptKinds.includes('scalar')) return false;
    const current = scalarDrafts[key];
    if (current === undefined) return false;
    const delivered = deliveredScalars[key];
    return delivered === undefined ? current.length > 0 : current !== delivered;
  });
}

export interface UseKernelDraftJournalParams {
  readonly runId: RunId; readonly localScope: string | undefined; readonly readOnly: boolean;
  readonly spec: PublicRunSpec; readonly publicItems: PublicItemMap; readonly client: OwnClassKernelClient;
  readonly initialView: ProjectedView | undefined; readonly view: ProjectedView | null; readonly activeNodeId: NodeId | undefined;
}
export interface KernelDraftJournalController {
  readonly scalarDrafts: Record<string, string>; readonly setScalarDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  readonly inkDrafts: Record<string, KernelInkDoc>; readonly frozenInk: Record<string, ArtifactRef | undefined>;
  readonly latestScalarDraftsRef?: MutableRefObject<Record<string, string>> | undefined;
  readonly latestInkDraftsRef?: MutableRefObject<Record<string, KernelInkDoc>> | undefined;
  readonly latestFrozenInkRef?: MutableRefObject<Record<string, ArtifactRef | undefined>> | undefined;
  readonly dirtyInkKeys: ReadonlySet<string>; readonly dirtyInkKeysRef: MutableRefObject<Set<string>>;
  readonly clearNodeDirtyInk: (nodeId: NodeId) => void;
  readonly draftReceipt: DraftReceiptState; readonly retryDraftRead: () => void; readonly retryLocalDraftWrites: () => void;
  readonly failedDraftWrites: MutableRefObject<Map<string, string>>; readonly frozenInMemory: MutableRefObject<Map<NodeId, FrozenSubmissionJournal>>;
  readonly drainVaultWrites?: (() => Promise<void>) | undefined;
  readonly cloudDrafts: ReturnType<typeof useAnswerDrafts>;
  readonly prepareForPwaUpdate: () => Promise<void>;
  readonly changeInkDraft: (key: string, doc: KernelInkDoc) => void; readonly changeScalarDraft: (nodeId: NodeId, slot: SpecNodeSlot, value: string) => void;
}

function useLocalDraftHydrationEffect(
  p: UseKernelDraftJournalParams,
  draftReadAttempt: number,
  latestScalarDraftsRef: MutableRefObject<Record<string, string>>,
  latestInkDraftsRef: MutableRefObject<Record<string, KernelInkDoc>>,
  latestFrozenInkRef: MutableRefObject<Record<string, ArtifactRef | undefined>>,
  setScalarDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>,
  setInkDrafts: React.Dispatch<React.SetStateAction<Record<string, KernelInkDoc>>>,
  setFrozenInk: React.Dispatch<React.SetStateAction<Record<string, ArtifactRef | undefined>>>,
  dirtyInkKeysRef: MutableRefObject<Set<string>>,
  setDirtyInkKeys: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
  setDraftReceipt: (s: DraftReceiptState) => void,
): void {
  useEffect(() => {
    if (p.readOnly || !p.localScope) {
      dirtyInkKeysRef.current = new Set();
      setDirtyInkKeys(new Set());
      setDraftReceipt('ready');
      return;
    }
    const scope = p.localScope;
    let cancelled = false;
    const applyHydratedScope = () => {
      const { scalars, inks, frozen, dirtyInks } = readAllStoredNodeDrafts(scope, p.spec.nodes);
      latestScalarDraftsRef.current = { ...latestScalarDraftsRef.current, ...scalars };
      latestInkDraftsRef.current = { ...inks, ...latestInkDraftsRef.current };
      latestFrozenInkRef.current = { ...frozen, ...latestFrozenInkRef.current };
      setScalarDrafts((prev) => ({ ...prev, ...scalars }));
      setInkDrafts((prev) => ({ ...inks, ...prev }));
      setFrozenInk((prev) => ({ ...frozen, ...prev }));
      const mergedDirty = new Set([...dirtyInks, ...dirtyInkKeysRef.current]);
      dirtyInkKeysRef.current = mergedDirty;
      setDirtyInkKeys(mergedDirty);
      setDraftReceipt(
        Object.keys(scalars).length || Object.keys(inks).length || Object.keys(frozen).length
          ? 'saved'
          : 'ready',
      );
    };
    try {
      if (inkDraftVault.tryHydrateSynchronously()) {
        applyHydratedScope();
        return () => {
          cancelled = true;
          inkDraftVault.flushSyncOnTeardown('ownclass:formal-answer:v1:');
        };
      }
    } catch {
      setDraftReceipt('read_error');
      return;
    }
    setDraftReceipt('loading');
    void (async () => {
      try {
        await inkDraftVault.hydrateScope(scope);
        if (!cancelled) applyHydratedScope();
      } catch {
        if (!cancelled) setDraftReceipt('read_error');
      }
    })();
    return () => {
      cancelled = true;
      inkDraftVault.flushSyncOnTeardown('ownclass:formal-answer:v1:');
    };
  }, [
    dirtyInkKeysRef, draftReadAttempt, latestFrozenInkRef, latestInkDraftsRef, latestScalarDraftsRef,
    p.localScope, p.readOnly, p.spec.nodes, setDirtyInkKeys, setDraftReceipt, setFrozenInk, setInkDrafts, setScalarDrafts,
  ]);
}

export function useKernelDraftJournal(p: UseKernelDraftJournalParams): KernelDraftJournalController {
  const initialScalars = p.initialView?.runId === p.runId ? extractScalarDraftsFromView(p.initialView) : {};
  const [scalarDrafts, setScalarDraftsState] = useState<Record<string, string>>(() => initialScalars);
  const [inkDrafts, setInkDrafts] = useState<Record<string, KernelInkDoc>>({});
  const [frozenInk, setFrozenInk] = useState<Record<string, ArtifactRef | undefined>>({});
  const latestScalarDraftsRef = useRef<Record<string, string>>(initialScalars);
  const latestInkDraftsRef = useRef<Record<string, KernelInkDoc>>({});
  const latestFrozenInkRef = useRef<Record<string, ArtifactRef | undefined>>({});
  const [dirtyInkKeys, setDirtyInkKeys] = useState<ReadonlySet<string>>(() => new Set());
  const dirtyInkKeysRef = useRef<Set<string>>(new Set());
  const [draftReceipt, setDraftReceipt] = useState<DraftReceiptState>('loading');
  const [draftReadAttempt, setDraftReadAttempt] = useState(0);
  const failedDraftWrites = useRef(new Map<string, string>());
  const frozenInMemory = useRef(new Map<NodeId, FrozenSubmissionJournal>());
  const editedScalars = useRef(new Map<string, string>());
  const editedInks = useRef(new Map<string, KernelInkDoc>());
  const activeScopeRef = useRef<string | undefined>(p.localScope);
  activeScopeRef.current = p.localScope;
  const cloudDrafts = useAnswerDrafts(p.client, p.runId);
  const previousCloudNode = useRef<NodeId>(undefined);
  const batchRegisteredScopeRef = useRef<string>('');
  const batchRegisteredNodesRef = useRef<Set<NodeId>>(new Set());

  const setScalarDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>> = useCallback((action) => {
    setScalarDraftsState((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      latestScalarDraftsRef.current = next;
      return next;
    });
  }, []);

  useBeforeUnloadDraftGuard(failedDraftWrites, frozenInMemory);
  useLocalDraftHydrationEffect(
    p, draftReadAttempt, latestScalarDraftsRef, latestInkDraftsRef, latestFrozenInkRef,
    setScalarDrafts, setInkDrafts, setFrozenInk, dirtyInkKeysRef, setDirtyInkKeys, setDraftReceipt,
  );

  const enqueueVaultWrite = (
    capturedScope: string | undefined,
    storageKey: string,
    json: string,
    coalesceMs?: number,
  ) => {
    if (!capturedScope || activeScopeRef.current !== capturedScope) return;
    failedDraftWrites.current.delete(storageKey);
    void inkDraftVault.write(storageKey, json, {
      ...(coalesceMs !== undefined ? { coalesceMs } : {}),
      onSuccess: () => {
        if (activeScopeRef.current === capturedScope && failedDraftWrites.current.size === 0) {
          setDraftReceipt('saved');
        }
      },
      onFailure: () => {
        if (activeScopeRef.current !== capturedScope) return;
        failedDraftWrites.current.set(storageKey, json);
        setDraftReceipt('write_error');
      },
    });
  };

  const retryLocalDraftWrites = () => {
    void flushFailedWritesToVault(failedDraftWrites.current, setDraftReceipt);
  };
  const storeDraft = (
    kind: 'scalar' | 'ink',
    key: string,
    val: string | KernelInkDoc | ArtifactRef,
    coalesceMs?: number,
  ) => {
    const scope = activeScopeRef.current;
    if (!scope) return;
    enqueueVaultWrite(scope, draftStorageKey(scope, kind, key), JSON.stringify(val), coalesceMs);
  };
  const persistDirtyInkSet = () => {
    const scope = activeScopeRef.current;
    if (!scope) return;
    enqueueVaultWrite(scope, dirtyInkStorageKey(scope), JSON.stringify([...dirtyInkKeysRef.current]));
  };
  const markInkDirty = (key: string) => {
    if (dirtyInkKeysRef.current.has(key)) return;
    dirtyInkKeysRef.current.add(key);
    setDirtyInkKeys(new Set(dirtyInkKeysRef.current));
    persistDirtyInkSet();
  };
  const clearNodeDirtyInk = (nodeId: NodeId) => {
    const prefix = `${nodeId}:`;
    let changed = false;
    for (const k of [...dirtyInkKeysRef.current]) {
      if (k.startsWith(prefix)) {
        dirtyInkKeysRef.current.delete(k);
        changed = true;
      }
    }
    if (!changed) return;
    setDirtyInkKeys(new Set(dirtyInkKeysRef.current));
    persistDirtyInkSet();
  };

  const cloudSlot = (nodeId: NodeId, slot: SpecNodeSlot, kind: 'scalar' | 'ink'): AnswerDraftSlot | undefined => {
    const scope = activeScopeRef.current;
    if (!scope || p.readOnly) return undefined;
    const item = slot.itemRef ? p.publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
    const hasPriorDelivery = (p.view?.nodes?.[nodeId]?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
    const deps: CloudSlotFactoryDeps = {
      localScope: scope, nodeId, slot, canSave: canNodeSaveCloudDraft(p.view, nodeId),
      hasPriorDelivery, item, latestScalarDraftsRef, latestInkDraftsRef, latestFrozenInkRef,
      setScalarDrafts, setInkDrafts, setFrozenInk, storeDraft, markInkDirty,
    };
    return kind === 'scalar' ? createScalarCloudSlot(deps, `${nodeId}:${slot.slotId}`) : createInkCloudSlot(deps, `${nodeId}:${slot.slotId}`);
  };

  const draftReady = draftReceipt !== 'loading' && draftReceipt !== 'read_error';
  useEffect(() => {
    if (!p.view || !draftReady || p.readOnly || !p.localScope) return;
    const scopeToken = `${p.localScope}:${p.runId}:${draftReadAttempt}`;
    if (batchRegisteredScopeRef.current !== scopeToken) {
      batchRegisteredScopeRef.current = scopeToken;
      batchRegisteredNodesRef.current.clear();
      const deliveredScalars = extractScalarDraftsFromView(p.view);
      for (const node of p.spec.nodes) {
        if (nodeHasHydratedLocalDraft(node, deliveredScalars, latestScalarDraftsRef.current, latestInkDraftsRef.current, latestFrozenInkRef.current)) {
          batchRegisteredNodesRef.current.add(node.nodeId);
          if (node.nodeId !== p.activeNodeId) {
            registerNodeCloudSlots(node.nodeId, p.spec.nodes, cloudDrafts, cloudSlot, true);
          }
        }
      }
    } else {
      for (const registeredNodeId of batchRegisteredNodesRef.current) {
        if (registeredNodeId !== p.activeNodeId) {
          registerNodeCloudSlots(registeredNodeId, p.spec.nodes, cloudDrafts, cloudSlot, false);
        }
      }
    }
    if (!p.activeNodeId) return;
    if (previousCloudNode.current && previousCloudNode.current !== p.activeNodeId) {
      inkDraftVault.flushSyncOnTeardown('ownclass:formal-answer:v1:');
      void cloudDrafts.flush(previousCloudNode.current);
    }
    previousCloudNode.current = p.activeNodeId;
    batchRegisteredNodesRef.current.add(p.activeNodeId);
    registerNodeCloudSlots(p.activeNodeId, p.spec.nodes, cloudDrafts, cloudSlot, true);
  }, [p.activeNodeId, p.client, draftReady, draftReadAttempt, p.localScope, p.publicItems, p.readOnly, p.runId, p.spec.nodes, p.view]);

  const prepareForPwaUpdate = async () => {
    if (p.readOnly) return;
    const scope = activeScopeRef.current;
    if (!scope || draftReceipt === 'loading' || draftReceipt === 'read_error') {
      throw new Error('本机草稿尚未就绪，请保持页面打开并重试更新');
    }
    await inkDraftVault.drainVaultWrites();
    for (const [key, val] of editedScalars.current) {
      const storageKey = draftStorageKey(scope, 'scalar', key);
      if (!inkDraftVault.hasSync(storageKey)) failedDraftWrites.current.set(storageKey, JSON.stringify(val));
    }
    for (const [key, doc] of editedInks.current) {
      const storageKey = draftStorageKey(scope, 'ink', key);
      if (!inkDraftVault.hasSync(storageKey)) failedDraftWrites.current.set(storageKey, JSON.stringify(doc));
    }
    for (const [nodeId, journal] of [...frozenInMemory.current.entries()]) {
      await persistSubmissionJournal(draftStorageKey(scope, 'submission', nodeId), journal);
      frozenInMemory.current.delete(nodeId);
    }
    if (failedDraftWrites.current.size > 0) {
      await flushFailedWritesToVault(failedDraftWrites.current, setDraftReceipt);
    }
    if (failedDraftWrites.current.size > 0 || frozenInMemory.current.size > 0) {
      throw new Error('作答或手写草稿本机保存未完成，请保持页面打开并重试');
    }
    const sync = await cloudDrafts.flush();
    if (sync.conflicted) throw new Error('作答草稿存在版本冲突，请先选择保留版本再更新');
  };

  return {
    scalarDrafts, setScalarDrafts, inkDrafts, frozenInk,
    latestScalarDraftsRef, latestInkDraftsRef, latestFrozenInkRef,
    dirtyInkKeys, dirtyInkKeysRef, clearNodeDirtyInk, draftReceipt,
    retryDraftRead: () => setDraftReadAttempt((a) => a + 1), retryLocalDraftWrites, failedDraftWrites, frozenInMemory,
    drainVaultWrites: () => inkDraftVault.drainVaultWrites(),
    cloudDrafts, prepareForPwaUpdate,
    changeInkDraft: (key, doc) => {
      const curInk = latestInkDraftsRef.current[key] ?? inkDrafts[key];
      const curFrozen = latestFrozenInkRef.current[key] ?? frozenInk[key];
      if (shouldSkipInkUpdate(curInk, curFrozen, doc)) return;
      editedInks.current.set(key, doc);
      markInkDirty(key);
      if (curFrozen) {
        latestFrozenInkRef.current = { ...latestFrozenInkRef.current, [key]: undefined };
      }
      latestInkDraftsRef.current = { ...latestInkDraftsRef.current, [key]: doc };
      setFrozenInk((cur) => (cur[key] ? { ...cur, [key]: undefined } : cur));
      setInkDrafts((prev) => ({ ...prev, [key]: doc }));
      storeDraft('ink', key, doc);
      const found = findSpecSlotByDraftKey(p.spec.nodes, key);
      const slotEntry = found ? cloudSlot(found.nodeId, found.slot, 'ink') : undefined;
      if (slotEntry) cloudDrafts.queue(slotEntry, encodeKernelInkDraftString(doc) || null);
    },
    changeScalarDraft: (nodeId, slot, val) => {
      const key = `${nodeId}:${slot.slotId}`;
      editedScalars.current.set(key, val);
      latestScalarDraftsRef.current = { ...latestScalarDraftsRef.current, [key]: val };
      setScalarDrafts((prev) => ({ ...prev, [key]: val }));
      storeDraft('scalar', key, val, SCALAR_DRAFT_VAULT_COALESCE_MS);
      const slotEntry = cloudSlot(nodeId, slot, 'scalar');
      if (slotEntry) cloudDrafts.queue(slotEntry, val);
    },
  };
}
