/**
 * Layer 0 SpecCompiler Implementation (v2.7 Phase 2)
 *
 * Enforces:
 * - ID charset validation (^[a-zA-Z0-9._:-]+$)
 * - DAG acyclicity & deterministic topological sort (dependsOn + activationCondition.nodeId + referenceSlot)
 * - Blind-grading policy mutual-exclusion matrix
 * - Policy consistency, disclosure upper bound (incl. progressiveHintAssetKeys), objective integrity
 * - Monotonic parentSpec lockedPolicyKeys inheritance & asset bound narrowing
 * - startRunOverridableKeys whitelist validation
 * - Driver & CustomPolicyPlugin compile-time validateBinding / validateParams
 * - RFC 8785 (JCS) sha256:jcs-v1: integrityDigest (excluding compiledAt; ephemeral also excludes specId/version)
 */
import type {
  ArtifactDriver,
  CompiledSpec,
  ContentItem,
  CustomPolicyPlugin,
  EvaluatorDriver,
  NodeId,
  NodeSpec,
  PolicyBundle,
  Result,
  SlotId,
  SpecCompiler,
  SpecDocument,
} from './contracts.js';
import { KERNEL_ID_PATTERN } from './contracts.js';
import { canonicalizeJcs, computeJcsDigest } from './jcs.js';

function fail<T>(message: string, targetPath?: string, details?: Readonly<Record<string, unknown>>): Result<T> {
  return {
    ok: false,
    error: {
      code: 'VALIDATION_FAILED',
      message,
      ...(targetPath !== undefined ? { targetPath } : {}),
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function validateId(value: string, targetPath: string): Result<void> {
  if (typeof value !== 'string' || value.length === 0 || !KERNEL_ID_PATTERN.test(value)) {
    return fail(`Invalid identifier "${String(value)}"; must match ${KERNEL_ID_PATTERN.source}`, targetPath);
  }
  return ok(undefined);
}

export function isBlindFeedbackPolicy(bundle: PolicyBundle): boolean {
  return (
    !bundle.feedback.allowPerNodeBreakdown ||
    bundle.feedback.mode === 'run_summary_only' ||
    bundle.feedback.mode === 'manual_release'
  );
}

export function mergePolicyBundle(base: PolicyBundle, overrides?: Partial<PolicyBundle>): PolicyBundle {
  if (!overrides) return base;
  return {
    ...(overrides.presetId !== undefined ? { presetId: overrides.presetId } : base.presetId !== undefined ? { presetId: base.presetId } : {}),
    retry: overrides.retry ? { ...base.retry, ...overrides.retry } : base.retry,
    reveal: overrides.reveal ? { ...base.reveal, ...overrides.reveal } : base.reveal,
    feedback: overrides.feedback ? { ...base.feedback, ...overrides.feedback } : base.feedback,
    rollup: overrides.rollup ? { ...base.rollup, ...overrides.rollup } : base.rollup,
    timing: overrides.timing ? { ...base.timing, ...overrides.timing } : base.timing,
    ...(overrides.customPlugin !== undefined
      ? { customPlugin: overrides.customPlugin }
      : base.customPlugin !== undefined
        ? { customPlugin: base.customPlugin }
        : {}),
  };
}

function findDriverById<T extends { readonly driverId: string; readonly version: string }>(
  registry: ReadonlyMap<string, T>,
  driverId: string
): T | undefined {
  // Exact key match or `${driverId}@...` lookup (deterministic highest version if multiple)
  const direct = registry.get(driverId);
  if (direct) return direct;
  const matches: T[] = [];
  for (const entry of registry.values()) {
    if (entry.driverId === driverId) matches.push(entry);
  }
  if (matches.length === 0) return undefined;
  matches.sort((a, b) => (a.version < b.version ? 1 : a.version > b.version ? -1 : 0));
  return matches[0];
}

export class DefaultSpecCompiler implements SpecCompiler {
  private readonly compiledAt: string;

  constructor(compiledAt: string) {
    this.compiledAt = compiledAt;
  }

  validatePolicyConsistency(
    bundle: PolicyBundle,
    maxDisclosableAssetKeys: readonly string[]
  ): Result<void> {
    const allowedAssets = new Set(maxDisclosableAssetKeys);

    // 1. Retry bounds
    if (bundle.retry.maxAttempts !== 'unlimited') {
      if (!Number.isInteger(bundle.retry.maxAttempts) || bundle.retry.maxAttempts < 1) {
        return fail('retry.maxAttempts must be an integer >= 1 or "unlimited"', 'policies.retry.maxAttempts');
      }
    }
    if (!Number.isInteger(bundle.retry.maxAmendmentsPerAttempt) || bundle.retry.maxAmendmentsPerAttempt < 0) {
      return fail('retry.maxAmendmentsPerAttempt must be an integer >= 0', 'policies.retry.maxAmendmentsPerAttempt');
    }

    // 2. Objective scoring integrity (cannot weaken excludeSelfAuthoredFromObjective when objectiveLanes exist)
    if (bundle.rollup.objectiveLanes.length > 0 && !bundle.rollup.excludeSelfAuthoredFromObjective) {
      return fail(
        'rollup.excludeSelfAuthoredFromObjective cannot be disabled when objectiveLanes are configured',
        'policies.rollup.excludeSelfAuthoredFromObjective'
      );
    }

    // 3. Timing sanity
    if (bundle.timing.mode === 'hard_deadline') {
      const hasLimit = typeof bundle.timing.limitSeconds === 'number' && bundle.timing.limitSeconds > 0;
      const hasFixed = typeof bundle.timing.fixedDeadlineAt === 'string' && bundle.timing.fixedDeadlineAt.length > 0;
      if (!hasLimit && !hasFixed) {
        return fail('hard_deadline requires limitSeconds > 0 or fixedDeadlineAt', 'policies.timing');
      }
    }
    if (bundle.timing.gracePeriodSeconds !== undefined) {
      if (!Number.isInteger(bundle.timing.gracePeriodSeconds) || bundle.timing.gracePeriodSeconds < 0) {
        return fail('timing.gracePeriodSeconds must be an integer >= 0', 'policies.timing.gracePeriodSeconds');
      }
    }

    // 4. Asset disclosure upper bound check (including progressiveHintAssetKeys)
    const checkKeys = (keys: readonly string[] | undefined, path: string): Result<void> => {
      if (!keys) return ok(undefined);
      for (const k of keys) {
        if (!allowedAssets.has(k)) {
          return fail(`Asset key "${k}" exceeds resolved maxDisclosableAssetKeys`, path, { key: k });
        }
      }
      return ok(undefined);
    };

    const rWrong = checkKeys(bundle.feedback.onWrongOrIncomplete.assetKeys, 'policies.feedback.onWrongOrIncomplete.assetKeys');
    if (!rWrong.ok) return rWrong;
    const rCorrect = checkKeys(bundle.feedback.onCorrectOrRevealed.assetKeys, 'policies.feedback.onCorrectOrRevealed.assetKeys');
    if (!rCorrect.ok) return rCorrect;
    const rHints = checkKeys(bundle.feedback.progressiveHintAssetKeys, 'policies.feedback.progressiveHintAssetKeys');
    if (!rHints.ok) return rHints;

    // 5. Blind-grading mutual-exclusion matrix (v2.7 A6 & 3.2)
    if (isBlindFeedbackPolicy(bundle)) {
      if (bundle.retry.lockOn.includes('correct')) {
        return fail('Blind feedback mode forbids retry.lockOn containing "correct"', 'policies.retry.lockOn');
      }
      if (bundle.reveal.allowWhen === 'after_wrong') {
        return fail('Blind feedback mode forbids reveal.allowWhen="after_wrong"', 'policies.reveal.allowWhen');
      }
      if (bundle.retry.allowAmendOnIncomplete) {
        return fail('Blind feedback mode forbids retry.allowAmendOnIncomplete=true', 'policies.retry.allowAmendOnIncomplete');
      }
    }

    return ok(undefined);
  }

  validateStartRunOverrides(
    compiled: CompiledSpec,
    policyOverrides?: Partial<PolicyBundle>
  ): Result<PolicyBundle> {
    if (!policyOverrides) return ok(compiled.defaultPolicies);
    const overridable = new Set(compiled.startRunOverridableKeys ?? []);
    const locked = new Set(compiled.lockedPolicyKeys);

    for (const key of Object.keys(policyOverrides) as (keyof PolicyBundle)[]) {
      if (policyOverrides[key] === undefined) continue;
      if (locked.has(key)) {
        return fail(`Policy key "${key}" is locked and cannot be overridden at startRun`, `policyOverrides.${key}`);
      }
      if (!overridable.has(key)) {
        return fail(`Policy key "${key}" is not in startRunOverridableKeys whitelist`, `policyOverrides.${key}`);
      }
    }

    const merged = mergePolicyBundle(compiled.defaultPolicies, policyOverrides);
    const check = this.validatePolicyConsistency(merged, compiled.resolvedMaxDisclosableAssetKeys);
    if (!check.ok) return check;
    return ok(merged);
  }

  compileAndValidate(
    raw: SpecDocument,
    deps: {
      readonly parentSpec?: CompiledSpec;
      readonly items: ReadonlyMap<string, ContentItem>;
      readonly artifactDrivers: ReadonlyMap<string, ArtifactDriver>;
      readonly evaluatorDrivers: ReadonlyMap<string, EvaluatorDriver>;
      readonly policyPlugins: ReadonlyMap<string, CustomPolicyPlugin>;
    }
  ): Result<CompiledSpec> {
    // 1. Top-level IDs & schemaVersion
    if (!Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
      return fail('schemaVersion must be an integer >= 1', 'schemaVersion');
    }
    for (const [val, path] of [
      [raw.namespaceId, 'namespaceId'],
      [raw.specId, 'specId'],
      [raw.version, 'version'],
    ] as const) {
      const idRes = validateId(val, path);
      if (!idRes.ok) return idRes;
    }

    if (raw.nodes.length === 0) {
      return fail('SpecDocument must declare at least one node', 'nodes');
    }

    // 2. lockedPolicyKeys vs startRunOverridableKeys conflict
    const lockedSet = new Set(raw.lockedPolicyKeys);
    for (const key of raw.startRunOverridableKeys ?? []) {
      if (lockedSet.has(key)) {
        return fail(
          `Policy key "${key}" cannot be both locked and startRunOverridable`,
          'startRunOverridableKeys'
        );
      }
    }

    // 3. Resolve & validate parentSpec inheritance
    let resolvedMaxAssets: readonly string[] = [...(raw.maxDisclosableAssetKeys ?? [])].sort();
    if (raw.parentSpecRef) {
      const p = deps.parentSpec;
      if (!p || p.specId !== raw.parentSpecRef.specId || p.version !== raw.parentSpecRef.version) {
        return fail('Matching parentSpec must be supplied when parentSpecRef is set', 'parentSpecRef');
      }
      // Monotonic lockedPolicyKeys & value equality
      for (const lKey of p.lockedPolicyKeys) {
        if (!lockedSet.has(lKey)) {
          return fail(`Child spec must preserve parentSpec.lockedPolicyKeys entry "${lKey}"`, 'lockedPolicyKeys');
        }
        if (canonicalizeJcs(raw.defaultPolicies[lKey]) !== canonicalizeJcs(p.defaultPolicies[lKey])) {
          return fail(`Child spec modified parentSpec-locked policy "${lKey}"`, `defaultPolicies.${lKey}`);
        }
      }
      // Monotonic narrowing of maxDisclosableAssetKeys
      const parentAllowed = new Set(p.resolvedMaxDisclosableAssetKeys);
      if (raw.maxDisclosableAssetKeys === undefined) {
        resolvedMaxAssets = [...p.resolvedMaxDisclosableAssetKeys];
      } else {
        for (const k of raw.maxDisclosableAssetKeys) {
          if (!parentAllowed.has(k)) {
            return fail(`Child spec widened maxDisclosableAssetKeys with "${k}"`, 'maxDisclosableAssetKeys');
          }
        }
      }
    }

    // 4. Validate defaultPolicies consistency
    const defCheck = this.validatePolicyConsistency(raw.defaultPolicies, resolvedMaxAssets);
    if (!defCheck.ok) return defCheck;

    // 5. Validate nodes, slots, items, drivers, plugins, and collect DAG edges
    const nodeMap = new Map<NodeId, NodeSpec>();
    const slotMapByNode = new Map<NodeId, Set<SlotId>>();

    for (let i = 0; i < raw.nodes.length; i++) {
      const node = raw.nodes[i]!;
      const nPath = `nodes[${i}]`;
      const nidRes = validateId(node.nodeId, `${nPath}.nodeId`);
      if (!nidRes.ok) return nidRes;
      if (nodeMap.has(node.nodeId)) {
        return fail(`Duplicate nodeId "${node.nodeId}"`, `${nPath}.nodeId`);
      }
      if (node.slots.length === 0) {
        return fail(`Node "${node.nodeId}" must declare at least one slot`, `${nPath}.slots`);
      }
      nodeMap.set(node.nodeId, node);

      const slotSet = new Set<SlotId>();
      for (let j = 0; j < node.slots.length; j++) {
        const slot = node.slots[j]!;
        const sPath = `${nPath}.slots[${j}]`;
        const sidRes = validateId(slot.slotId, `${sPath}.slotId`);
        if (!sidRes.ok) return sidRes;
        if (slotSet.has(slot.slotId)) {
          return fail(`Duplicate slotId "${slot.slotId}" in node "${node.nodeId}"`, `${sPath}.slotId`);
        }
        slotSet.add(slot.slotId);
        for (let k = 0; k < slot.objectiveIds.length; k++) {
          const oidRes = validateId(slot.objectiveIds[k]!, `${sPath}.objectiveIds[${k}]`);
          if (!oidRes.ok) return oidRes;
        }
        if (slot.weight !== undefined && !(slot.weight > 0)) {
          return fail('slot.weight must be > 0', `${sPath}.weight`);
        }
      }
      slotMapByNode.set(node.nodeId, slotSet);
    }

    // Build DAG edges (dependsOn + activationCondition.nodeId + referenceSlot.fromNodeId)
    const adj = new Map<NodeId, Set<NodeId>>();
    const inDegree = new Map<NodeId, number>();
    for (const node of raw.nodes) {
      adj.set(node.nodeId, new Set());
      inDegree.set(node.nodeId, 0);
    }

    const addEdge = (from: NodeId, to: NodeId, path: string): Result<void> => {
      if (!nodeMap.has(from)) {
        return fail(`Referenced upstream node "${from}" does not exist`, path);
      }
      if (from === to) {
        return fail(`Self-loop detected on node "${to}"`, path);
      }
      const targets = adj.get(from)!;
      if (!targets.has(to)) {
        targets.add(to);
        inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
      }
      return ok(undefined);
    };

    const resolvedDriverVersions: Record<string, string> = {};

    for (let i = 0; i < raw.nodes.length; i++) {
      const node = raw.nodes[i]!;
      const nPath = `nodes[${i}]`;

      // Validate effective node policy + blind activationCondition mutex
      const effectivePolicy = mergePolicyBundle(raw.defaultPolicies, node.policyOverrides);
      const nodePolCheck = this.validatePolicyConsistency(effectivePolicy, resolvedMaxAssets);
      if (!nodePolCheck.ok) return nodePolCheck;

      if (
        isBlindFeedbackPolicy(effectivePolicy) &&
        node.activationCondition &&
        (node.activationCondition.kind === 'on_upstream_outcome' ||
          node.activationCondition.kind === 'on_diagnostic_tag')
      ) {
        return fail(
          `Blind feedback mode forbids result-driven activationCondition "${node.activationCondition.kind}"`,
          `${nPath}.activationCondition`
        );
      }

      if (node.slotAggregation === 'pass_threshold') {
        if (
          typeof node.slotPassThreshold !== 'number' ||
          node.slotPassThreshold <= 0 ||
          node.slotPassThreshold > 1
        ) {
          return fail('slotPassThreshold must be in (0, 1]', `${nPath}.slotPassThreshold`);
        }
      }

      // Edges from dependsOn
      for (let d = 0; d < node.dependsOn.length; d++) {
        const eRes = addEdge(node.dependsOn[d]!, node.nodeId, `${nPath}.dependsOn[${d}]`);
        if (!eRes.ok) return eRes;
      }

      // Edge from activationCondition.nodeId (SPI-4)
      if (node.activationCondition && node.activationCondition.kind !== 'always') {
        const eRes = addEdge(node.activationCondition.nodeId, node.nodeId, `${nPath}.activationCondition.nodeId`);
        if (!eRes.ok) return eRes;
      }

      // Resolve materialRefs
      const materialItems: ContentItem[] = [];
      for (let m = 0; m < node.materialRefs.length; m++) {
        const ref = node.materialRefs[m]!;
        const key = `${ref.itemId}@${ref.version}`;
        const item = deps.items.get(key);
        if (!item) {
          return fail(`Missing material ContentItem "${key}"`, `${nPath}.materialRefs[${m}]`);
        }
        materialItems.push(item);
      }

      // Resolve slot items, referenceSlot edges, and slot drivers
      const itemsBySlot: Record<SlotId, ContentItem> = {} as Record<SlotId, ContentItem>;
      for (let j = 0; j < node.slots.length; j++) {
        const slot = node.slots[j]!;
        const sPath = `${nPath}.slots[${j}]`;

        if (slot.referenceSlot) {
          const refSlotSet = slotMapByNode.get(slot.referenceSlot.fromNodeId);
          if (!refSlotSet || !refSlotSet.has(slot.referenceSlot.fromSlotId)) {
            return fail(
              `referenceSlot (${slot.referenceSlot.fromNodeId}.${slot.referenceSlot.fromSlotId}) does not exist`,
              `${sPath}.referenceSlot`
            );
          }
          const eRes = addEdge(slot.referenceSlot.fromNodeId, node.nodeId, `${sPath}.referenceSlot`);
          if (!eRes.ok) return eRes;
        }

        let slotItem: ContentItem | undefined;
        if (slot.itemRef) {
          const key = `${slot.itemRef.itemId}@${slot.itemRef.version}`;
          slotItem = deps.items.get(key);
          if (!slotItem) {
            return fail(`Missing slot ContentItem "${key}"`, `${sPath}.itemRef`);
          }
          itemsBySlot[slot.slotId] = slotItem;
        }

        if (slot.artifactDriverId) {
          const driver = findDriverById(deps.artifactDrivers, slot.artifactDriverId);
          if (!driver) {
            return fail(`ArtifactDriver "${slot.artifactDriverId}" not registered`, `${sPath}.artifactDriverId`);
          }
          resolvedDriverVersions[`artifact:${driver.driverId}`] = driver.version;
          if (driver.validateBinding) {
            const bRes = driver.validateBinding(slot, slotItem);
            if (!bRes.ok) return bRes;
          }
        }

        if (slot.evaluatorDriverId) {
          const driver = findDriverById(deps.evaluatorDrivers, slot.evaluatorDriverId);
          if (!driver) {
            return fail(`EvaluatorDriver "${slot.evaluatorDriverId}" not registered`, `${sPath}.evaluatorDriverId`);
          }
          resolvedDriverVersions[`evaluator:${driver.driverId}`] = driver.version;
          if (driver.validateBinding) {
            const bRes = driver.validateBinding(slot, itemsBySlot);
            if (!bRes.ok) return bRes;
          }
        }
      }

      if (node.nodeEvaluatorDriverId) {
        const driver = findDriverById(deps.evaluatorDrivers, node.nodeEvaluatorDriverId);
        if (!driver) {
          return fail(`Node EvaluatorDriver "${node.nodeEvaluatorDriverId}" not registered`, `${nPath}.nodeEvaluatorDriverId`);
        }
        resolvedDriverVersions[`evaluator:${driver.driverId}`] = driver.version;
        if (driver.validateBinding) {
          const bRes = driver.validateBinding(node, itemsBySlot, materialItems);
          if (!bRes.ok) return bRes;
        }
      }
    }

    // 6. Validate CustomPolicyPlugin binding if declared
    if (raw.defaultPolicies.customPlugin) {
      const { pluginId, version, params } = raw.defaultPolicies.customPlugin;
      const plugin = deps.policyPlugins.get(`${pluginId}@${version}`);
      if (!plugin) {
        return fail(`CustomPolicyPlugin "${pluginId}@${version}" not registered`, 'defaultPolicies.customPlugin');
      }
      resolvedDriverVersions[`plugin:${pluginId}`] = version;
      if (plugin.validateParams) {
        const pRes = plugin.validateParams(params, raw);
        if (!pRes.ok) return pRes;
      }
    }

    // 7. Kahn's topological sort with deterministic lexicographic queue
    const ready: NodeId[] = [];
    for (const [nid, deg] of inDegree.entries()) {
      if (deg === 0) ready.push(nid);
    }
    ready.sort();

    const topologicalOrder: NodeId[] = [];
    while (ready.length > 0) {
      const curr = ready.shift()!;
      topologicalOrder.push(curr);
      for (const next of adj.get(curr)!) {
        const nextDeg = inDegree.get(next)! - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) {
          ready.push(next);
          ready.sort();
        }
      }
    }

    if (topologicalOrder.length !== raw.nodes.length) {
      const cycleNodes = [...inDegree.entries()].filter(([, d]) => d > 0).map(([id]) => id);
      return fail('Cycle detected in SpecDocument DAG', 'nodes', { cycleNodes });
    }

    // 8. Compute RFC 8785 sha256:jcs-v1: integrityDigest
    // Excludes compiledAt; ephemeral specs also exclude specId and version for content-addressed dedup
    const digestDoc = raw.ephemeral
      ? { ...raw, specId: undefined, version: undefined }
      : raw;
    const integrityDigest = computeJcsDigest({
      doc: digestDoc,
      resolvedDriverVersions,
      resolvedMaxDisclosableAssetKeys: resolvedMaxAssets,
    });

    return ok({
      ...raw,
      compiledAt: this.compiledAt,
      integrityDigest,
      resolvedMaxDisclosableAssetKeys: resolvedMaxAssets,
      resolvedDriverVersions,
      topologicalOrder,
    });
  }
}
