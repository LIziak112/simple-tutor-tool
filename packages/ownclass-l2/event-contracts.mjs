import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fieldRegistry } from '../ownclass-l0/registry.js';
import { authorityWeights, deliveryEntries, inkArtifact, studentAnswer } from '../ownclass-l0/contracts-ledger.ts';

const { events } = fieldRegistry;
const current = events.Event.versions[2].immutable;
const topKeys = new Set(current.required);
const siteKeys = new Set(current.properties.envelope.anyOf[0].required);
const validators = new WeakMap();

function fail(code = 'EVENT_SHAPE') {
  throw new Error(code);
}

function agree(ok) {
  if (!ok) fail('EVENT_CONFLICT');
}

function validate(schema, value) {
  if (!validators.has(schema)) validators.set(schema, z.fromJSONSchema(schema));
  if (!validators.get(schema).safeParse(value).success) fail();
  return value;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 在展开参数和序列化前查原对象，避免非枚举键、取值器、稀疏数组或自定义 toJSON 改变证据。
function checkInput(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value)) fail();
  seen.add(value);
  const list = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (list ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) fail();
  const keys = Reflect.ownKeys(value);
  if (list && keys.length !== value.length + 1) fail();
  for (const key of keys) {
    if (list && key === 'length') continue;
    if (typeof key !== 'string' || (list && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) fail();
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) fail();
    checkInput(d.value, seen);
  }
  seen.delete(value);
}

// 由 JSON.parse 检查语法。非规范原文另按对象逐层核键，包含转义后相同的键。
function decode(raw, code = 'EVENT_SHAPE') {
  if (typeof raw !== 'string') fail(code);
  let value;
  try {
    value = JSON.parse(raw);
    if (JSON.stringify(value) === raw) return value;
  } catch {
    fail(code);
  }
  const objects = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '{') objects.push(new Set());
    if (raw[i] === '}') objects.pop();
    if (raw[i] !== '"') continue;
    const start = i;
    for (i++; raw[i] !== '"'; i++) if (raw[i] === '\\') i++;
    let next = i + 1;
    while (next < raw.length && /\s/.test(raw[next])) next++;
    if (raw[next] !== ':') continue;
    const key = JSON.parse(raw.slice(start, i + 1));
    const keys = objects.at(-1);
    if (keys.has(key)) fail(code);
    keys.add(key);
  }
  return value;
}

export function decodeEventJson(raw) {
  return decode(raw);
}

export function assertDeliveryEntries(entries, companionInk) {
  checkInput(entries);
  if (companionInk !== undefined) {
    checkInput(companionInk);
    validate(inkArtifact, companionInk);
  }
  return validate(deliveryEntries, entries);
}

export function assertSubmissionAnswer(answer) {
  if (answer === undefined) return;
  checkInput(answer);
  validate(studentAnswer, answer);
}

function checkSkeletonKeys(skeleton, stored) {
  if (!object(skeleton)) fail();
  for (const key of Object.keys(skeleton)) {
    if (!topKeys.has(key)) fail('SKELETON_PII_FORBIDDEN');
    if (!stored && key === 'revision') fail();
  }
  if (object(skeleton.envelope)) {
    for (const key of Object.keys(skeleton.envelope)) {
      if (!siteKeys.has(key)) fail('SKELETON_PII_FORBIDDEN');
    }
  }
}

function checkKind(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(events, kind)) fail('EVENT_KIND');
}

const pendingSchemas = new Map();
function checkSkeleton(skeleton, version, stored) {
  checkSkeletonKeys(skeleton, stored);
  if (skeleton.schemaVersion !== version) fail('SCHEMA_VERSION');
  if (!Object.hasOwn(skeleton, 'kind')) fail();
  checkKind(skeleton.kind);
  if (!Object.hasOwn(events[skeleton.kind].versions, version)) fail('SCHEMA_VERSION');
  const schema = events[skeleton.kind].versions[version].immutable;
  if (stored) {
    validate(schema, skeleton);
  } else {
    if (!pendingSchemas.has(schema)) {
      const { revision, ...properties } = schema.properties;
      pendingSchemas.set(schema, { ...schema, properties, required: Object.keys(properties) });
    }
    validate(pendingSchemas.get(schema), skeleton);
  }
  if ((skeleton.graderId === null) !== (skeleton.ruleVersion === null)) fail();
  if (new Set(skeleton.parentSeqs).size !== skeleton.parentSeqs.length) fail();
  if (version === 2 && skeleton.envelope && skeleton.envelope.authorityWeight !== authorityWeights[skeleton.envelope.authority]) {
    fail('EVENT_CONFLICT');
  }
  return skeleton;
}

export function buildSkeleton(input = {}) {
  checkInput(input);
  checkSkeletonKeys(input, false);
  if (Object.hasOwn(input, 'schemaVersion') && input.schemaVersion !== 2) fail('SCHEMA_VERSION');
  const site = input.envelope;
  if (site != null && !object(site)) fail();
  if (site && Object.hasOwn(site, 'authority') &&
      (typeof site.authority !== 'string' || !Object.hasOwn(authorityWeights, site.authority))) fail();
  const skeleton = {
    schemaVersion: 2, kind: 'Event', spaceId: '', slot: null, errataEpoch: 0,
    graderId: null, ruleVersion: null, parentSeqs: [],
    ...input,
    envelope: site == null ? null : {
      authority: 'system', authorityWeight: authorityWeights[site.authority ?? 'system'],
      exposure: 0, ai: 0, container: 'assignment', outputForm: 'constructed', studentFlag: null,
      ...site,
    },
  };
  return checkSkeleton(skeleton, 2, false);
}

function concepts(values) {
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(v))) {
    fail('CONCEPT');
  }
  return [...new Set(values)].sort();
}

const nonEmpty = z.string().regex(/\S/).refine((value) => !value.includes('\0'));
const fact = z.strictObject({
  eventId: nonEmpty, lockId: nonEmpty, occurred: z.int(), bp: z.int().min(0).max(10000).nullable(),
  payload: z.string(), conceptIds: z.array(z.string()), spaceId: z.string(),
  actorRole: z.enum(Object.keys(authorityWeights)), errataEpoch: z.int().nonnegative(),
  graderId: z.string().nullable(), ruleVersion: z.string().nullable(), skeleton: z.custom(object),
});

export function prepareWrite(input) {
  checkInput(input);
  if (!object(input)) fail();
  const fields = { spaceId: '', actorRole: 'system', errataEpoch: 0, graderId: null, ruleVersion: null, ...input };
  const { spaceId, errataEpoch, graderId, ruleVersion } = fields;
  if (!Object.hasOwn(fields, 'skeleton')) {
    fields.skeleton = buildSkeleton({ spaceId, errataEpoch, graderId, ruleVersion });
  }
  checkSkeleton(fields.skeleton, 2, false);
  fields.conceptIds = concepts(fields.conceptIds);
  if (!fact.safeParse(fields).success) fail();
  if (/[\\/\r\n@]/.test(fields.eventId)) fail('SKELETON_PII_FORBIDDEN');
  if (/^mig_(?:lec|trail|rep|comp|mem_cal|sched_cal):/.test(fields.eventId) &&
      !/^mig_(?:lec|trail|rep|comp|mem_cal|sched_cal):[0-9a-f]{64}$/.test(fields.eventId)) fail();
  return fields;
}

export function storedSkeleton(raw, expected) {
  if (raw == null) {
    if (expected !== 0) fail('SCHEMA_VERSION');
    return null;
  }
  const skeleton = decode(raw);
  if (expected === 0) {
    if (raw !== '{}') fail('LEGACY_SOURCE');
    return null;
  }
  if (expected === 1 && object(skeleton) && !Object.keys(skeleton).length) fail('LEGACY_SOURCE');
  return checkSkeleton(skeleton, expected, true);
}

function decodePayload(raw, kind, version) {
  if (raw === null) return null;
  if (typeof raw !== 'string' || raw.includes('\0')) fail();
  const payload = kind === 'Event' && !/^\s*[{[]/.test(raw) ? raw : decode(raw);
  if (payload === null || (typeof payload === 'string' && raw !== payload)) fail();
  return validate(events[kind].versions[version].redactable, payload);
}

function inferFlow(body) {
  if (body.type) return body.type;
  if (body.cmd.type === 'attempt') return 'Attempt';
  if (body.cmd.type === 'hint') return 'ObserveAid';
  return 'Govern';
}

function originalSkeleton() {
  return {
    kind: 'Event', spaceId: null, slot: null, errataEpoch: null, graderId: null,
    ruleVersion: null, parentSeqs: null, envelope: null,
  };
}

function originalFacts(s, payload, eventId, version) {
  if (s.kind !== 'Event') return;
  const generic = version === 1 && s.spaceId === '' && s.actorRole === 'system' && s.slot === null &&
    !s.envelope && s.errataEpoch === null && s.parentSeqs.length === 0 && s.graderId === null;
  // 通用骨架的空前驱由旧写端统一填入。正文擦除后已无法分辨普通动作与评分。
  if (generic && payload === null) s.parentSeqs = null;
  if (!object(payload)) return;
  if (payload.body) {
    const { body, envelope } = payload;
    if (version === 1) agree(generic);
    s.kind = inferFlow(body);
    s.envelope = { ...envelope, authorityWeight: null, outputForm: null, studentFlag: null };
    s.slot = body.slot ?? body.i ?? body.cmd?.i ?? null;
    s.errataEpoch = body.epoch ?? body.cmd?.epoch ?? s.errataEpoch;
    return;
  }
  if (version !== 0) fail();
  if (/^submit:[a-zA-Z0-9_-]{1,128}$/.test(eventId) && !payload.points) s.kind = 'Attempt';
  else if (/^review:submit:[a-zA-Z0-9_-]{1,128}$/.test(eventId) && payload.points) s.kind = 'Evaluate';
  else fail();
}

function historicalSelfReview(s, payload) {
  return s.kind === 'EvaluateSelf' && /^mig_rub_self:.+:.+$/.test(s.eventId) &&
    s.actorRole === 'student' && s.recordedAt === s.occurredAt && s.slot !== null && s.bp !== null &&
    s.graderId === 'ownclass.student-self-review' && s.ruleVersion === '2.2.0' &&
    !s.envelope && s.parentSeqs.length === 1 &&
    (payload === null || payload.source === 'self' || Object.hasOwn(payload, 'scoreRatio'));
}

function reconcileColumns(s, fields, payload, version) {
  const { spaceId, actorRole, errataEpoch, graderId, ruleVersion } = fields;
  if (version === 0) {
    agree(spaceId === '' && actorRole === 'system' && errataEpoch === 0 && graderId === null && ruleVersion === null);
    return;
  }
  agree(s.spaceId === spaceId && s.errataEpoch === errataEpoch);
  if (version === 1 && graderId === null && ruleVersion === null && historicalSelfReview(s, payload)) return;
  agree(s.graderId === graderId && s.ruleVersion === ruleVersion);
  if (s.envelope !== null) agree(s.envelope.authority === actorRole);
}

function reconcilePayload(s, payload, version, imported) {
  if (payload === null) return;
  if (payload.body && payload.envelope) {
    const { body, envelope } = payload;
    agree(s.envelope && Object.keys(envelope).every((key) => s.envelope[key] === envelope[key]));
    const index = body.i ?? body.slot ?? body.cmd?.i;
    if (index !== undefined) agree(index === s.slot);
    const epoch = body.epoch ?? body.cmd?.epoch;
    if (epoch !== undefined) agree(epoch === s.errataEpoch);
    if (body.cmd?.newDeadlineMs !== undefined) {
      agree(s.slot === null && body.dispatch.length === 0 && body.cmd.newDeadlineMs > s.occurredAt);
    }
    if (body.attempt !== undefined) {
      if (version < 2 && !s.parentSeqs?.length) s.parentSeqs = [body.attempt];
      agree(s.parentSeqs?.length === 1 && s.parentSeqs[0] === body.attempt);
    }
  }
  if (Object.hasOwn(payload, 'slot')) agree(payload.slot === s.slot);
  if (Object.hasOwn(payload, 'selfReviewBp')) agree(payload.selfReviewBp === s.bp);
  if (Object.hasOwn(payload, 'bp')) agree(payload.bp === s.bp);
  if (payload.points) agree(payload.points.reduce((sum, item) => sum + item, 0) === s.bp);
  if (payload.blankSealed || payload.blankZero) agree(s.bp === 0);
  if (Object.hasOwn(payload, 'targetEventSeq')) {
    const seq = payload.targetEventSeq;
    agree(seq === null ? s.parentSeqs.length === 0 : s.parentSeqs.length === 1 && s.parentSeqs[0] === seq);
  }
  if (s.kind === 'Attempt') {
    if (!Object.keys(payload).length && !/^submit:[a-zA-Z0-9_-]{1,128}$/.test(s.eventId)) fail();
    if (payload.entries && !imported && version === 2) validate(deliveryEntries, payload.entries);
    if (payload.entries || payload.blankSealed || payload.syntheticForRubric) agree(s.slot !== null);
  }
  if (s.kind === 'Consume') {
    agree(s.envelope?.container === (payload.trailId ? 'exploration' : 'lecture'));
    if (payload.trailId) {
      const runs = new Set();
      const counts = new Map();
      for (const { runId, nodeId } of payload.entries) {
        const visits = (counts.get(nodeId) ?? 0) + 1;
        if (runs.has(runId) || visits > payload.maxLoopVisitsPerNode) fail();
        counts.set(nodeId, visits);
        runs.add(runId);
      }
    }
  }
}

function reconcileImportedReview(s, payload, imported, version) {
  const reflection = s.eventId.startsWith('mig_ref:');
  const rubric = /^mig_rub_(self|final):/.exec(s.eventId);
  const score = payload?.scoreRatio;
  const note = s.kind === 'Synthesize' && payload && Object.hasOwn(payload, 'note');
  // decodePayload 已按 Synthesize 的封闭声明核实完整六字段和类型。
  const fullReflection = s.kind === 'Synthesize' && payload && Object.hasOwn(payload, 'sealedAt');
  if (!reflection && !rubric && score === undefined && !note && !fullReflection) return;
  agree(imported && s.spaceId && s.recordedAt === s.occurredAt && s.slot !== null && !s.conceptIds.length);
  const env = s.envelope;
  if (reflection) {
    const match = /^mig_ref:[a-zA-Z0-9._:-]+:(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/.exec(s.eventId);
    agree(match && Number(match[1]) === s.slot && Number.isSafeInteger(Number(match[2])));
    agree(s.kind === 'Synthesize' && s.actorRole === 'student' && s.errataEpoch === 0);
    agree(env?.container === 'reflection' && env.authorityWeight === authorityWeights.student &&
      env.ai === 0 && env.exposure === 2 && env.studentFlag === null);
    agree(payload === null || note || Object.hasOwn(payload, 'noteText') || fullReflection);
    if (fullReflection && payload.sealedAt !== null) {
      const sealedAt = Date.parse(payload.sealedAt);
      if (!Number.isSafeInteger(sealedAt)) fail();
      // v1 一律记录迁入观察时间。v2 已封存的反思以原封存时刻为准。
      if (version === 2) agree(s.occurredAt === sealedAt);
    }
    return;
  }
  agree(rubric && /^[a-zA-Z0-9._:-]+:[a-zA-Z0-9._:-]+$/.test(s.eventId.slice(rubric[0].length)));
  agree(s.ruleVersion === '2.2.0' && s.parentSeqs?.length === 1);
  if (rubric[1] === 'self') {
    agree(s.kind === 'EvaluateSelf' && s.actorRole === 'student' && !env && s.graderId === 'ownclass.student-self-review');
    agree(payload === null || score !== undefined || payload.source === 'self');
  } else {
    agree(s.kind === 'Evaluate' && s.actorRole === 'teacher' && s.graderId === 'ownclass.teacher-rubric');
    agree(env?.container === 'assignment' && env.authorityWeight === authorityWeights.teacher &&
      env.ai === 0 && (env.exposure === 0 || env.exposure === 2) && env.studentFlag === null);
    agree(payload === null || score !== undefined || Object.hasOwn(payload, 'decision'));
  }
  if (score !== undefined) agree(s.bp === Math.round(score * 10000));
}

const transcriptSource = z.strictObject({
  namespaceId: nonEmpty, learnerOpaqueId: nonEmpty, transcriptId: nonEmpty,
});
const taskKey = z.uuid();

function checkTranscriptId(id, report, payload) {
  if (report) {
    agree(/^learning-report:[a-zA-Z0-9._-]+$/.test(id));
    if (payload?.report) agree(id === 'learning-report:' + payload.report.id);
    return;
  }
  if (id.startsWith('ai_task_')) {
    const taskId = id.slice('ai_task_'.length);
    agree(taskKey.safeParse(taskId).success);
    if (payload && payload.purpose !== 'socratic_companion') {
      const bodyTaskId = payload.task?.id ?? payload.id;
      if (!bodyTaskId) fail();
      agree(taskId === bodyTaskId);
    }
  } else if (id.startsWith('v2-history:')) {
    // 单键历史副本与按表名、记录号归档的开放列不是同一种记录。
    agree(/^v2-history:[a-zA-Z0-9._-]+$/.test(id));
    if (payload && !Object.hasOwn(payload, 'markdown')) fail();
  } else {
    agree(/^[a-zA-Z0-9._:-]{1,128}$/.test(id) && !/^(?:attempt_review_|learning-report:)/.test(id));
    if (payload && (!Array.isArray(payload.turns) || payload.purpose)) fail();
  }
}

function reconcileTranscript(s, payload, version, imported, source) {
  const env = s.envelope;
  const compact = object(payload) && Object.hasOwn(payload, 'markdown');
  const fullReport = payload?.kind === 'learning-report-v1';
  const companion = payload?.kind === 'formal_ai_task' || payload?.kind === 'student_ai_task' ||
    Array.isArray(payload?.turns) || !!payload?.attemptId;
  if (!compact && !fullReport && !companion && env?.container !== 'report' && env?.container !== 'ai_companion' &&
      !/^mig_(?:rep|comp):/.test(s.eventId) && source === undefined) return;

  const report = s.kind === 'Synthesize';
  const prefix = report ? 'mig_rep:' : 'mig_comp:';
  const role = report ? 'teacher' : 'student';
  const exposure = report ? 0 : 1;
  agree(imported && (report || s.kind === 'ObserveAid') && s.actorRole === role);
  agree(env?.container === (report ? 'report' : 'ai_companion') && env.authorityWeight === authorityWeights[role]);
  agree(env.exposure === exposure && env.ai === exposure && env.studentFlag === null);
  agree(s.spaceId && s.slot === null && s.errataEpoch === 0 && !s.conceptIds.length && s.recordedAt === s.occurredAt);
  if (payload !== null && !compact && !(report ? fullReport : companion)) fail();

  if (s.seq === null) {
    // 主键只用于检验本次迁入。不可变列只落分类和稳定摘要，正文仍可独立擦除。
    checkInput(source);
    const parsed = transcriptSource.safeParse(source);
    if (!parsed.success) fail();
    const { namespaceId, learnerOpaqueId, transcriptId } = parsed.data;
    const key = ['ownclass.cognitive.db', 'chat_session_transcripts', namespaceId, learnerOpaqueId, transcriptId];
    agree(s.eventId === prefix + createHash('sha256').update(JSON.stringify(key)).digest('hex'));
    checkTranscriptId(transcriptId, report, payload);
  } else if (version === 1) {
    const start = prefix + s.spaceId + ':';
    const separator = s.eventId.indexOf(':', start.length);
    agree(s.eventId.startsWith(start) && separator > start.length);
    checkTranscriptId(s.eventId.slice(separator + 1), report, payload);
  } else {
    // v2 没有保存迁入主键，读取时只核对现存的分类、摘要格式和事件事实。
    agree(version === 2 && s.eventId.startsWith(prefix) && /^[0-9a-f]{64}$/.test(s.eventId.slice(prefix.length)));
  }
}

function checkFacts(s, version) {
  if (s.kind === 'Evaluate' || s.kind === 'EvaluateSelf') {
    if (version < 2 && !s.parentSeqs?.length) s.parentSeqs = null;
    else agree(s.parentSeqs?.length === 1);
    agree(s.bp !== null);
    if (s.kind === 'EvaluateSelf') agree(s.graderId === 'ownclass.student-self-review');
  } else if (s.kind === 'Govern.VerdictRevoked') {
    agree(s.parentSeqs.length === 1 && s.bp === null);
  } else if (s.kind === 'Synthesize' && s.parentSeqs?.length) {
    agree(version === 2 && s.parentSeqs.length === 1 && s.slot !== null && s.actorRole === 'student' && !s.eventId.startsWith('mig_'));
  } else if (s.kind === 'Calibrate') {
    agree(s.parentSeqs.length <= 1);
  } else if (s.parentSeqs?.length) {
    fail('EVENT_CONFLICT');
  }
  if (['ObserveAid', 'Govern', 'Govern.Errata', 'Synthesize', 'Calibrate', 'Consume'].includes(s.kind)) {
    agree(s.bp === null && s.graderId === null);
  }
  if (s.kind === 'Govern.RunReleased') agree(s.bp !== null);
}

export function eventView(fields, { version, lock, seq, recordedAt, pairedSeq, imported, source }) {
  if (!Number.isSafeInteger(recordedAt) || (seq !== null && (!Number.isSafeInteger(seq) || seq < 1))) fail();
  if (seq !== null && !fact.safeParse({ ...fields, payload: fields.payload ?? '', skeleton: fields.skeleton ?? {} }).success) {
    fail();
  }
  const original = fields.skeleton ?? originalSkeleton();
  const s = {
    ...original, schemaVersion: 2, seq, eventId: fields.eventId, lockId: fields.lockId,
    revision: original.revision ?? lock?.rev ?? null,
    actorRole: version === 0 ? null : fields.actorRole, conceptIds: fields.conceptIds,
    occurredAt: fields.occurred, recordedAt, bp: fields.bp, envelope: original.envelope ?? null,
  };
  const payload = decodePayload(fields.payload, s.kind, version);
  if (lock) {
    agree(s.revision === lock.rev && /^[0-9a-f]{64}$/.test(lock.rev));
    if (s.spaceId || s.kind !== 'Event') agree(s.spaceId === lock.space_id);
  } else {
    agree(seq !== null && payload === null);
  }
  reconcileColumns(s, fields, payload, version);
  if (version < 2) {
    if (s.kind === 'Event' && s.errataEpoch === 0) s.errataEpoch = null;
    originalFacts(s, payload, s.eventId, version);
  }
  if (pairedSeq !== undefined) {
    if (version === 0 && payload === null) s.kind = 'Evaluate';
    agree(s.kind === 'Evaluate');
    if (version < 2 && !s.parentSeqs?.length) s.parentSeqs = [pairedSeq];
    agree(s.parentSeqs?.[0] === pairedSeq);
  }
  reconcilePayload(s, payload, version, imported);
  checkFacts(s, version);
  reconcileImportedReview(s, payload, imported, version);
  reconcileTranscript(s, payload, version, imported, source);
  return { sourceVersion: version, skeleton: s, payload };
}

export function storedFields(row, version) {
  const raw = decode(row.concept_ids, 'CONCEPT');
  const normalized = concepts(raw);
  if (normalized.length !== raw.length || normalized.some((v, i) => v !== raw[i])) fail('CONCEPT');
  return {
    eventId: row.event_id, lockId: row.lock_id,
    spaceId: row.event_space ?? '', actorRole: row.actor_role ?? 'system',
    errataEpoch: row.errata_epoch ?? 0, graderId: row.grader_id ?? null, ruleVersion: row.rule_version ?? null,
    conceptIds: normalized, occurred: row.occurred_at, bp: row.bp,
    skeleton: storedSkeleton(row.skeleton_json, version), payload: row.payload,
  };
}
