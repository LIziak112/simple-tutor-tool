import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultGuard } from '@learning-kernel/runtime';
import { createSessionHostAuthResolver, intersectFullKernelGrants } from '@ownclass/plugins';

test('V-4: intersectFullKernelGrants obeys Guard exact omission semantics & Math.max holdback', () => {
  // 1. readableNamespaces / verdictLanes omitted on either side => []
  const g1 = intersectFullKernelGrants({
    userGrant: {
      capabilities: new Set(['read:outbox', 'verdict:assert', 'read:restricted_assets']),
      readableNamespaces: ['default'],
      assertableVerdictLanes: ['manual', 'auto'],
      allowAssetDisclosure: true,
    },
    skillGrantCeiling: {
      capabilities: new Set(['read:outbox', 'verdict:assert', 'read:restricted_assets']),
      // omitted readableNamespaces & assertableVerdictLanes!
      allowAssetDisclosure: true,
    },
    sessionMode: 'PRACTICE',
  });
  assert.deepEqual(g1.readableNamespaces, []);
  assert.deepEqual(g1.assertableVerdictLanes, []);
  assert.equal(g1.allowAssetDisclosure, true);

  // 2. allowedObservationTypes omitted => unrestricted; [] => forbid all
  const g2 = intersectFullKernelGrants({
    userGrant: {
      capabilities: new Set(['observation:write']),
      // omitted => unrestricted
    },
    skillGrantCeiling: {
      capabilities: new Set(['observation:write']),
      allowedObservationTypes: ['hint'],
    },
    sessionMode: 'PRACTICE',
  });
  assert.deepEqual(g2.allowedObservationTypes, ['hint']);

  const g3 = intersectFullKernelGrants({
    userGrant: {
      capabilities: new Set(['observation:write']),
      allowedObservationTypes: [],
    },
    skillGrantCeiling: {
      capabilities: new Set(['observation:write']),
      allowedObservationTypes: ['hint', 'reveal'],
    },
    sessionMode: 'PRACTICE',
  });
  assert.deepEqual(g3.allowedObservationTypes, []);

  // 3. maxDeadlineHoldbackHours takes Math.max (later release = stricter privacy)
  const g4 = intersectFullKernelGrants({
    userGrant: {
      capabilities: new Set(['read:cohort_summary']),
      cohortPrivacyFloor: { minTier: 'tier_standard', requireAfterFixedDeadline: false, maxDeadlineHoldbackHours: 24 },
    },
    skillGrantCeiling: {
      capabilities: new Set(['read:cohort_summary']),
      cohortPrivacyFloor: { minTier: 'tier_strict', requireAfterFixedDeadline: true, maxDeadlineHoldbackHours: 72 },
    },
    sessionMode: 'PRACTICE',
  });
  assert.equal(g4.cohortPrivacyFloor?.minTier, 'tier_strict');
  assert.equal(g4.cohortPrivacyFloor?.requireAfterFixedDeadline, true);
  assert.equal(g4.cohortPrivacyFloor?.maxDeadlineHoldbackHours, 72);

  // 4. EXAM / BLIND_GRADING strips read:restricted_assets, read:verdicts_raw, and allowAssetDisclosure
  for (const mode of ['EXAM', 'BLIND_GRADING']) {
    const gRestricted = intersectFullKernelGrants({
      userGrant: {
        capabilities: new Set(['read:run_status', 'read:restricted_assets', 'read:verdicts_raw']),
        allowAssetDisclosure: true,
      },
      skillGrantCeiling: {
        capabilities: new Set(['read:run_status', 'read:restricted_assets', 'read:verdicts_raw']),
        allowAssetDisclosure: true,
      },
      sessionMode: mode,
    });
    assert.equal(gRestricted.capabilities.has('read:run_status'), true);
    assert.equal(gRestricted.capabilities.has('read:restricted_assets'), false);
    assert.equal(gRestricted.capabilities.has('read:verdicts_raw'), false);
    assert.equal(gRestricted.allowAssetDisclosure, false);
  }
});

test('V-4: real DefaultGuard + createSessionHostAuthResolver tightens delegated agent calls', async () => {
  const guard = new DefaultGuard(createSessionHostAuthResolver());
  const delegatedTeacher = {
    namespaceId: 'default',
    principalId: 'teacher_1',
    principalKind: 'human',
    auditPurpose: 'agent-delegated-call',
    hostMeta: {
      role: 'teacher',
      delegation: {
        actingViaAgentId: 'agent_tutor',
        pinnedSkillRef: 'tutor@1.0.0',
        sessionMode: 'BLIND_GRADING',
        skillGrantCeiling: {
          capabilities: new Set(['read:run_status', 'read:verdicts_raw', 'read:deliveries']),
          allowAssetDisclosure: true,
        },
      },
    },
  };

  const rawDenied = await guard.authorize({
    actor: delegatedTeacher,
    required: ['read:verdicts_raw'],
    resource: { namespaceId: 'default' },
  });
  assert.equal(rawDenied.ok, false);
  assert.equal(rawDenied.error.code, 'UNAUTHORIZED');

  const statusOk = await guard.authorize({
    actor: delegatedTeacher,
    required: ['read:run_status'],
    resource: { namespaceId: 'default' },
  });
  assert.equal(statusOk.ok, true);
  assert.equal(statusOk.value.allowAssetDisclosure, false);
});
