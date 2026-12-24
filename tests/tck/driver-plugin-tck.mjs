import assert from 'node:assert/strict';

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
