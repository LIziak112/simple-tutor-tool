/** Local draft persistence, submission journal Zod schemas, and cloud-draft bridge. */
import {
  KERNEL_ID_PATTERN, type ArtifactRef, type AttemptId, type DeliveryId,
  type NodeId, type OperationId, type ProjectedView, type RunId, type SlotId,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { kernelInkDocSchema, parseFrozenKernelInkDraft, parseKernelInkDraftString } from '@tutor/contract';
import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { encodeKernelInkDraftString, type KernelInkDoc } from './KernelInkPad.js';
import { extractScalarDraftsFromView, unwrapLegacyAnswerValue } from './kernel-attempt-formatters.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import { type AnswerDraftSlot, useAnswerDrafts } from './use-answer-drafts.js';

export type DraftReceiptState = 'loading' | 'ready' | 'saved' | 'read_error' | 'write_error';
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

export function draftStorageKey(scope: string, kind: 'scalar' | 'ink' | 'submission', key: string): string {
  return `ownclass:formal-answer:v1:${JSON.stringify([scope, kind, key])}`;
}
export function dirtyInkStorageKey(scope: string): string {
  return `ownclass:formal-answer:v1:${JSON.stringify([scope, 'dirty_ink'])}`;
}
export function readLocalDraft<T>(key: string, schema: z.ZodType<T>): T | undefined {
  const raw = window.localStorage.getItem(key);
  return raw === null ? undefined : schema.parse(JSON.parse(raw));
}
export function persistSubmissionJournal(journalKey: string, record: SubmissionJournal): void {
  try { window.localStorage.setItem(journalKey, JSON.stringify(record)); }
  catch { throw new Error('提交记录未能存到本机，请重试。'); }
}
export function clearSubmissionJournal(journalKey: string, submittedOperationId: OperationId): void {
  if (readLocalDraft(journalKey, submissionJournal)?.operationId === submittedOperationId) window.localStorage.removeItem(journalKey);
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
  readonly setScalarDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  readonly setInkDrafts: React.Dispatch<React.SetStateAction<Record<string, KernelInkDoc>>>;
  readonly setFrozenInk: React.Dispatch<React.SetStateAction<Record<string, ArtifactRef | undefined>>>;
  readonly storeDraft: (kind: 'scalar' | 'ink', key: string, value: string | KernelInkDoc | ArtifactRef) => void;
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
      const overwritingLocalConflict = deps.hasPriorDelivery && window.localStorage.getItem(storageKey) !== null;
      const frozen = parseFrozenKernelInkDraft(value);
      const ref = frozen ? formalInkRef.parse(frozen) : undefined;
      deps.setFrozenInk((current) => ({ ...current, [key]: ref }));
      const doc = parseKernelInkDraftString(value) ?? { engine: 'ink-kit', logicalWidth: 1000, strokes: [] };
      deps.setInkDrafts((current) => ({ ...current, [key]: doc }));
      deps.storeDraft('ink', key, ref ?? doc);
      if (overwritingLocalConflict) deps.markInkDirty(key);
    },
  };
}

function flushFailedWritesToStorage(failedWrites: Map<string, string>, setDraftReceipt: (s: DraftReceiptState) => void): void {
  try {
    for (const [key, json] of failedWrites) { window.localStorage.setItem(key, json); failedWrites.delete(key); }
    setDraftReceipt('saved');
  } catch { setDraftReceipt('write_error'); }
}

function useBeforeUnloadDraftGuard(failedDraftWrites: MutableRefObject<Map<string, string>>, frozenInMemory: MutableRefObject<Map<NodeId, FrozenSubmissionJournal>>): void {
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (failedDraftWrites.current.size === 0 && frozenInMemory.current.size === 0) return;
      event.preventDefault(); event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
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
  readonly dirtyInkKeys: ReadonlySet<string>; readonly dirtyInkKeysRef: MutableRefObject<Set<string>>;
  readonly clearNodeDirtyInk: (nodeId: NodeId) => void;
  readonly draftReceipt: DraftReceiptState; readonly retryDraftRead: () => void; readonly retryLocalDraftWrites: () => void;
  readonly failedDraftWrites: MutableRefObject<Map<string, string>>; readonly frozenInMemory: MutableRefObject<Map<NodeId, FrozenSubmissionJournal>>;
  readonly cloudDrafts: ReturnType<typeof useAnswerDrafts>;
  readonly prepareForPwaUpdate: () => Promise<void>;
  readonly changeInkDraft: (key: string, doc: KernelInkDoc) => void; readonly changeScalarDraft: (nodeId: NodeId, slot: SpecNodeSlot, value: string) => void;
}

function useLocalDraftHydrationEffect(
  p: UseKernelDraftJournalParams,
  draftReadAttempt: number,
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
    try {
      const { scalars, inks, frozen, dirtyInks } = readAllStoredNodeDrafts(p.localScope, p.spec.nodes);
      setScalarDrafts((prev) => ({ ...prev, ...scalars }));
      setInkDrafts(inks);
      setFrozenInk(frozen);
      dirtyInkKeysRef.current = new Set(dirtyInks);
      setDirtyInkKeys(new Set(dirtyInks));
      setDraftReceipt(Object.keys(scalars).length || Object.keys(inks).length || Object.keys(frozen).length ? 'saved' : 'ready');
    } catch { setDraftReceipt('read_error'); }
  }, [dirtyInkKeysRef, draftReadAttempt, p.localScope, p.readOnly, p.spec.nodes, setDirtyInkKeys, setDraftReceipt, setFrozenInk, setInkDrafts, setScalarDrafts]);
}

export function useKernelDraftJournal(p: UseKernelDraftJournalParams): KernelDraftJournalController {
  const [scalarDrafts, setScalarDrafts] = useState<Record<string, string>>(() => (p.initialView?.runId === p.runId ? extractScalarDraftsFromView(p.initialView) : {}));
  const [inkDrafts, setInkDrafts] = useState<Record<string, KernelInkDoc>>({});
  const [frozenInk, setFrozenInk] = useState<Record<string, ArtifactRef | undefined>>({});
  const [dirtyInkKeys, setDirtyInkKeys] = useState<ReadonlySet<string>>(() => new Set());
  const dirtyInkKeysRef = useRef<Set<string>>(new Set());
  const [draftReceipt, setDraftReceipt] = useState<DraftReceiptState>('loading');
  const [draftReadAttempt, setDraftReadAttempt] = useState(0);
  const failedDraftWrites = useRef(new Map<string, string>());
  const frozenInMemory = useRef(new Map<NodeId, FrozenSubmissionJournal>());
  const editedScalars = useRef(new Map<string, string>());
  const editedInks = useRef(new Map<string, KernelInkDoc>());
  const cloudDrafts = useAnswerDrafts(p.client, p.runId);
  const previousCloudNode = useRef<NodeId>(undefined);
  const batchRegisteredScopeRef = useRef<string>('');
  const batchRegisteredNodesRef = useRef<Set<NodeId>>(new Set());

  useBeforeUnloadDraftGuard(failedDraftWrites, frozenInMemory);
  useLocalDraftHydrationEffect(p, draftReadAttempt, setScalarDrafts, setInkDrafts, setFrozenInk, dirtyInkKeysRef, setDirtyInkKeys, setDraftReceipt);

  const retryLocalDraftWrites = () => flushFailedWritesToStorage(failedDraftWrites.current, setDraftReceipt);
  const storeDraft = (kind: 'scalar' | 'ink', key: string, val: string | KernelInkDoc | ArtifactRef) => {
    if (!p.localScope) return;
    failedDraftWrites.current.set(draftStorageKey(p.localScope, kind, key), JSON.stringify(val));
    retryLocalDraftWrites();
  };
  const persistDirtyInkSet = () => {
    if (!p.localScope) return;
    failedDraftWrites.current.set(dirtyInkStorageKey(p.localScope), JSON.stringify([...dirtyInkKeysRef.current]));
    retryLocalDraftWrites();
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
    if (!p.localScope || p.readOnly) return undefined;
    const item = slot.itemRef ? p.publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
    const hasPriorDelivery = (p.view?.nodes?.[nodeId]?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
    const deps: CloudSlotFactoryDeps = {
      localScope: p.localScope, nodeId, slot, canSave: canNodeSaveCloudDraft(p.view, nodeId),
      hasPriorDelivery, item, setScalarDrafts, setInkDrafts, setFrozenInk, storeDraft, markInkDirty,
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
        if (nodeHasHydratedLocalDraft(node, deliveredScalars, scalarDrafts, inkDrafts, frozenInk)) {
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
    if (previousCloudNode.current && previousCloudNode.current !== p.activeNodeId) void cloudDrafts.flush(previousCloudNode.current);
    previousCloudNode.current = p.activeNodeId;
    batchRegisteredNodesRef.current.add(p.activeNodeId);
    registerNodeCloudSlots(p.activeNodeId, p.spec.nodes, cloudDrafts, cloudSlot, true);
  }, [p.activeNodeId, p.client, draftReady, draftReadAttempt, p.localScope, p.publicItems, p.readOnly, p.runId, p.spec.nodes, p.view]);

  const prepareForPwaUpdate = async () => {
    if (p.readOnly) return;
    if (!p.localScope || draftReceipt === 'loading' || draftReceipt === 'read_error') {
      throw new Error('本机草稿尚未就绪，请保持页面打开并重试更新');
    }
    for (const [key, val] of editedScalars.current) {
      const storageKey = draftStorageKey(p.localScope, 'scalar', key);
      if (window.localStorage.getItem(storageKey) === null) failedDraftWrites.current.set(storageKey, JSON.stringify(val));
    }
    for (const [key, doc] of editedInks.current) {
      const storageKey = draftStorageKey(p.localScope, 'ink', key);
      if (window.localStorage.getItem(storageKey) === null) failedDraftWrites.current.set(storageKey, JSON.stringify(doc));
    }
    for (const [nodeId, journal] of frozenInMemory.current) {
      persistSubmissionJournal(draftStorageKey(p.localScope, 'submission', nodeId), journal);
      frozenInMemory.current.delete(nodeId);
    }
    if (failedDraftWrites.current.size > 0) retryLocalDraftWrites();
    if (failedDraftWrites.current.size > 0 || frozenInMemory.current.size > 0) {
      throw new Error('作答或手写草稿本机保存未完成，请保持页面打开并重试');
    }
    const sync = await cloudDrafts.flush();
    if (sync.conflicted) throw new Error('作答草稿存在版本冲突，请先选择保留版本再更新');
  };

  return {
    scalarDrafts, setScalarDrafts, inkDrafts, frozenInk, dirtyInkKeys, dirtyInkKeysRef, clearNodeDirtyInk, draftReceipt,
    retryDraftRead: () => setDraftReadAttempt((a) => a + 1), retryLocalDraftWrites, failedDraftWrites, frozenInMemory, cloudDrafts,
    prepareForPwaUpdate,
    changeInkDraft: (key, doc) => {
      if (shouldSkipInkUpdate(inkDrafts[key], frozenInk[key], doc)) return;
      editedInks.current.set(key, doc);
      markInkDirty(key);
      setFrozenInk((cur) => (cur[key] ? { ...cur, [key]: undefined } : cur));
      setInkDrafts((prev) => ({ ...prev, [key]: doc })); storeDraft('ink', key, doc);
      const found = findSpecSlotByDraftKey(p.spec.nodes, key);
      const slotEntry = found ? cloudSlot(found.nodeId, found.slot, 'ink') : undefined;
      if (slotEntry) cloudDrafts.queue(slotEntry, encodeKernelInkDraftString(doc) || null);
    },
    changeScalarDraft: (nodeId, slot, val) => {
      const key = `${nodeId}:${slot.slotId}`;
      editedScalars.current.set(key, val);
      setScalarDrafts((prev) => ({ ...prev, [key]: val }));
      storeDraft('scalar', key, val);
      const slotEntry = cloudSlot(nodeId, slot, 'scalar');
      if (slotEntry) cloudDrafts.queue(slotEntry, val);
    },
  };
}
