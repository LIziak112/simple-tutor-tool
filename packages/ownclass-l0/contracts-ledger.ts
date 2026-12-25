// 这里仅描述能落盘的字节。依赖时钟、锁、前驱和数据库的校验由 L2 完成。
import type { ArtifactId, DeliveryId, RunId, SlotId, VersionedDigest } from './contracts-primitives.js';

export const immutable = [
  'seq', 'event_id', 'lock_id', 'event_space', 'actor_role', 'errata_epoch', 'grader_id',
  'rule_version', 'concept_ids', 'occurred_at', 'recorded_at', 'bp', 'skeleton_json',
] as const;
export const redactable = ['payload'] as const;

function shape<const P extends object, const R extends readonly (keyof P)[]>(properties: P, required: R) {
  return { type: 'object', properties, required, additionalProperties: false } as const;
}

function all<const P extends object>(properties: P) {
  return { type: 'object', properties, required: [...Object.keys(properties)], additionalProperties: false } as const;
}

const literal = <const T extends string | number | boolean>(value: T) => ({ const: value } as const);
const choice = <const T extends readonly string[]>(...values: T) => ({ enum: values } as const);
const array = <const T>(items: T) => ({ type: 'array', items } as const);
const either = <const T extends readonly object[]>(...anyOf: T) => ({ anyOf } as const);
const nil = { type: 'null' } as const;
const nullable = <const T extends object>(value: T) => either(value, nil);
const text = { type: 'string' } as const;
const id = { ...text, minLength: 1 } as const;
const bool = { type: 'boolean' } as const;
const numeric = { type: 'number' } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const positive = { ...integer, minimum: 1 } as const;
const bp = { ...integer, maximum: 10000 } as const;
const slot = integer;
const epoch = integer;
const level = { ...integer, maximum: 3 } as const;
const role = choice('teacher', 'sandbox', 'deterministic', 'ai', 'peer', 'student', 'system');
export const authorityWeights = Object.freeze({
  teacher: 9, sandbox: 7, deterministic: 5, ai: 3, peer: 2, student: 1, system: 5,
} satisfies Record<typeof role.enum[number], number>);
const container = choice('assignment', 'course', 'wrong', 'inline_lecture', 'reflection',
  'calibration', 'lecture', 'exploration', 'report', 'ai_companion');
const site = all({ authority: role, exposure: level, ai: level, container });
const envelope = all({
  ...site.properties, authorityWeight: { ...numeric, minimum: 0 },
  outputForm: choice('constructed', 'recognition', 'cued'), studentFlag: nullable(choice('unsure', 'confident')),
});
const originalEnvelope = all({ ...envelope.properties, outputForm: literal('constructed') });
const graderId = nullable(choice('ownclass.deterministic-v22', 'ownclass.teacher-rubric', 'ownclass.student-self-review'));
const ruleVersion = nullable(choice('2.2.0', 'v2.2.0'));
const parentSeqs = { ...array(positive), uniqueItems: true } as const;
const space = { ...text, pattern: '^[^\\u0000]*$' } as const;
const revision = { ...id, pattern: '^[0-9a-f]{64}$' } as const;
const skeleton = { spaceId: space, slot: nullable(slot), errataEpoch: epoch, graderId, ruleVersion, parentSeqs };
const oldRequired = ['schemaVersion', 'kind', 'spaceId', 'slot', 'errataEpoch', 'graderId', 'ruleVersion', 'parentSeqs'] as const;

function event<const K extends string, const P extends object, const H extends object = P>(
  name: K, payload: P, historical?: H,
) {
  const kind = literal(name);
  return { versions: {
    1: {
      immutable: shape({ schemaVersion: literal(1), kind, ...skeleton, envelope: originalEnvelope }, oldRequired),
      redactable: historical ?? payload,
    },
    2: {
      immutable: all({ schemaVersion: literal(2), kind, ...skeleton, envelope: nullable(envelope), revision }),
      redactable: payload,
    },
  } } as const;
}

// 交付与冻结引用。直接交付不能继续嵌套复用。
const identifier = { ...id, pattern: '^[a-zA-Z0-9._:-]+$' } as const;
const digest = { ...id, pattern: '^sha256:jcs-v1:[0-9a-f]{64}$' } as const;
const sourceRef = all({
  // 两个已登记驱动都没有签发定位符。旧接口的 unknown 不构成格式依据。
  resourceId: identifier, resourceVersion: id, locator: false,
  verificationLevel: choice('verified_by_driver', 'client_declared', 'unverified'),
});
const refFields = {
  schemaVersion: literal(1), artifactId: identifier, revision: positive, driverVersion: literal('1.0.0'),
  contentHash: digest, sourceRef,
};
const refKeys = ['schemaVersion', 'artifactId', 'revision', 'driverId', 'driverVersion', 'contentHash', 'mimeType'] as const;
export const inkArtifact = shape({
  ...refFields, driverId: literal('ownclass.ink'), mimeType: literal('application/vnd.ownclass.ink+json+gzip'),
}, refKeys);
const artifact = either(
  inkArtifact,
  shape({ ...refFields, driverId: literal('ownclass.annotation'), mimeType: literal('application/vnd.ownclass.annotation+json') }, refKeys),
);
const scalar = either(text, numeric, bool, array(text));
const direct = either(
  all({ kind: literal('scalar'), value: scalar }),
  all({ kind: literal('explicit_blank') }),
  all({ kind: literal('artifact_ref'), ref: artifact }),
);
const oldDirect = either(direct, all({ kind: literal('artifact_ref'), artifactRef: artifact }));
function entries<const D extends object>(delivery: D) {
  const reuse = shape({
    kind: literal('reuse_delivery'), sourceRunId: id, sourceDeliveryId: id, sourceSlotId: id, frozenPayload: delivery,
  }, ['kind', 'sourceDeliveryId', 'sourceSlotId']);
  return array(shape({ slotId: id, payload: either(delivery, reuse), amendsDeliveryId: id }, ['slotId', 'payload']));
}
export const deliveryEntries = entries(direct);
const importedEntries = entries(oldDirect);

// 原答、考卷页、轮次页均只出现在可擦域。原答允许已发布的八种结构和原生标量。
const shortAnswer = { ...text, maxLength: 4096 } as const;
export const studentAnswer = either(
  scalar, nil,
  all({ kind: literal('judge'), value: either(bool, shortAnswer) }),
  all({ kind: literal('choice'), index: integer }),
  all({ kind: literal('multi'), indexes: { ...array(integer), uniqueItems: true } }),
  all({ kind: literal('fill'), values: array(shortAnswer) }),
  all({ kind: literal('final'), finalAnswer: shortAnswer }),
  shape({ kind: literal('response'), title: { ...text, maxLength: 200 }, body: { ...text, maxLength: 50000 } }, ['kind', 'body']),
  all({ kind: literal('matching'), pairs: {
    type: 'object', propertyNames: { ...id, pattern: '^(?!(?:__proto__|constructor|prototype)$)' }, additionalProperties: id,
  } }),
  all({ kind: literal('ordering'), sequence: { ...array(id), uniqueItems: true } }),
);
const page = all({ rev: integer, text });
const dispatch = array(all({ i: slot, epoch }));
const atSite = <const B extends object>(body: B) => all({ body, envelope: site });
const attempted = atSite(all({
  cmd: all({ type: literal('attempt'), i: slot, answer: studentAnswer }), dispatch, snapshot: page, round: page,
}));
const sealed = atSite(all({ type: literal('Attempt'), slot, snapshot: page, round: page }));
const evaluated = atSite(all({ type: literal('Evaluate'), attempt: positive, epoch, i: slot }));
const hint = atSite(all({ cmd: all({ type: literal('hint') }), dispatch }));
const govern = atSite(all({
  cmd: either(
    all({ type: choice('begin', 'seal', 'expire', 'extend', 'publish') }),
    all({ type: literal('errata'), i: slot }),
    all({ type: choice('grade', 'confirm'), i: slot, epoch, bp }),
  ),
  dispatch,
}));
const governV1 = either(govern, all({ observationType: literal('review_toggle') }));
const teacherSite = all({ ...site.properties, authority: literal('teacher') });
const extension = all({
  body: all({
    cmd: all({ type: literal('extend'), newDeadlineMs: positive }),
    dispatch: { ...dispatch, maxItems: 0 },
  }),
  envelope: teacherSite,
});

// 只有新版账本能证明撤回的教师裁决和勘误所指的修订。旧版通用事件不推断这两种事实。
function teacherGovernance<const K extends string, const P extends object>(name: K, fields: P, parents: 0 | 1) {
  const kind = literal(name);
  return { versions: { 2: {
    immutable: all({
      schemaVersion: literal(2), kind, spaceId: space, slot, errataEpoch: positive, revision,
      graderId: nil, ruleVersion: nil, parentSeqs: { ...parentSeqs, minItems: parents, maxItems: parents },
      envelope: all({ ...envelope.properties, ...teacherSite.properties, authorityWeight: literal(authorityWeights.teacher) }),
    }),
    redactable: all({ body: all({ type: kind, i: slot, epoch: positive, ...fields }), envelope: teacherSite }),
  } } } as const;
}

// 封卷只定格写过的草稿。清空后仍有正修订，未写过的页只能是零修订空串。
const absentPage = all({ rev: literal(0), text: literal('') });
const revisedPage = all({ rev: positive, text });
const freezeDraft = all({ type: literal('freeze_draft'), i: slot, epoch });
const frozenDraft = all({
  body: either(
    all({ cmd: freezeDraft, snapshot: revisedPage, round: either(revisedPage, absentPage) }),
    all({ cmd: freezeDraft, snapshot: absentPage, round: revisedPage }),
  ),
  envelope: all({ ...site.properties, authority: literal('student') }),
});
const released = atSite(all({ type: literal('Govern.RunReleased'), id }));
const unpublished = atSite(all({ type: literal('Govern.RunUnpublished'), id }));
const legacyFlow = either(attempted, sealed, evaluated, hint, govern, released, unpublished);
const submitted = shape({ answer: studentAnswer }, []);
const reviewed = all({ points: { ...array(bp), minItems: 1 }, teacher: id });
const plain = { ...text, pattern: '^(?!\\s*(?:[{}\\[\\]"]|null\\s*$))' } as const;
const attempt = either(
  submitted, attempted, sealed, all({ synthesizedOnGrade: literal(true), slot }),
  all({ entries: importedEntries, activeSec: nullable(integer), changeCount: nullable(integer) }),
  all({ syntheticForRubric: literal(true) }), all({ blankSealed: literal(true) }),
);

const rating = shape({ id, level: { ...positive, maximum: 4 }, evidence: { ...text, maxLength: 300 } }, ['id', 'level']);
const assessment = { ratings: { ...array(rating), minItems: 1 }, note: { ...text, maxLength: 300 }, at: id } as const;
const selfAssessment = shape({ source: choice('self', 'agent'), ...assessment, taskId: id }, ['source', 'ratings', 'note', 'at']);
const legacyScore = all({ scoreRatio: { ...numeric, minimum: 0, maximum: 1 }, correct: bool });
const evaluation = either(
  reviewed, evaluated, legacyScore, all({ factId: id, rationale: nullable(text), bp }),
  shape({ outcome: choice('correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable'),
    diagnostics: array(text) }, ['diagnostics']),
  all({ decision: choice('self', 'agent', 'custom'), ...assessment }), all({ blankZero: literal(true) }),
);
const selfEvaluation = either(shape({ selfReviewBp: bp, slot }, ['selfReviewBp']), selfAssessment, legacyScore);
const calibration = either(
  all({ targetKey: id, action: choice('slip_exempt', 'shelved', 'reactivate'), targetEventSeq: nullable(positive) }),
  all({ memoryId: id, kind: choice('user_edit', 'user_delete_tombstone'), editedContent: nullable(text) }),
  all({ scheduleId: id, itemId: id, status: choice('scheduled', 'completed', 'skipped'), studyDayKey: id }),
);
const lecture = { clientTs: positive, lectureId: id } as const;
const directive = {
  type: literal('directive_interact'), ...lecture, host: literal('lecture'), name: id, index: integer, lectureUpdatedAt: id,
} as const;
const directiveKeys = ['type', 'clientTs', 'lectureId', 'host', 'name', 'index', 'action'] as const;
const lectureEvent = either(
  all({ type: literal('lecture_expand'), ...lecture, directive: id, index: integer }),
  all({ type: choice('lecture_visible', 'lecture_hidden'), ...lecture, viewId: { ...id, maxLength: 64 } }),
  shape({ type: choice('lecture_section_focus', 'lecture_toc_jump'), ...lecture, headingIndex: integer, lectureUpdatedAt: id },
    ['type', 'clientTs', 'lectureId', 'headingIndex']),
  shape({ ...directive, action: choice('open', 'close') }, directiveKeys),
  shape({ ...directive, action: literal('reveal'), step: positive }, [...directiveKeys, 'step']),
  all({ type: choice('net_offline', 'net_online', 'idle_start', 'idle_end'), clientTs: positive }),
);
const trail = all({
  trailId: id, state: choice('RUNNING', 'PAUSED', 'HALTED_VERSION_REVOKED', 'TRUNCATED_BY_ERASURE', 'COMPLETED'),
  maxLoopVisitsPerNode: { ...positive, maximum: 10 },
  entries: array(all({ runId: id, nodeId: id, skillVersion: id, checkpointDigest: id })),
});

// 伴学原文按写端逐种登记，迁入时由 L2 再核对来源主键和事件类别。
const uuid = { ...text, format: 'uuid' } as const;
const studentTask = all({
  kind: literal('student_ai_task'), id: uuid, connectionId: nullable(text), prompt: id,
  status: choice('queued', 'running', 'completed', 'failed'), resultText: text,
  openedAt: nullable(text), createdAt: text, updatedAt: text,
});
const socratic = all({
  purpose: literal('socratic_companion'), runId: id,
  materials: array(all({ filename: { ...id, pattern: '^[^/\\\\\\u0000]+$' } })), turns: array(text),
});
const studentChat = all({ turns: array(all({ role: literal('student'), text })) });
const hex = revision;
const materialKind = choice('annotation', 'draft', 'formal_ink');
const material = all({
  id: uuid, taskId: uuid, kind: materialKind, pageIndex: integer, pixelWidth: positive, pixelHeight: positive,
  byteSize: positive, hash: hex, state: choice('pending', 'ready', 'failed', 'missing'), missingReason: nullable(text),
});
const task = all({
  id: uuid, attemptId: uuid, questionId: id, questionRevisionId: id, channel: choice('inapp', 'mcp', 'link'),
  status: choice('created', 'dispatching', 'uncertain', 'claimed', 'replied', 'paused', 'failed', 'cancelled'),
  modeAtSend: choice('open_study', 'guided_only', 'post_submit_only'), question: id, beforeSubmit: bool,
  contextVersion: id, snapshotAt: id, hasReply: bool, replyDeliveredAt: nullable(text), errorText: nullable(text),
  retryCount: integer, archivedAt: nullable(text),
  allowedActions: array(choice('dispatch', 'share', 'cancel', 'resume', 'followup', 'retry', 'archive')),
  materials: array(material), createdAt: id, updatedAt: id,
});
const messages = array(all({
  id: uuid, taskId: uuid, role: choice('student', 'assistant'), contentMd: { ...id, maxLength: 32768 }, createdAt: id,
}));
const facts = array(all({
  id: uuid, taskId: uuid, beforeSubmit: bool, serverTs: id,
  type: choice('task_created', 'link_generated', 'dispatched', 'link_viewed', 'reply_received',
    'reply_delivered', 'paused', 'resumed', 'cancelled', 'failed', 'late_reply', 'archived'),
}));
const lease = shape({
  tokenHash: hex, leaseUntil: id, connectionId: uuid, claimedAt: id,
}, ['tokenHash', 'leaseUntil', 'connectionId']);

type Components = typeof import('./contracts-components.js');

export function eventRegistry({ compactReport, learningReport, rubric }:
  Pick<Components, 'compactReport' | 'learningReport' | 'rubric'>) {
  const contextSnapshot = shape({
    questionRevisionId: id, questionId: id, questionType: id, stemMd: id, knowledgePoints: array(id),
    difficulty: nullable(integer), studentAnswerText: nullable(text), referenceAnswerMd: nullable(text),
    solutionMd: nullable(text), missingNote: nullable(choice('no_solution', 'no_reference_answer', 'neither')),
    promptSnapshotMd: id, materials: array(all({ title: id, contentMd: id })), rubric,
    purpose: choice('help', 'rubric_opinion'), capturedAt: id,
    recordRefs: array(all({ kind: materialKind, revision: integer, hash: nullable(hex) })),
  }, ['questionRevisionId', 'questionId', 'questionType', 'stemMd', 'knowledgePoints', 'difficulty',
    'studentAnswerText', 'referenceAnswerMd', 'solutionMd', 'missingNote', 'promptSnapshotMd', 'capturedAt']);
  const companion = shape({
    kind: literal('formal_ai_task'), schemaVersion: literal(1), mutationId: id, task, contextSnapshot, messages, facts,
    awaitingMaterialsUntil: nullable(text), internalMaterials: array(all({ ...material.properties, pngPath: id })),
    lease: nullable(lease), shareTickets: array(all({
      tokenHash: hex, expiresAt: id, context: contextSnapshot, studentQuestion: id, questionLabel: id,
    })),
    followups: array(all({ mutationId: id, question: id })),
  }, ['kind', 'schemaVersion', 'mutationId', 'task', 'contextSnapshot', 'messages', 'facts']);
  const synthesis = either(
    all({ stuckAt: text, errorCause: text, note: text }),
    all({ stuckAt: text, errorCause: text, noteText: text }),
    all({ text, stuckAt: nullable(text), errorCause: nullable(text), noteBody: nullable(text) }),
    all({ noteId: text, phase: choice('scratch', 'correction', 'supplement'), revision: integer,
      sealedAt: nullable(text), stuckAt: nullable(text), errorCause: nullable(text) }),
    learningReport,
  );
  const common = event('Event', plain, either(plain, legacyFlow));
  return {
    Event: { versions: {
      0: { immutable: all({}), redactable: either(plain, submitted, reviewed, legacyFlow) },
      ...common.versions,
    } },
    Attempt: event('Attempt', attempt),
    ObserveAid: event('ObserveAid', either(hint, companion, task, studentTask, socratic, studentChat, compactReport, all({
      observationType: choice('reveal', 'hint', 'scaffold_used', 'timer_span', 'deadline_extended', 'deadline_expired'),
    }))),
    Govern: event('Govern', either(governV1, frozenDraft, extension), governV1),
    'Govern.VerdictRevoked': teacherGovernance('Govern.VerdictRevoked', {}, 1),
    'Govern.Errata': teacherGovernance('Govern.Errata', { revision }, 0),
    Evaluate: event('Evaluate', evaluation),
    EvaluateSelf: event('EvaluateSelf', selfEvaluation),
    Synthesize: event('Synthesize', synthesis),
    Calibrate: event('Calibrate', calibration),
    Consume: event('Consume', either(lectureEvent, trail)),
    'Govern.RunReleased': event('Govern.RunReleased', released),
    'Govern.RunUnpublished': event('Govern.RunUnpublished', unpublished),
  } as const;
}

// 只解释本包用到的 JSON Schema 子集，新增声明形态时未覆盖的分支类型为 never。
type Fields<P, R> = {
  readonly [K in keyof P as K extends R ? K : never]: Decoded<P[K]>;
} & {
  readonly [K in keyof P as K extends R ? never : K]?: Decoded<P[K]>;
};
type Decoded<S> =
  S extends { const: infer C } ? C :
  S extends { enum: readonly (infer E)[] } ? E :
  S extends { anyOf: readonly (infer U)[] } ? Decoded<U> :
  S extends { type: 'array', items: infer I } ? readonly Decoded<I>[] :
  S extends { type: 'object', properties: infer P, required: readonly (infer R)[] } ? Fields<P, R> :
  S extends { type: 'object', additionalProperties: infer V } ? Readonly<Record<string, Decoded<V>>> :
  S extends { type: 'string' } ? string :
  S extends { type: 'integer' | 'number' } ? number :
  S extends { type: 'boolean' } ? boolean :
  S extends { type: 'null' } ? null : never;

type Registry = ReturnType<typeof eventRegistry>;
type Current = Registry[keyof Registry]['versions'][2];
type StoredSkeleton = Decoded<Current['immutable']>;
type Exposure = Decoded<typeof envelope>;
export type ImmutableCausalSkeleton = Readonly<{
  schemaVersion: StoredSkeleton['schemaVersion'];
  seq: number;
  eventId: string;
  lockId: string;
  revision: StoredSkeleton['revision'] | null;
  spaceId: StoredSkeleton['spaceId'] | null;
  actorRole: Decoded<typeof role> | null;
  conceptIds: readonly string[];
  occurredAt: number;
  recordedAt: number;
  bp: number | null;
  kind: StoredSkeleton['kind'];
  slot: StoredSkeleton['slot'];
  errataEpoch: StoredSkeleton['errataEpoch'] | null;
  graderId: StoredSkeleton['graderId'];
  ruleVersion: StoredSkeleton['ruleVersion'];
  parentSeqs: StoredSkeleton['parentSeqs'] | null;
  envelope: (Decoded<typeof site> & {
    readonly authorityWeight: Exposure['authorityWeight'] | null;
    readonly outputForm: Exposure['outputForm'] | null;
    readonly studentFlag: Exposure['studentFlag'];
  }) | null;
}>;
export type RedactablePayload = Decoded<Current['redactable']> | null;
export type FieldRegistry = Readonly<{
  version: 2;
  immutable: typeof immutable;
  redactable: typeof redactable;
  events: Registry;
  components: Components['components'];
}>;

export type ArtifactRef = Decoded<typeof artifact> & {
  readonly artifactId: ArtifactId;
  readonly contentHash: VersionedDigest;
};
type DirectDelivery = Exclude<Decoded<typeof direct>, { kind: 'artifact_ref' }>
  | { readonly kind: 'artifact_ref', readonly ref: ArtifactRef };
type Reuse = Extract<Decoded<typeof deliveryEntries.items.properties.payload>, { kind: 'reuse_delivery' }>;
export type SlotDeliveryEntry = Readonly<{
  slotId: SlotId;
  payload: DirectDelivery | (Reuse & {
    readonly sourceRunId?: RunId;
    readonly sourceDeliveryId: DeliveryId;
    readonly sourceSlotId: SlotId;
    readonly frozenPayload?: DirectDelivery;
  });
  amendsDeliveryId?: DeliveryId;
}>;
