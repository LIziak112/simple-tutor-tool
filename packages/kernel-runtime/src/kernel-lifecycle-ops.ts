/**
 * Layer 1 V2-A Lifecycle, Deterministic Command Fact Builder, Deadline Scanner,
 * Two-Stage Erasure, Settlement & Cohort Stats Collaborator
 *
 * Pure deterministic domain-neutral operations over `KernelStateTables` (zero bare clock or random).
 */
import type {
  ActorContext,
  ActorOpaqueId,
  AttemptId,
  CohortId,
  DefaultRollupPolicy,
  DefaultTransitionPolicy,
  DeliveryId,
  DirectDeliveryPayload,
  Fact,
  FactId,
  KernelCommand,
  NamespaceId,
  NodeId,
  ObservationFact,
  OperationId,
  PrincipalId,
  Result,
  RunId,
  SlotDeliveryEntry,
  SpecId,
  VerdictFact,
  VerdictOutcome,
  VerdictTarget,
} from '@learning-kernel/core';
import { computeJcsDigest, mergePolicyBundle } from '@learning-kernel/core';
import {
  type KernelStateTables,
  kernelErr,
  kernelOk,
  verdictTargetKey,
} from './kernel-state-tables.js';

export function executeCommandWriteTxOp(params: {
  readonly tables: KernelStateTables;
  readonly transitionPolicy: DefaultTransitionPolicy;
  readonly nowIso: string;
  readonly actor: ActorContext;
  readonly command: KernelCommand;
  readonly payloadHash: Fact['payloadHash'];
  readonly resolvedRevokedFact?: VerdictFact;
}): Result<Fact> {
  const { tables, transitionPolicy, nowIso: now, actor, command, payloadHash, resolvedRevokedFact } = params;
  const runRec = tables.runs.get(command.runId)!;
  const { spec, snapshot, publicItems } = tables.hydrateSnapshot(command.runId, now);
  const transition = transitionPolicy.evaluate({ spec, publicItems, snapshot, actor });
  const actorOpaqueId = tables.getOrCreateOpaqueId(runRec.anchor.namespaceId, actor.principalId);

  let newFact: Fact;

  if (command.kind === 'submit_delivery') {
    const nodeState = transition.nodes[command.nodeId];
    if (!nodeState || !nodeState.unlocked) {
      return kernelErr('STATE_NOT_ALLOWED', `Node "${command.nodeId}" is not unlocked.`);
    }
    const neededCmd = command.entries.some((e) => e.amendsDeliveryId !== undefined) ? 'amend_delivery' : 'submit_delivery';
    if (!nodeState.allowedCommands.includes(neededCmd)) {
      return kernelErr('STATE_NOT_ALLOWED', `Command "${neededCmd}" not allowed on node "${command.nodeId}".`);
    }

    const attempts = tables.attemptsByRun.get(command.runId)!;
    const nodeAttempts = attempts.filter((a) => a.nodeId === command.nodeId);
    let attemptId: AttemptId;

    if (command.attemptIntent.mode === 'start_new') {
      if (nodeAttempts.length !== command.attemptIntent.expectedAttemptCount) {
        return kernelErr(
          'CONCURRENCY_CONFLICT',
          `expectedAttemptCount=${command.attemptIntent.expectedAttemptCount} stale; current=${nodeAttempts.length}`,
          true,
        );
      }
      attemptId = tables.nextId('att') as AttemptId;
      attempts.push({ attemptId, runId: command.runId, nodeId: command.nodeId, sequence: nodeAttempts.length + 1, createdAt: now });
    } else {
      const targetAttemptId = command.attemptIntent.attemptId;
      const found = nodeAttempts.find((a) => a.attemptId === targetAttemptId);
      if (!found) return kernelErr('CONCURRENCY_CONFLICT', 'Target attemptId does not exist.');
      attemptId = found.attemptId;
    }

    const frozenEntries: SlotDeliveryEntry[] = [];
    for (const entry of command.entries) {
      if (entry.payload.kind === 'reuse_delivery') {
        const reusePayload = entry.payload;
        const srcFact = tables.factById.get(reusePayload.sourceDeliveryId);
        if (!srcFact || srcFact.kind !== 'delivery') {
          return kernelErr('VALIDATION_FAILED', 'reuse_delivery sourceDeliveryId not found.');
        }
        const srcRun = tables.runs.get(srcFact.runId);
        if (!srcRun || srcRun.anchor.learnerId !== runRec.anchor.learnerId) {
          return kernelErr('UNAUTHORIZED', 'reuse_delivery cannot cross learners.');
        }
        const srcSlot = srcFact.entries.find((e) => e.slotId === reusePayload.sourceSlotId);
        if (!srcSlot) return kernelErr('VALIDATION_FAILED', 'reuse_delivery sourceSlotId not found.');
        const resolvedDirect: DirectDeliveryPayload =
          srcSlot.payload.kind === 'reuse_delivery' ? srcSlot.payload.frozenPayload! : srcSlot.payload;
        frozenEntries.push({ ...entry, payload: { ...entry.payload, frozenPayload: resolvedDirect } });
      } else {
        frozenEntries.push(entry);
      }
    }

    newFact = {
      envelopeVersion: 1, payloadVersion: 1, factId: tables.nextId('del') as DeliveryId, runSeq: runRec.nextRunSeq++,
      runId: command.runId, operationId: command.operationId, payloadHash,
      actorOpaqueId, actorKind: actor.principalKind, recordedAt: now,
      kind: 'delivery',
      nodeId: command.nodeId,
      attemptId,
      entries: frozenEntries,
      ...(command.clientElapsedMs !== undefined ? { clientElapsedMs: command.clientElapsedMs } : {}),
      isPostReveal: nodeState.revealed,
    };
  } else if (command.kind === 'record_observation') {
    const obsType = command.observationType;
    if (obsType === 'reveal' || obsType === 'hint' || obsType === 'scaffold_used') {
      if (!command.nodeId) {
        return kernelErr('STATE_NOT_ALLOWED', `Observation "${obsType}" requires an active target node.`);
      }
      const nodeState = transition.nodes[command.nodeId];
      const nodeSpec = spec.nodes.find((n) => n.nodeId === command.nodeId);
      if (!nodeState || !nodeSpec || !nodeState.active || !nodeState.unlocked) {
        return kernelErr('STATE_NOT_ALLOWED', `Node "${command.nodeId}" is not active and unlocked.`);
      }
      const neededCmd =
        obsType === 'reveal'
          ? 'request_reveal'
          : obsType === 'hint'
            ? 'request_hint'
            : 'activate_scaffold';
      if (!nodeState.allowedCommands.includes(neededCmd)) {
        return kernelErr('STATE_NOT_ALLOWED', `Command "${neededCmd}" not allowed on node "${command.nodeId}".`);
      }
      if (obsType === 'scaffold_used') {
        const nodePolicy = mergePolicyBundle(runRec.anchor.frozenPolicies, nodeSpec.policyOverrides);
        const scaffoldId = typeof command.meta?.['scaffoldId'] === 'string' ? command.meta['scaffoldId'] : undefined;
        const allowedScaffolds = nodePolicy.reveal.allowedScaffolds;
        if (
          allowedScaffolds.length === 0 ||
          (scaffoldId !== undefined && !allowedScaffolds.includes(scaffoldId))
        ) {
          return kernelErr('STATE_NOT_ALLOWED', `Scaffold observation not permitted on node "${command.nodeId}".`);
        }
      }
    } else if (command.nodeId !== undefined) {
      const nodeState = transition.nodes[command.nodeId];
      if (!nodeState || !nodeState.active || !nodeState.unlocked) {
        return kernelErr('STATE_NOT_ALLOWED', `Node "${command.nodeId}" is not active and unlocked.`);
      }
    }
    newFact = {
      envelopeVersion: 1, payloadVersion: 1, factId: tables.nextId('obs') as FactId, runSeq: runRec.nextRunSeq++,
      runId: command.runId, operationId: command.operationId, payloadHash,
      actorOpaqueId, actorKind: actor.principalKind, recordedAt: now,
      kind: 'observation',
      ...(command.nodeId ? { nodeId: command.nodeId } : {}),
      ...(command.attemptId ? { attemptId: command.attemptId } : {}),
      observationType: command.observationType,
      meta: command.meta,
    };
  } else if (command.kind === 'record_verdict') {
    const target = command.action === 'revoke' ? resolvedRevokedFact!.target : command.target;
    const lane = command.action === 'revoke' ? resolvedRevokedFact!.lane : command.lane;
    const tKey = verdictTargetKey(target);
    const existingFacts = (tables.factsByRun.get(command.runId) ?? []).filter(
      (f): f is VerdictFact => f.kind === 'verdict' && verdictTargetKey(f.target) === tKey,
    );
    const latestCas = existingFacts.reduce((m, f) => Math.max(m, f.casRevision), 0);

    if (command.expectedRevision !== 'append_only' && command.expectedRevision !== latestCas) {
      return kernelErr('CONCURRENCY_CONFLICT', `CAS mismatch: expected=${command.expectedRevision}, actual=${latestCas}`, true);
    }

    newFact = {
      envelopeVersion: 1, payloadVersion: 1, factId: tables.nextId('vrd') as FactId, runSeq: runRec.nextRunSeq++,
      runId: command.runId, operationId: command.operationId, payloadHash,
      actorOpaqueId, actorKind: actor.principalKind, recordedAt: now,
      kind: 'verdict',
      target,
      lane,
      isSelfAuthored: actorOpaqueId === runRec.anchor.learnerOpaqueId,
      action: command.action,
      casRevision: latestCas + 1,
      expectedRevision: command.expectedRevision,
      ...(command.action === 'assert'
        ? {
            outcome: command.outcome,
            ...(command.score !== undefined ? { score: command.score } : {}),
            ...(command.grade !== undefined ? { grade: command.grade } : {}),
            ...(command.diagnosticTags !== undefined ? { diagnosticTags: command.diagnosticTags } : {}),
            ...(command.rationale !== undefined ? { rationale: command.rationale } : {}),
          }
        : {
            revokedFactId: command.revokedFactId,
            ...(command.rationale !== undefined ? { rationale: command.rationale } : {}),
          }),
    };
  } else {
    if (command.expectedPolicyRevision !== runRec.anchor.policyRevision) {
      return kernelErr('CONCURRENCY_CONFLICT', 'Stale expectedPolicyRevision.', true);
    }
    const changingDeadline = command.patch.deadlineExtendedTo !== undefined;
    if (
      changingDeadline &&
      (command.expectedDeadlineRevision === undefined || command.expectedDeadlineRevision !== runRec.anchor.deadlineRevision)
    ) {
      return kernelErr('CONCURRENCY_CONFLICT', 'Stale or missing expectedDeadlineRevision.', true);
    }
    runRec.anchor = {
      ...runRec.anchor,
      policyRevision: runRec.anchor.policyRevision + 1,
      deadlineRevision: changingDeadline ? runRec.anchor.deadlineRevision + 1 : runRec.anchor.deadlineRevision,
      runtimeOverrides: {
        reviewReleased: command.patch.reviewReleased ?? runRec.anchor.runtimeOverrides.reviewReleased,
        ...(command.patch.deadlineExtendedTo !== undefined
          ? { deadlineExtendedTo: command.patch.deadlineExtendedTo }
          : runRec.anchor.runtimeOverrides.deadlineExtendedTo !== undefined
            ? { deadlineExtendedTo: runRec.anchor.runtimeOverrides.deadlineExtendedTo }
            : {}),
      },
    };
    newFact = {
      envelopeVersion: 1, payloadVersion: 1, factId: tables.nextId('obs') as FactId, runSeq: runRec.nextRunSeq++,
      runId: command.runId, operationId: command.operationId, payloadHash,
      actorOpaqueId, actorKind: actor.principalKind, recordedAt: now,
      kind: 'observation',
      observationType: changingDeadline ? 'deadline_extended' : 'review_toggle',
      meta: { ...command.patch },
    };
  }

  tables.factsByRun.get(command.runId)!.push(newFact);
  tables.factById.set(newFact.factId, newFact);
  tables.cmdIdem.set(`${command.runId}|${command.operationId}`, { payloadHash, factId: newFact.factId });
  tables.appendOutboxFact(runRec.anchor.namespaceId, newFact);
  return kernelOk(newFact);
}

export interface SystemVerdictInput {
  readonly runId: RunId;
  readonly operationId: OperationId;
  readonly target: VerdictTarget;
  readonly lane: string;
  readonly outcome: VerdictFact['outcome'];
  readonly score?: number;
  readonly grade?: string;
  readonly diagnosticTags?: readonly string[];
  readonly rationale?: string;
  readonly executionId: string;
  readonly producer: { readonly driverId: string; readonly driverVersion: string };
}

export function appendSystemVerdictOp(
  tables: KernelStateTables,
  nowIso: string,
  input: SystemVerdictInput,
): VerdictFact {
  const runRec = tables.runs.get(input.runId)!;
  const tKey = verdictTargetKey(input.target);
  const existingFacts = (tables.factsByRun.get(input.runId) ?? []).filter(
    (f): f is VerdictFact => f.kind === 'verdict' && verdictTargetKey(f.target) === tKey,
  );
  const latestCas = existingFacts.reduce((m, f) => Math.max(m, f.casRevision), 0);
  const sysOpaque = tables.getOrCreateOpaqueId(runRec.anchor.namespaceId, 'system_worker' as PrincipalId);
  const fact: VerdictFact = {
    envelopeVersion: 1, payloadVersion: 1, factId: tables.nextId('vrd') as FactId, runSeq: runRec.nextRunSeq++,
    runId: input.runId, operationId: input.operationId, payloadHash: computeJcsDigest(input),
    actorOpaqueId: sysOpaque, actorKind: 'system', recordedAt: nowIso,
    kind: 'verdict',
    target: input.target,
    lane: input.lane,
    isSelfAuthored: false,
    action: 'assert',
    casRevision: latestCas + 1,
    expectedRevision: latestCas === 0 ? 'append_only' : latestCas,
    executionId: input.executionId,
    producer: input.producer,
    ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
    ...(input.score !== undefined ? { score: input.score } : {}),
    ...(input.grade !== undefined ? { grade: input.grade } : {}),
    ...(input.diagnosticTags ? { diagnosticTags: input.diagnosticTags } : {}),
    ...(input.rationale ? { rationale: input.rationale } : {}),
  };
  tables.factsByRun.get(input.runId)!.push(fact);
  tables.factById.set(fact.factId, fact);
  tables.appendOutboxFact(runRec.anchor.namespaceId, fact);
  return fact;
}

export function scanAndRecordExpiredDeadlinesOp(
  tables: KernelStateTables,
  nowIso: string,
): readonly { readonly runId: RunId; readonly deadlineRevision: number }[] {
  const fired: { runId: RunId; deadlineRevision: number }[] = [];
  const nowMs = Date.parse(nowIso);
  for (const [runId, rec] of tables.runs.entries()) {
    if (rec.status !== 'active' || rec.anchor.frozenPolicies.timing.mode !== 'hard_deadline') continue;
    const effIso =
      rec.anchor.runtimeOverrides.deadlineExtendedTo ??
      rec.anchor.frozenPolicies.timing.fixedDeadlineAt ??
      (rec.anchor.frozenPolicies.timing.limitSeconds
        ? new Date(Date.parse(rec.anchor.createdAt) + rec.anchor.frozenPolicies.timing.limitSeconds * 1000).toISOString()
        : undefined);
    if (!effIso) continue;
    const graceMs = (rec.anchor.frozenPolicies.timing.gracePeriodSeconds ?? 0) * 1000;
    if (nowMs < Date.parse(effIso) + graceMs) continue;

    const opId = `sys:deadline_expired:${runId}:${rec.anchor.deadlineRevision}` as OperationId;
    const idemKey = `${runId}|${opId}`;
    if (tables.cmdIdem.has(idemKey)) continue;

    const sysOpaque = tables.getOrCreateOpaqueId(rec.anchor.namespaceId, 'system_scanner' as PrincipalId);
    const obs: ObservationFact = {
      envelopeVersion: 1, payloadVersion: 1, factId: tables.nextId('obs') as FactId, runSeq: rec.nextRunSeq++,
      runId, operationId: opId, payloadHash: computeJcsDigest({ runId, deadlineRevision: rec.anchor.deadlineRevision }),
      actorOpaqueId: sysOpaque, actorKind: 'system', recordedAt: nowIso,
      kind: 'observation',
      observationType: 'deadline_expired',
      meta: { deadlineRevision: rec.anchor.deadlineRevision, effectiveDeadline: effIso },
    };
    tables.factsByRun.get(runId)!.push(obs);
    tables.factById.set(obs.factId, obs);
    tables.cmdIdem.set(idemKey, { payloadHash: obs.payloadHash, factId: obs.factId });
    tables.appendOutboxFact(rec.anchor.namespaceId, obs);
    fired.push({ runId, deadlineRevision: rec.anchor.deadlineRevision });
  }
  return fired;
}

export function markRunErasingStage1Op(
  tables: KernelStateTables,
  namespaceId: NamespaceId,
  runId: RunId,
): { readonly learnerId: PrincipalId; readonly cohortId?: CohortId } | undefined {
  const rec = tables.runs.get(runId);
  if (!rec || rec.anchor.namespaceId !== namespaceId) return undefined;
  rec.status = 'erasing';
  return { learnerId: rec.anchor.learnerId, ...(rec.anchor.cohortId ? { cohortId: rec.anchor.cohortId } : {}) };
}

export function eraseLearnerStage1Op(
  tables: KernelStateTables,
  namespaceId: NamespaceId,
  learnerId: PrincipalId,
): {
  readonly erasedRunIds: readonly RunId[];
  readonly affectedCohortIds: readonly CohortId[];
  readonly actorOpaqueId?: ActorOpaqueId;
} {
  const erasedRunIds: RunId[] = [];
  const cohorts = new Set<CohortId>();
  for (const [rid, rec] of tables.runs.entries()) {
    if (rec.anchor.namespaceId === namespaceId && rec.anchor.learnerId === learnerId) {
      rec.status = 'erasing';
      erasedRunIds.push(rid);
      if (rec.anchor.cohortId) cohorts.add(rec.anchor.cohortId);
    }
  }
  const key = `${namespaceId}|${learnerId}`;
  const actorOpaqueId = tables.principalBindings.get(key);
  tables.principalBindings.delete(key);
  return { erasedRunIds, affectedCohortIds: [...cohorts], ...(actorOpaqueId ? { actorOpaqueId } : {}) };
}

export function settleRunOp(
  tables: KernelStateTables,
  rollupPolicy: DefaultRollupPolicy,
  nowIso: string,
  namespaceId: NamespaceId,
  runId: RunId,
): Result<{ readonly settledAt: string; readonly summary: unknown }> {
  const rec = tables.runs.get(runId);
  if (!rec || rec.anchor.namespaceId !== namespaceId || rec.status !== 'active') {
    return kernelErr('STATE_NOT_ALLOWED', 'Run is not active and cannot be settled.');
  }
  const { spec, snapshot, publicItems } = tables.hydrateSnapshot(runId, nowIso);
  const sysActor: ActorContext = {
    namespaceId,
    principalId: 'system_settler' as PrincipalId,
    principalKind: 'system',
    auditPurpose: 'settleRun',
  };
  const rollup = rollupPolicy.evaluateRun({ spec, publicItems, snapshot, actor: sysActor });
  rec.anchor = { ...rec.anchor, settledAt: nowIso };
  rec.status = 'settled';
  return kernelOk({ settledAt: nowIso, summary: rollup });
}

export interface CohortStatsQuery {
  readonly namespaceId: NamespaceId;
  readonly cohortId: CohortId;
  readonly specId: SpecId;
  readonly aggregationScope: 'exact_spec_version' | 'spec_major';
  readonly specVersionOrMajor: string;
  readonly maxDeadlineHoldbackHours?: number;
}

export function collectCohortStatsOp(
  tables: KernelStateTables,
  rollupPolicy: DefaultRollupPolicy,
  nowIso: string,
  query: CohortStatsQuery,
): {
  readonly resolvedLearners: number;
  readonly effectiveReleaseAt?: string;
  readonly latestCursor: string;
  readonly nodes: Record<NodeId, { readonly outcomeCounts: Record<VerdictOutcome, number>; readonly tagCounts: Record<string, number> }>;
} {
  const resolvedLearnersSet = new Set<PrincipalId>();
  const nodes: Record<NodeId, { readonly outcomeCounts: Record<VerdictOutcome, number>; readonly tagCounts: Record<string, number> }> =
    {} as Record<NodeId, { readonly outcomeCounts: Record<VerdictOutcome, number>; readonly tagCounts: Record<string, number> }>;
  let baseFixedDeadlineMs: number | undefined;
  let maxExtendedDeadlineMs: number | undefined;

  for (const [runId, rec] of tables.runs.entries()) {
    if (rec.status === 'erasing') continue;
    const a = rec.anchor;
    if (a.namespaceId !== query.namespaceId || a.cohortId !== query.cohortId || a.specId !== query.specId) continue;
    if (query.aggregationScope === 'exact_spec_version' ? a.specVersion !== query.specVersionOrMajor : a.specVersion.split('.')[0] !== query.specVersionOrMajor) {
      continue;
    }
    if (a.frozenPolicies.timing.fixedDeadlineAt) {
      const ms = Date.parse(a.frozenPolicies.timing.fixedDeadlineAt);
      baseFixedDeadlineMs = baseFixedDeadlineMs === undefined ? ms : Math.max(baseFixedDeadlineMs, ms);
    }
    if (a.runtimeOverrides.deadlineExtendedTo) {
      const ms = Date.parse(a.runtimeOverrides.deadlineExtendedTo);
      maxExtendedDeadlineMs = maxExtendedDeadlineMs === undefined ? ms : Math.max(maxExtendedDeadlineMs, ms);
    }

    const { spec, snapshot, publicItems } = tables.hydrateSnapshot(runId, nowIso);
    const sysActor: ActorContext = { namespaceId: query.namespaceId, principalId: 'system_cohort' as PrincipalId, principalKind: 'system', auditPurpose: 'cohort' };
    const rollup = rollupPolicy.evaluateRun({ spec, publicItems, snapshot, actor: sysActor });
    if (!Object.values(rollup.nodes).some((nr) => nr.effective.status === 'resolved')) continue;
    resolvedLearnersSet.add(a.learnerId);

    for (const [nid, nr] of Object.entries(rollup.nodes) as [NodeId, typeof rollup.nodes[NodeId]][]) {
      if (nr.effective.status !== 'resolved' || !nr.effective.outcome) continue;
      const bucket = (nodes[nid] ??= {
        outcomeCounts: { correct: 0, incorrect: 0, partial: 0, incomplete: 0, uncertain: 0, unscorable: 0 },
        tagCounts: {},
      });
      bucket.outcomeCounts[nr.effective.outcome] = (bucket.outcomeCounts[nr.effective.outcome] ?? 0) + 1;
      for (const t of nr.effective.diagnosticTags) bucket.tagCounts[t] = (bucket.tagCounts[t] ?? 0) + 1;
    }
  }

  let effectiveReleaseMs = baseFixedDeadlineMs;
  if (maxExtendedDeadlineMs !== undefined) {
    const capMs =
      baseFixedDeadlineMs !== undefined && query.maxDeadlineHoldbackHours !== undefined
        ? baseFixedDeadlineMs + query.maxDeadlineHoldbackHours * 3600 * 1000
        : maxExtendedDeadlineMs;
    const boundedExt = Math.min(maxExtendedDeadlineMs, capMs);
    effectiveReleaseMs = effectiveReleaseMs === undefined ? boundedExt : Math.max(effectiveReleaseMs, boundedExt);
  }

  return {
    resolvedLearners: resolvedLearnersSet.size,
    ...(effectiveReleaseMs !== undefined ? { effectiveReleaseAt: new Date(effectiveReleaseMs).toISOString() } : {}),
    latestCursor: `seq:${tables.outboxSeqCounter}`,
    nodes,
  };
}

export interface ForceEraseAuthorityInput {
  readonly namespaceId: NamespaceId;
  readonly scope:
    | { readonly scope: 'run'; readonly runId: RunId }
    | { readonly scope: 'subject'; readonly learnerOpaqueId: ActorOpaqueId; readonly erasedThroughSeq: number };
  readonly runOriginErasureSeq?: (runId: RunId) => number | undefined;
  readonly knownSubjectRunIds?: readonly RunId[];
}

export function forceEraseForAuthorityOp(tables: KernelStateTables, input: ForceEraseAuthorityInput): readonly RunId[] {
  const targetRunIds = new Set<RunId>();
  if (input.scope.scope === 'run') {
    const rec = tables.runs.get(input.scope.runId);
    if (!rec || rec.anchor.namespaceId === input.namespaceId) targetRunIds.add(input.scope.runId);
  } else {
    for (const runId of input.knownSubjectRunIds ?? []) {
      if (!tables.runs.has(runId)) targetRunIds.add(runId);
    }
    let retainedRun = false;
    for (const [rid, rec] of tables.runs.entries()) {
      if (rec.anchor.namespaceId === input.namespaceId && rec.anchor.learnerOpaqueId === input.scope.learnerOpaqueId) {
        if ((input.runOriginErasureSeq?.(rid) ?? 0) <= input.scope.erasedThroughSeq) targetRunIds.add(rid);
        else retainedRun = true;
      }
    }
    if (!retainedRun) {
      for (const [key, opaqueId] of tables.principalBindings) {
        if (key.startsWith(`${input.namespaceId}|`) && opaqueId === input.scope.learnerOpaqueId) tables.principalBindings.delete(key);
      }
    }
  }
  tables.purgeRunRows(targetRunIds, input.namespaceId);
  for (let i = tables.outbox.length - 1; i >= 0; i--) {
    const entry = tables.outbox[i]?.entry;
    if (entry?.kind !== 'lifecycle' || entry.namespaceId !== input.namespaceId) continue;
    if ('runId' in entry.event && targetRunIds.has(entry.event.runId)) tables.outbox.splice(i, 1);
    else if ('erasedRunIds' in entry.event && entry.event.erasedRunIds.some((rid) => targetRunIds.has(rid))) tables.outbox.splice(i, 1);
  }
  return Array.from(targetRunIds);
}
