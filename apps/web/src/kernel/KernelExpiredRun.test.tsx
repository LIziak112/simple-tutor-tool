// @vitest-environment jsdom
import type { ProjectedView } from '@learning-kernel/core';
import {
  NamespaceIdSchema, NodeIdSchema, OperationIdSchema, PrincipalIdSchema, RunIdSchema, SlotIdSchema,
} from '@ownclass/workspace-shell/core';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { inkDraftVault, resetInkDraftVaultForTest } from './ink-vault/ink-draft-vault.js';
import { storedInkSchema } from './kernel-annotation-model.js';
import { draftStorageKey, persistSubmissionJournal, readLocalDraft } from './kernel-draft-journal.js';
import { pruneSettledRunVaultEntries, questionAnnotationDraftKey } from './kernel-evidence-sync-ledger.js';
import { resolveValidatedLocalScope } from './use-attempt-draft-flush-bridge.js';

const runId = RunIdSchema.parse('run_clock');
const other = RunIdSchema.parse('run_other');
const nodeId = NodeIdSchema.parse('q_1');
const slotId = SlotIdSchema.parse('response');
const namespaceId = NamespaceIdSchema.parse('class_1');
const principalId = PrincipalIdSchema.parse('student_1');
const localScope = resolveValidatedLocalScope({ namespaceId, principalId, runId })!;
const scalar = draftStorageKey(localScope, 'scalar', 'q_1:response');
const ink = questionAnnotationDraftKey(localScope, runId, nodeId);
const answer = '延期后继续写这一步';
const confirmed = {
  kind: 'native', anchor: nodeId, revision: 2,
  strokes: [{
    strokeId: 'stroke_1', tool: 'pen', color: '#1d4ed8', width: 4,
    points: [{ x: 5, y: 2, pressure: 0.5, timestampMs: 1 }, { x: 8, y: 3, pressure: 0.6, timestampMs: 2 }],
  }],
};
const annotation = storedInkSchema.parse({ confirmed, syncStatus: 'synced' });
const settled: ProjectedView = {
  runId, runCompleted: true, deadlinePassed: true, policyRevision: 1, deadlineRevision: 1,
  nodes: { [nodeId]: {
    nodeId, active: true, unlocked: false, completed: false, hasPendingEval: false, attemptCount: 0,
    canStartNewAttempt: false, allowedCommands: [], attempts: [],
  } },
};
const expired = { ...settled, runCompleted: false };
const extended = { ...expired, deadlinePassed: false, deadlineRevision: 2 };
const input = { runId, localScope, readOnly: true, hasActiveConflict: false };

afterEach(() => {
  resetInkDraftVaultForTest();
  localStorage.clear();
});

async function saveDrafts() {
  await inkDraftVault.ensureHydrated();
  await inkDraftVault.writeStrict(scalar, JSON.stringify(answer));
  await inkDraftVault.writeStrict(ink, JSON.stringify(annotation));
  expect(readLocalDraft(scalar, z.string())).toBe(answer);
  expect(readLocalDraft(ink, storedInkSchema)).toEqual(annotation);
}

it.each([
  ['同卷截止但未封卷', expired],
  ['同卷仍可继续', extended],
  ['他卷已封卷', { ...settled, runId: other }],
  ['尚无服务端视图', null],
  ['未提供视图', undefined],
] as const)('K07 %s，保留未交文字及圈画供本人延期后恢复', async (_, view) => {
  await saveDrafts();
  const onPruned = vi.fn();
  const count = await pruneSettledRunVaultEntries({ ...input, view }, onPruned);
  const afterExtension = await pruneSettledRunVaultEntries({ ...input, view: extended, readOnly: false }, onPruned);
  expect({
    count, afterExtension, callbacks: onPruned.mock.calls.length,
    scalar: readLocalDraft(scalar, z.string()), ink: readLocalDraft(ink, storedInkSchema),
  }).toEqual({ count: 0, afterExtension: 0, callbacks: 0, scalar: answer, ink: annotation });
});

it('K07 确认本人同卷封卷后只清理该卷已同步项，重复清理无副作用', async () => {
  await saveDrafts();
  const otherScope = resolveValidatedLocalScope({ namespaceId, principalId, runId: other })!;
  const another = draftStorageKey(otherScope, 'scalar', 'q_1:response');
  await inkDraftVault.writeStrict(another, JSON.stringify('另一张卷'));
  const onPruned = vi.fn();
  const prune = () => pruneSettledRunVaultEntries({ ...input, view: settled }, onPruned);
  expect(await prune()).toBe(2);
  expect(inkDraftVault.readSync(scalar)).toBeUndefined();
  expect(inkDraftVault.readSync(ink)).toBeUndefined();
  expect(readLocalDraft(another, z.string())).toBe('另一张卷');
  expect(await prune()).toBe(0);
  expect(onPruned).toHaveBeenCalledTimes(1);
});

it('K07 封卷后有活动冲突时保留文字与圈画', async () => {
  await saveDrafts();
  expect(await pruneSettledRunVaultEntries({ ...input, view: settled, hasActiveConflict: true })).toBe(0);
  expect(readLocalDraft(scalar, z.string())).toBe(answer);
  expect(readLocalDraft(ink, storedInkSchema)).toEqual(annotation);
});

it('K07 封卷后未送达的作答与待同步圈画仍能读取', async () => {
  await saveDrafts();
  const journal = draftStorageKey(localScope, 'submission', nodeId);
  await persistSubmissionJournal(journal, {
    state: 'prepared', operationId: OperationIdSchema.parse('send_1'),
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ kind: 'scalar', slotId, value: answer }],
  });
  const pending = storedInkSchema.parse({
    confirmed, syncStatus: 'pending',
    pending: { mutationId: '11111111-1111-4111-8111-111111111111', draft: { ...confirmed, strokes: [] } },
  });
  await inkDraftVault.writeStrict(ink, JSON.stringify(pending));
  const original = inkDraftVault.readSync(journal);
  expect(original).toBeDefined();
  expect(await pruneSettledRunVaultEntries({ ...input, view: settled })).toBe(0);
  expect(inkDraftVault.readSync(journal)).toEqual(original);
  expect(readLocalDraft(scalar, z.string())).toBe(answer);
  expect(readLocalDraft(ink, storedInkSchema)).toEqual(pending);
});
