import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IanaTimeZoneSchema,
  PluginSemVerSchema,
  StudyDayKeySchema,
  parseRunId,
  parseNodeId,
  parseSlotId,
  nextLeaseEpoch,
  LeaseEpochSchema,
} from '../dist/core/brands.js';

test('Kernel ID boundary decoders accept valid incarnation-scoped IDs and reject unsafe chars', () => {
  assert.equal(parseRunId('i1:run_101').success, true);
  assert.equal(parseNodeId('node.1-a:b').success, true);
  assert.equal(parseSlotId('response').success, true);

  assert.equal(parseRunId('').success, false);
  assert.equal(parseRunId('run/101').success, false);
  assert.equal(parseRunId('run 101').success, false);
  assert.equal(parseNodeId('node;drop').success, false);
});

test('IanaTimeZoneSchema accepts named IANA zones and rejects invalid zones or numeric offsets', () => {
  assert.equal(IanaTimeZoneSchema.safeParse('Asia/Shanghai').success, true);
  assert.equal(IanaTimeZoneSchema.safeParse('America/Los_Angeles').success, true);
  assert.equal(IanaTimeZoneSchema.safeParse('UTC').success, true);

  assert.equal(IanaTimeZoneSchema.safeParse('NoSuch/Zone').success, false);
  assert.equal(IanaTimeZoneSchema.safeParse('+01:00').success, false);
  assert.equal(IanaTimeZoneSchema.safeParse('GMT+8').success, false);
});

test('StudyDayKeySchema validates real Gregorian dates including leap days', () => {
  assert.equal(StudyDayKeySchema.safeParse('2024-02-29').success, true);
  assert.equal(StudyDayKeySchema.safeParse('2026-11-26').success, true);

  assert.equal(StudyDayKeySchema.safeParse('2026-02-31').success, false);
  assert.equal(StudyDayKeySchema.safeParse('2025-02-29').success, false);
  assert.equal(StudyDayKeySchema.safeParse('2026-13-01').success, false);
});

test('PluginSemVerSchema enforces SemVer 2.0.0 strictly', () => {
  assert.equal(PluginSemVerSchema.safeParse('1.2.3+build.1').success, true);
  assert.equal(PluginSemVerSchema.safeParse('0.0.1-alpha.1').success, true);

  assert.equal(PluginSemVerSchema.safeParse('01.2.3').success, false);
  assert.equal(PluginSemVerSchema.safeParse('1.2').success, false);
});

test('nextLeaseEpoch advances monotonically from undefined or existing epoch', () => {
  const e1 = nextLeaseEpoch(undefined);
  assert.equal(e1, 1);
  const e2 = nextLeaseEpoch(LeaseEpochSchema.parse(e1));
  assert.equal(e2, 2);
});
