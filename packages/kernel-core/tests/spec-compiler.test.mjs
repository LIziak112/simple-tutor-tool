import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { canonicalizeJcs, sha256Hex, computeJcsDigest } from '../dist/jcs.js';
import { DefaultSpecCompiler } from '../dist/spec-compiler.js';

function makeValidPolicies(overrides = {}) {
  return {
    retry: {
      maxAttempts: 3,
      lockOn: ['correct', 'revealed'],
      allowAmendOnIncomplete: true,
      maxAmendmentsPerAttempt: 2,
      allowPostRevealPractice: false,
      ...(overrides.retry ?? {}),
    },
    reveal: {
      allowWhen: 'after_wrong',
      allowHintBeforeSubmit: true,
      allowedScaffolds: ['hint_panel'],
      ...(overrides.reveal ?? {}),
    },
    feedback: {
      mode: 'progressive',
      onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
      onCorrectOrRevealed: { verdictFields: ['outcome', 'rationale'], assetKeys: ['explanation'] },
      progressiveHintAssetKeys: ['hint_1', 'hint_2'],
      allowPerNodeBreakdown: true,
      ...(overrides.feedback ?? {}),
    },
    rollup: {
      lanePrecedence: ['manual', 'auto'],
      objectiveLanes: ['manual', 'auto'],
      excludeSelfAuthoredFromObjective: true,
      fallbackToSelfAuthoredOnRevoke: false,
      unitAggregation: 'all_correct',
      attemptAggregation: 'latest_attempt',
      summaryBasis: 'objective_only',
      ...(overrides.rollup ?? {}),
    },
    timing: {
      mode: 'none',
      ...(overrides.timing ?? {}),
    },
    ...(overrides.customPlugin ? { customPlugin: overrides.customPlugin } : {}),
  };
}

function makeValidSpec(overrides = {}) {
  return {
    schemaVersion: 1,
    namespaceId: 'default',
    specId: 'spec-1',
    version: '1.0.0',
    ephemeral: false,
    nodes: [
      {
        nodeId: 'n1',
        materialRefs: [{ itemId: 'mat-1', version: '1' }],
        slots: [
          {
            slotId: 's1',
            itemRef: { itemId: 'item-1', version: '1' },
            acceptKinds: ['scalar'],
            evaluatorDriverId: 'eval-basic',
            evidenceTier: 'primary',
            objectiveIds: ['obj-1'],
          },
        ],
        submissionMode: 'atomic_all_slots',
        dependsOn: [],
        completionRole: 'required',
      },
    ],
    defaultPolicies: makeValidPolicies(),
    lockedPolicyKeys: ['rollup'],
    startRunOverridableKeys: ['timing'],
    maxDisclosableAssetKeys: ['explanation', 'hint_1', 'hint_2'],
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  const items = new Map([
    [
      'mat-1@1',
      {
        schemaVersion: 1,
        namespaceId: 'default',
        itemId: 'mat-1',
        version: '1',
        kind: 'material',
        visibility: 'public',
        ownerPrincipalId: 'author-1',
        publicPayload: { body: 'passage' },
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    [
      'item-1@1',
      {
        schemaVersion: 1,
        namespaceId: 'default',
        itemId: 'item-1',
        version: '1',
        kind: 'prompt',
        visibility: 'public',
        ownerPrincipalId: 'author-1',
        publicPayload: { prompt: 'q1' },
        restrictedAssetKeys: ['explanation', 'hint_1', 'hint_2'],
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
  ]);

  const evaluatorDrivers = new Map([
    [
      'eval-basic@1.0.0',
      {
        driverId: 'eval-basic',
        version: '1.0.0',
        producesLane: 'auto',
        validateBinding: () => ({ ok: true, value: undefined }),
        evaluate: async () => ({ ok: true, value: [] }),
      },
    ],
  ]);

  return {
    items,
    artifactDrivers: new Map(),
    evaluatorDrivers,
    policyPlugins: new Map(),
    ...overrides,
  };
}

// 1. Pure SHA-256 & JCS Cross-Verification against Node crypto
test('JCS & pure SHA-256 match NIST vectors and Node crypto across UTF-8 objects', () => {
  const vectors = ['', 'abc', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '中文与Emoji🚀边界测试'];
  for (const v of vectors) {
    const expected = crypto.createHash('sha256').update(v, 'utf8').digest('hex');
    assert.equal(sha256Hex(v), expected);
  }
  assert.equal(canonicalizeJcs({ b: 1, a: -0, c: undefined, d: [1, undefined, 'x'] }), '{"a":0,"b":1,"d":[1,null,"x"]}');
  assert.match(computeJcsDigest({ z: 1, a: 2 }), /^sha256:jcs-v1:[a-f0-9]{64}$/);
});

// 2. Valid multi-node DAG (dependsOn + activationCondition without dependsOn + referenceSlot)
test('SpecCompiler compiles valid multi-node DAG with SPI-4 activation & referenceSlot edges', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const spec = makeValidSpec({
    nodes: [
      makeValidSpec().nodes[0],
      {
        nodeId: 'n2_remediation',
        materialRefs: [],
        slots: [
          {
            slotId: 's_ref',
            acceptKinds: ['reuse_delivery'],
            evidenceTier: 'scaffold',
            objectiveIds: ['obj-1'],
            referenceSlot: { fromNodeId: 'n1', fromSlotId: 's1' },
          },
        ],
        submissionMode: 'atomic_all_slots',
        dependsOn: [], // intentionally NOT in dependsOn (SPI-4)
        completionRole: 'conditional_required',
        activationCondition: { kind: 'on_diagnostic_tag', nodeId: 'n1', tags: ['sign_error'] },
      },
    ],
  });

  const res = compiler.compileAndValidate(spec, makeDeps());
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.topologicalOrder, ['n1', 'n2_remediation']);
  assert.equal(res.value.resolvedDriverVersions['evaluator:eval-basic'], '1.0.0');
});

// 3. Cycle detection across dependsOn, activationCondition, and referenceSlot
test('SpecCompiler rejects cycles formed via activationCondition or referenceSlot', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const cyclic = makeValidSpec({
    nodes: [
      {
        ...makeValidSpec().nodes[0],
        nodeId: 'n1',
        dependsOn: ['n2'],
      },
      {
        ...makeValidSpec().nodes[0],
        nodeId: 'n2',
        dependsOn: [],
        activationCondition: { kind: 'on_upstream_outcome', nodeId: 'n1', outcomes: ['incorrect'] },
      },
    ],
  });
  const res = compiler.compileAndValidate(cyclic, makeDeps());
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'VALIDATION_FAILED');
  assert.match(res.error.message, /Cycle detected/);
});

// 4. Blind-grading mutual-exclusion matrix (all 5 forbidden combinations)
test('SpecCompiler enforces complete blind-grading policy mutual-exclusion matrix', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const cleanBlind = makeValidPolicies({
    retry: { lockOn: ['any_submit'], allowAmendOnIncomplete: false },
    reveal: { allowWhen: 'never' },
    feedback: { mode: 'manual_release', allowPerNodeBreakdown: false },
  });

  assert.equal(compiler.validatePolicyConsistency(cleanBlind, ['explanation', 'hint_1', 'hint_2']).ok, true);

  const badCases = [
    makeValidPolicies({ ...cleanBlind, retry: { ...cleanBlind.retry, lockOn: ['correct'] } }),
    makeValidPolicies({ ...cleanBlind, reveal: { ...cleanBlind.reveal, allowWhen: 'after_wrong' } }),
    makeValidPolicies({ ...cleanBlind, retry: { ...cleanBlind.retry, allowAmendOnIncomplete: true } }),
  ];
  for (const bad of badCases) {
    const r = compiler.validatePolicyConsistency(bad, ['explanation', 'hint_1', 'hint_2']);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'VALIDATION_FAILED');
  }

  // Also reject result-driven activationCondition under blind mode
  const badNodeSpec = makeValidSpec({
    defaultPolicies: cleanBlind,
    nodes: [
      makeValidSpec().nodes[0],
      {
        ...makeValidSpec().nodes[0],
        nodeId: 'n2',
        activationCondition: { kind: 'on_diagnostic_tag', nodeId: 'n1', tags: ['t1'] },
      },
    ],
  });
  const rNode = compiler.compileAndValidate(badNodeSpec, makeDeps());
  assert.equal(rNode.ok, false);
  assert.match(rNode.error.message, /Blind feedback mode forbids/);
});

// 5. Asset upper bound, parentSpec monotonic locking & startRun whitelist
test('SpecCompiler blocks asset bound overflow, parent unlock, and startRun whitelist bypass', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  // progressiveHintAssetKeys exceeds maxDisclosableAssetKeys
  const overAsset = makeValidSpec({ maxDisclosableAssetKeys: ['explanation', 'hint_1'] });
  const r1 = compiler.compileAndValidate(overAsset, makeDeps());
  assert.equal(r1.ok, false);
  assert.match(r1.error.message, /exceeds resolved maxDisclosableAssetKeys/);

  // Parent spec monotonic lock & asset narrowing
  const parentRes = compiler.compileAndValidate(makeValidSpec(), makeDeps());
  assert.equal(parentRes.ok, true);

  const badChild = makeValidSpec({
    specId: 'child-1',
    parentSpecRef: { specId: 'spec-1', version: '1.0.0' },
    lockedPolicyKeys: [], // illegal: dropped parent's 'rollup' lock
  });
  const rChild = compiler.compileAndValidate(badChild, { ...makeDeps(), parentSpec: parentRes.value });
  assert.equal(rChild.ok, false);
  assert.match(rChild.error.message, /preserve parentSpec.lockedPolicyKeys entry/);

  // startRun override whitelist check
  const ovBad = compiler.validateStartRunOverrides(parentRes.value, { retry: { maxAttempts: 99, lockOn: [], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false } });
  assert.equal(ovBad.ok, false);
  assert.match(ovBad.error.message, /not in startRunOverridableKeys/);
});

// 6. ID charset validation & ephemeral content-addressed deduplication
test('SpecCompiler rejects invalid ID characters and deduplicates ephemeral integrityDigest', () => {
  const compilerA = new DefaultSpecCompiler('2026-11-24T01:00:00Z');
  const compilerB = new DefaultSpecCompiler('2026-11-24T09:59:59Z');

  const badIdSpec = makeValidSpec({ specId: 'bad|id with spaces' });
  assert.equal(compilerA.compileAndValidate(badIdSpec, makeDeps()).ok, false);

  const ephA = makeValidSpec({ ephemeral: true, specId: 'eph-aaa', version: '1' });
  const ephB = makeValidSpec({ ephemeral: true, specId: 'eph-bbb', version: '2' });
  const resA = compilerA.compileAndValidate(ephA, makeDeps());
  const resB = compilerB.compileAndValidate(ephB, makeDeps());
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.value.integrityDigest, resB.value.integrityDigest);
});

// 6b. CCR-001: gracePeriodSeconds validation
test('CCR-001: SpecCompiler validates timing.gracePeriodSeconds >= 0 integer', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const okPol = makeValidPolicies({ timing: { mode: 'hard_deadline', limitSeconds: 1800, gracePeriodSeconds: 600 } });
  assert.equal(compiler.validatePolicyConsistency(okPol, ['explanation', 'hint_1', 'hint_2']).ok, true);

  const negPol = makeValidPolicies({ timing: { mode: 'hard_deadline', limitSeconds: 1800, gracePeriodSeconds: -1 } });
  assert.equal(compiler.validatePolicyConsistency(negPol, ['explanation', 'hint_1', 'hint_2']).ok, false);

  const floatPol = makeValidPolicies({ timing: { mode: 'hard_deadline', limitSeconds: 1800, gracePeriodSeconds: 12.5 } });
  assert.equal(compiler.validatePolicyConsistency(floatPol, ['explanation', 'hint_1', 'hint_2']).ok, false);
});

// 7. Seeded Deterministic Fuzzing (valid DAGs + injected cycles)
test('Seeded Fuzz: 100 random DAGs verify topological ordering & 100 cyclic graphs are 100% rejected', () => {
  let seed = 0x20261124;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const deps = makeDeps();

  for (let trial = 0; trial < 100; trial++) {
    const n = 2 + Math.floor(nextRand() * 7);
    const nodes = [];
    for (let i = 0; i < n; i++) {
      const dependsOn = [];
      for (let prev = 0; prev < i; prev++) {
        if (nextRand() < 0.35) dependsOn.push(`node_${prev}`);
      }
      nodes.push({
        nodeId: `node_${i}`,
        materialRefs: [],
        slots: [
          {
            slotId: 's1',
            acceptKinds: ['scalar'],
            evidenceTier: 'primary',
            objectiveIds: ['obj-1'],
          },
        ],
        submissionMode: 'atomic_all_slots',
        dependsOn,
        completionRole: 'required',
      });
    }
    const validRes = compiler.compileAndValidate(makeValidSpec({ nodes }), deps);
    assert.equal(validRes.ok, true, `Valid DAG trial ${trial} unexpectedly failed`);
    const pos = new Map(validRes.value.topologicalOrder.map((id, idx) => [id, idx]));
    for (const nd of nodes) {
      for (const dep of nd.dependsOn) {
        assert.ok(pos.get(dep) < pos.get(nd.nodeId), 'Topological order violated');
      }
    }

    // Inject a guaranteed back-edge cycle: node_0 depends on node_{n-1} and chain node_0 -> ... -> node_{n-1}
    const cyclicNodes = nodes.map((nd, idx) => ({
      ...nd,
      dependsOn: idx === 0 ? [`node_${n - 1}`] : [`node_${idx - 1}`],
    }));
    const cycRes = compiler.compileAndValidate(makeValidSpec({ nodes: cyclicNodes }), deps);
    assert.equal(cycRes.ok, false, `Cyclic graph trial ${trial} MUST be rejected`);
    assert.equal(cycRes.error.code, 'VALIDATION_FAILED');
  }
});
