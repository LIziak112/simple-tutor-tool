import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultSpecCompiler } from '../../packages/kernel-core/dist/spec-compiler.js';

export async function runArtifactDriverTck(driver, sampleInput) {
  assert.ok(driver.driverId && driver.version, 'ArtifactDriver must declare driverId & version');
  const refRes = await driver.freezeAndVerify(sampleInput);
  assert.equal(refRes.ok, true, 'freezeAndVerify must succeed on valid input');
  assert.match(refRes.value.contentHash, /^[a-z0-9]+:[a-z0-9-]+:[a-f0-9]+$/, 'contentHash must be VersionedDigest');
  const ren = await driver.renderReadOnly(refRes.value);
  assert.equal(ren.ok, true);
  assert.equal(ren.value.generatedFromRevision, refRes.value.revision);
}

export async function runEvaluatorDriverTck(driver, sampleJob) {
  assert.ok(driver.driverId && driver.version && driver.producesLane, 'EvaluatorDriver must declare id/version/lane');
  const res = await driver.evaluate(sampleJob);
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.value));
  for (const d of res.value) {
    assert.ok(typeof d.unitId === 'string' && d.unitId.length > 0);
    assert.ok(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable'].includes(d.outcome));
  }
}

test('V2-D TCK: multi-version `${id}@${version}` plugin & driver coexistence', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const plugins = new Map([
    ['lab-plugin@1.0.0', { pluginId: 'lab-plugin', version: '1.0.0', validateParams: () => ({ ok: true, value: undefined }) }],
    ['lab-plugin@2.0.0', { pluginId: 'lab-plugin', version: '2.0.0', validateParams: () => ({ ok: true, value: undefined }) }],
  ]);
  const baseSpec = (ver) => ({
    schemaVersion: 1,
    namespaceId: 'default',
    specId: `spec-tck-${ver}`,
    version: '1.0.0',
    ephemeral: false,
    nodes: [{ nodeId: 'n1', materialRefs: [], slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj-1'] }], submissionMode: 'atomic_all_slots', dependsOn: [], completionRole: 'required' }],
    defaultPolicies: {
      retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
      reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
      feedback: { mode: 'progressive', onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] }, onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] }, allowPerNodeBreakdown: true },
      rollup: { lanePrecedence: ['auto'], objectiveLanes: ['auto'], excludeSelfAuthoredFromObjective: true, fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'first_attempt', summaryBasis: 'objective_only' },
      timing: { mode: 'none' },
      customPlugin: { pluginId: 'lab-plugin', version: ver },
    },
    lockedPolicyKeys: [],
    maxDisclosableAssetKeys: [],
  });
  const deps = { items: new Map(), artifactDrivers: new Map(), evaluatorDrivers: new Map(), policyPlugins: plugins };
  const r1 = compiler.compileAndValidate(baseSpec('1.0.0'), deps);
  const r2 = compiler.compileAndValidate(baseSpec('2.0.0'), deps);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.value.resolvedDriverVersions['plugin:lab-plugin'], '1.0.0');
  assert.equal(r2.value.resolvedDriverVersions['plugin:lab-plugin'], '2.0.0');
});
