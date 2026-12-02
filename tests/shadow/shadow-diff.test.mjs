import test from 'node:test';
import assert from 'node:assert/strict';
import { runShadowDiff } from './run-shadow-diff.mjs';

test('Phase 3B V1 Exit Gate: all 13 real simple-tutor-tool fixtures pass with 0 REGRESSION and 0 PENDING diffs', async () => {
  const report = await runShadowDiff();
  assert.equal(report.totalCases, 13);
  assert.equal(report.regressionCount, 0, 'Unexpected REGRESSION diffs found!');
  assert.equal(report.pendingCount, 0, 'Unadjudicated PENDING diffs found!');
  assert.ok(report.totalMatchedFields >= 450, `Expected >=450 exact matched fields, got ${report.totalMatchedFields}`);
});
