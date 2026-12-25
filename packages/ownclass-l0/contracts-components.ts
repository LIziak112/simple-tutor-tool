// 组件是磁盘上的原文形状。公开投影与受限原稿不能共享可选键。
function shape<const P extends object, const R extends readonly (keyof P)[]>(properties: P, required: R) {
  return { type: 'object', properties, required, additionalProperties: false } as const;
}

const literal = <const T extends string | number>(value: T) => ({ const: value } as const);
const choice = <const T extends readonly string[]>(...values: T) => ({ enum: values } as const);
const array = <const T>(items: T) => ({ type: 'array', items } as const);
const either = <const T extends readonly object[]>(...anyOf: T) => ({ anyOf } as const);
const nullable = <const T extends object>(value: T) => either(value, { type: 'null' });
const text = { type: 'string' } as const;
const id = { ...text, minLength: 1 } as const;
const bool = { type: 'boolean' } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const positive = { ...integer, minimum: 1 } as const;
const optionalId = nullable(id);
const label = shape({ text }, ['text']);
const nativeLabels = array(either(text, label));
const blankCount = positive;
const blocks = array(shape({ id: text, kind: text, md: text }, ['id', 'kind', 'md']));
const slotDef = {
  ...shape({ id, index: integer, kind: text, label: text, placeholder: text, inputMode: text }, []),
  minProperties: 1,
} as const;
const required = ['type', 'stemMd'] as const;
const publicFields = {
  stemMd: text, title: text, options: array(label), prompts: array(label), items: array(label),
  blankCount, blocks, slotDefs: array(slotDef), lifecycle: choice('incubating', 'active', 'deprecated'),
} as const;
const originalPublic = shape({
  type: choice('judge', 'choice', 'multi', 'fill', 'solve', 'apply', 'find-error', 'response',
    'matching', 'ordering', 'lecture', 'memo', 'course'),
  ...publicFields,
}, required);
const practiceBase = { type: literal('practice'), stemMd: text, title: text } as const;
const publicPractice = shape(practiceBase, ['type', 'stemMd']);

const manifestItem = shape({
  id, entityId: optionalId, parentId: optionalId, order: integer, weightBp: integer,
  publishAtMs: nullable(integer), visible: bool, itemType: id, title: text, createdAt: id,
}, ['id']);
const manifest = shape({ items: array(manifestItem) }, ['items']);

function rubricSchema<const T extends object>(item: T) {
  return shape({
    items: { ...array(item), minItems: 1, maxItems: 8 },
    levels: literal(4),
  }, ['items', 'levels']);
}
// 旧题和伴学快照保持原有量表，只有新版题目的分项允许带权重。
const rubricItem = shape({ id, title: id, desc: text }, ['id', 'title']);
export const rubric = rubricSchema(rubricItem);
const weightedRubric = rubricSchema(shape({
  ...rubricItem.properties, weightBp: { ...positive, maximum: 10000 },
}, rubricItem.required));
const materialRef = shape({ material: id, segs: id, slot: id, slots: id }, ['material']);
const materialFields = {
  id, title: text, contentMd: text, mediaPaths: array(id),
  anchors: array(shape({ id, order: integer }, ['id', 'order'])),
  slots: array(shape({ id, order: integer, slotKind: choice('text', 'choice', 'match') }, ['id', 'order', 'slotKind'])),
} as const;
const groupFields = {
  id, title: text, label: text, introMd: text, materialRefs: array(materialRef), questionIds: array(id),
} as const;
// 作者原文和干扰项标记只存在于受限稿。公开题面沿用原有的选填字段。
const publicQuestion = {
  ...publicFields, materialRefs: array(materialRef),
  materials: array(shape(materialFields, ['id', 'contentMd'])),
  groups: array(shape(groupFields, ['id', 'introMd'])),
} as const;
const option = shape({ id, text }, ['id', 'text']);
function matchingPool<const T extends object>(item: T) {
  return shape({ allowRepeat: bool, options: { ...array(item), minItems: 1 } }, ['options']);
}
const publicOrderingItem = shape({ id, text, fixedPosition: nullable(positive) }, ['id', 'text']);
const publicBody = either(
  shape({ ...publicFields, type: choice('lecture', 'memo', 'course') }, required),
  shape({ ...publicQuestion, type: choice('judge', 'choice', 'multi', 'fill', 'solve', 'apply', 'find-error') }, required),
  shape({ ...publicQuestion, type: literal('response'), wordMin: positive, wordMax: positive }, required),
  shape({ ...publicQuestion, type: literal('matching'), matchingOptions: matchingPool(option) }, required),
  shape({ ...publicQuestion, type: literal('ordering'), orderingItems: array(publicOrderingItem) }, required),
);
const matchingOptions = matchingPool(shape({ ...option.properties, distractor: bool }, option.required));
const orderingItem = shape({ ...publicOrderingItem.properties, distractor: bool }, publicOrderingItem.required);
const pairs = {
  type: 'object', propertyNames: { ...id, pattern: '^(?!(?:__proto__|constructor|prototype)$)' }, additionalProperties: id,
} as const;
const originalQuestionFields = {
  id, stemMd: text, title: text, hints: array(text), solutionMd: text, analysisMd: text, sourceMd: text,
  difficulty: { ...positive, maximum: 5 }, knowledge: array(id), idExplicit: bool,
  unitId: id, questionLocalId: id, order: integer, version: positive, updatedAt: id,
  materialRefs: array(materialRef), rubric,
} as const;
const questionFields = {
  ...originalQuestionFields, rubric: weightedRubric,
  materials: array(shape({ ...materialFields, sourceMd: text }, ['id', 'contentMd', 'sourceMd'])),
  groups: array(shape({ ...groupFields, sourceMd: text }, ['id', 'introMd', 'sourceMd'])),
} as const;
// 教师出卷的简写题由 /exam/submit 逐项判分，整组题目只入受限原稿。
const choiceToken = either(integer, { ...text, pattern: '^\\s*[A-Za-z]\\s*$' });
const answerKeys = ['kind', 'stemMd', 'answer'] as const;
const practiceQuestion = either(
  shape({ kind: literal('choice'), stemMd: text, answer: choiceToken }, answerKeys),
  shape({ kind: literal('multi'), stemMd: text, answer: { ...array(choiceToken), minItems: 1 } }, answerKeys),
  shape({ kind: literal('judge'), stemMd: text, answer: bool }, answerKeys),
  shape({ kind: literal('numeric'), stemMd: text, answer: { type: 'number' },
    tolerance: { type: 'number', minimum: 0 } }, answerKeys),
);
const practice = shape({ ...practiceBase, questions: { ...array(practiceQuestion), minItems: 1 } },
  ['type', 'stemMd', 'questions']);
function questionSchema<const T extends typeof originalQuestionFields>(questionBase: T) {
  return either(
    shape({ ...questionBase, type: literal('judge'),
      answers: shape({ kind: literal('judge'), value: bool }, ['kind', 'value']) }, required),
    shape({ ...questionBase, type: literal('choice'), options: nativeLabels,
      answers: shape({ kind: literal('choice'), index: integer }, ['kind', 'index']) }, required),
    shape({ ...questionBase, type: literal('multi'), options: nativeLabels,
      answers: shape({ kind: literal('multi'), indexes: { ...array(integer), minItems: 1 } }, ['kind', 'indexes']) }, required),
    shape({ ...questionBase, type: literal('fill'), blankCount,
      answers: shape({ kind: literal('fill'), blanks: array(array(id)) }, ['kind', 'blanks']) }, required),
    shape({ ...questionBase, type: choice('solve', 'apply', 'find-error'),
      answers: shape({ kind: literal('final'), answer: text }, ['kind', 'answer']) }, required),
    shape({ ...questionBase, type: literal('response'), wordMin: positive, wordMax: positive,
      answers: shape({ kind: literal('response'), referenceMd: id, variantsMd: array(id) }, ['kind', 'referenceMd']) }, required),
    shape({ ...questionBase, type: literal('matching'), prompts: nativeLabels, options: nativeLabels, matchingOptions,
      answers: shape({ kind: literal('matching'), pairs: either(array(integer), pairs) }, ['kind', 'pairs']) }, required),
    shape({ ...questionBase, type: literal('ordering'), items: nativeLabels, orderingItems: array(orderingItem),
      answers: either(
        shape({ kind: literal('ordering'), sequence: { ...array(id), minItems: 1 } }, ['kind', 'sequence']),
        shape({ kind: literal('ordering'), order: array(integer) }, ['kind', 'order']),
      ) }, required),
  );
}

export const compactReport = shape({ title: text, markdown: text }, ['title', 'markdown']);
export const learningReport = either(
  compactReport,
  shape({ kind: literal('learning-report-v1'), state: literal('deleted') }, ['kind', 'state']),
  shape({
    kind: literal('learning-report-v1'), state: literal('published'), author: id,
    report: shape({ id, studentId: id, title: id, source: choice('mcp', 'manual'), createdAt: id, markdown: text },
      ['id', 'studentId', 'title', 'source', 'createdAt', 'markdown']),
  }, ['kind', 'state', 'author', 'report']),
);
const lectureBase = { type: literal('lecture'), title: text, stemMd: text } as const;
const unit = {
  ...lectureBase, fullUnitMarkdown: text, topic: nullable(text), folderId: optionalId,
  lectureId: optionalId, updatedAt: id, manifest,
};
const unitAsQuestion = { ...unit, id, unitId: id };
function lectureSchema<const T extends object>(question: T) {
  const paperQuestions = array(either(
    question,
    shape({ type: literal('short'), stemMd: text, difficulty: positive, knowledge: array(id) },
      ['type', 'stemMd', 'difficulty', 'knowledge']),
    // 个人练习没有找到题目时，旧入口会把当前单元作为唯一一题。
    shape(unitAsQuestion, ['type', 'stemMd', 'id', 'unitId', 'fullUnitMarkdown']),
    shape(unitAsQuestion, ['type', 'stemMd', 'id', 'unitId', 'manifest']),
  ));
  return either(
    shape({ ...lectureBase, teacherNotes: text }, ['type', 'stemMd', 'teacherNotes']),
    shape({ ...lectureBase, blocks, fullMarkdown: text, topic: nullable(text), folderId: optionalId,
      kind: choice('lecture', 'lesson'), updatedAt: id }, required),
    shape(unit, required),
    shape({ ...lectureBase, rawSharedMarkdown: text, filename: id, sharedKind: choice('lecture', 'lesson', 'practice'),
      publisher: id, publisherPrincipalId: id, questionCount: integer, publishedAt: id, sizeBytes: integer },
    ['type', 'stemMd', 'rawSharedMarkdown']),
    shape({ ...lectureBase, questions: paperQuestions, unitIds: array(id), manifest }, ['type', 'stemMd', 'questions']),
    shape({ ...lectureBase, teacherAttachmentMediaKey: id }, ['type', 'stemMd', 'teacherAttachmentMediaKey']),
    shape({ ...lectureBase, reportPayload: learningReport }, ['type', 'stemMd', 'reportPayload']),
  );
}
const course = shape({
  type: literal('course'), stemMd: text, title: text, description: nullable(text), examType: optionalId,
  reviewTemplateId: optionalId, order: integer, memberIds: array(id), createdAt: id,
  archivedAt: nullable(id), manifest, teacherNotes: text,
}, required);

const anchor = either(
  shape({ kind: literal('none') }, ['kind']),
  shape({ kind: literal('question'), attemptId: id, questionId: id, label: id },
    ['kind', 'attemptId', 'questionId', 'label']),
  shape({ kind: literal('lecture'), lectureId: id, sectionId: optionalId, label: id },
    ['kind', 'lectureId', 'sectionId', 'label']),
);
const context = nullable(shape({
  schemaVersion: literal(1),
  content: shape({
    courseId: optionalId, unitId: optionalId, lectureId: optionalId, sectionId: optionalId, questionId: optionalId,
    titles: shape({ course: nullable(text), unit: nullable(text), lecture: nullable(text) }, ['course', 'unit', 'lecture']),
  }, ['courseId', 'unitId', 'lectureId', 'sectionId', 'questionId', 'titles']),
  session: nullable(shape({
    attemptId: id, questionRevisionId: id, questionNo: positive, questionCount: positive, settlementSeq: nullable(positive),
  }, ['attemptId', 'questionRevisionId', 'questionNo', 'questionCount', 'settlementSeq'])),
  view: nullable(shape({
    surface: choice('attempt', 'result', 'lesson', 'lecture', 'other'), layout: nullable(text), viewId: id,
  }, ['surface', 'layout', 'viewId'])),
  deviceId: optionalId,
}, ['schemaVersion', 'content', 'session', 'view', 'deviceId']));
const voiceFormats = ['webm', 'mp4', 'm4a', 'ogg', 'wav', 'mp3'] as const;
const mediaDigest = { ...text, pattern: '^[0-9a-f]{64}$' } as const;
const mediaFields = {
  format: choice(...voiceFormats, 'png', 'jpg', 'webp', 'gif'),
  bytes: positive, durationSec: nullable(integer),
} as const;
const memoBase = { type: literal('memo'), stemMd: text, title: text } as const;
const memoFields = {
  seq: positive, clientId: id, anchor, tags: array(text), source: choice('self', 'agent'),
  device: choice('phone', 'tablet', 'desktop', 'agent', 'other'), deviceId: optionalId,
  context, recordedAt: id,
} as const;
const memoContent = {
  createdAt: id, mediaKey: optionalId, media: nullable(shape(mediaFields, ['format', 'bytes', 'durationSec'])),
} as const;
// 旧语音记录以毫秒保留原时长，没有字节数和秒数字段。
const legacyVoiceMeta = shape({
  tags: array(text),
  memoMedia: shape({
    kind: literal('voice'), sha256: mediaDigest, format: choice(...voiceFormats),
    durationMs: { ...integer, maximum: 600_000 },
  }, ['kind', 'sha256', 'format', 'durationMs']),
}, ['tags', 'memoMedia']);
const memoMeta = nullable(either(legacyVoiceMeta, shape({
  ...memoFields, parentMemoSeq: nullable(positive), sourceUnavailable: bool,
  memoMedia: shape({ ...mediaFields, kind: choice('voice', 'image', 'ink'),
    sha256: mediaDigest }, ['kind', 'sha256', 'format', 'bytes', 'durationSec']),
}, ['tags'])));
function postedMemo<const K extends object, const C extends object>(kind: K, content: C) {
  const body = { ...memoBase, ...memoContent, kind, content };
  return either(
    shape({ ...body, ...memoFields }, ['type', 'stemMd', 'kind', 'seq', 'content']),
    shape({ ...body, seq: positive, studentId: id, originMemoId: id, tags: array(text),
      sourceLabel: nullable(text) }, ['type', 'stemMd', 'kind', 'content', 'studentId', 'originMemoId']),
  );
}
const memo = either(
  shape({ ...memoBase, answerKey: text, rubricNote: text }, required),
  postedMemo(literal('text'), text),
  postedMemo(choice('voice', 'image', 'ink'), nullable(text)),
  shape({ ...memoBase, tags: array(text), memoMeta, memoArtifactKeys: array(id),
    anchoredRunId: optionalId, anchoredNodeId: optionalId }, ['type', 'stemMd', 'tags', 'memoMeta', 'memoArtifactKeys']),
);

function restrictedSchema<const T extends typeof originalQuestionFields>(fields: T) {
  const question = questionSchema(fields);
  return either(question, practice, lectureSchema(question), course, memo);
}

function component<const O extends object, const C extends object>(original: O, current: C) {
  return { versions: { 0: { body: original }, 2: { body: current } } } as const;
}

export const components = {
  public: component(either(originalPublic, publicPractice), either(publicBody, publicPractice)),
  restricted: component(restrictedSchema(originalQuestionFields), restrictedSchema(questionFields)),
  manifest: component(manifest, manifest),
} as const;
