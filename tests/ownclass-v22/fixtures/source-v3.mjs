import { createHash, randomUUID } from 'node:crypto';
import { createV3TestServer } from '../../harness/in-process-v3-server.mjs';
import { createClassroom, createPersonal, enroll, sampleMarkdown as readFixtureText } from './source-v3-http.mjs';
import { createReferences, normalizeInkUrls, requireReference } from './source-v3-ids.mjs';
import { captureExamScenes } from './source-v3-exam.mjs';

const practice = 'samples/v2/练习样例.md';
const lecture = 'samples/v2/讲义样例.md';
const ordering = 'samples/qm/valid-05-固定项排序.md';
const initialTime = '2026-12-10T09:00:00.000Z';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = path => ({ path, sha256: sha256(readFixtureText(path)) });

function provenance() {
  const source = 'tests/harness/in-process-v3-server.mjs';
  return {
    baseline: '6f0ccd0ddaa17cf8d3a337ab58d087722f150e34',
    v3: 'd8655f2eff4b322d7e663d9f9f852a7f3472c551',
    source,
    sourceSha256: fingerprint(source).sha256,
    generator: ['source-v3.mjs', 'source-v3-http.mjs', 'source-v3-exam.mjs', 'source-v3-ids.mjs']
      .map(file => fingerprint('tests/ownclass-v22/fixtures/' + file)),
    inputs: ['samples/qm/valid-04-七选五.md', ordering, practice, lecture].map(fingerprint),
    normalization: {
      text: 'UTF-8，CRLF 转 LF 后导入和计算 SHA-256',
      identities: '仅保留合成身份与业务属性。按同一批次原键一一替换随机标识，保留各读端间的引用关系。',
      order: '保留课程项、试题、作答和笔画顺序。讲义按导入顺序读取，试卷节点字典按原卷题序排列。',
    },
  };
}

const penStrokes = [{
  id: 'p01-ink-01', tool: 'pen', color: '#102030', weight: 6,
  points: [{ x: 12, y: 34, p: 0.5, t: 0 }, { x: 56, y: 78, p: 0.8, t: 25 }],
}];

const highlights = [{
  id: 'p01-mark-01', tool: 'highlighter', color: '#ffd966', weight: 8,
  points: [{ x: 81, y: 29, p: 0.4, t: 0 }, { x: 145, y: 31, p: 0.7, t: 18 }],
}];

async function submitPractice(student, unitPath, runId, withInk) {
  const runPath = `/api/kernel/runs/${runId}`;
  const { spec } = await student.data(runPath + '/bootstrap');
  const values = [
    'true', 'B', 'A,C', JSON.stringify({ kind: 'fill', values: ['4', '-7', '1/2'] }),
    '-3', '-3', '1.4', '第一步',
  ];
  for (const [index, { nodeId, slots }] of spec.nodes.entries()) {
    let payload = { kind: 'scalar', value: values[index] };
    if (withInk && nodeId === 'p4-q7') {
      await student.data(`/api/v3/annotations/${runId}/${nodeId}`, 'POST', {
        mutationId: randomUUID(), expectedRevision: 0,
        draft: { version: 1, baseWidth: 600, baseHeight: 400, strokes: highlights },
      });
      const ref = await student.data('/api/kernel/artifacts/freeze', 'POST', {
        driverKey: 'ownclass.ink@1.0.0', runId, nodeId,
        rawContent: { engine: 'atrament', logicalWidth: 1000, strokes: penStrokes },
      });
      payload = { kind: 'artifact_ref', ref };
    }
    await student.data(runPath + '/commands', 'POST', {
      kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: slots[0].slotId, payload }],
    });
  }
  await student.data(unitPath + '/submit', 'POST', { runId });
}

async function seedCourse(srv, accounts, { name, memberIds = [], fullCatalog = false, submission }) {
  const { teacher, student, studentId } = accounts;
  const folder = await teacher.data('/api/teacher/library/folders', 'POST', { name: name + '题库' });
  const upload = path => {
    srv.tick();
    return teacher.data('/api/teacher/import/commit', 'POST', {
      markdown: readFixtureText(path), folderId: folder.id,
    });
  };
  const work = await upload(practice);
  const items = [{ kind: 'unit', refId: work.unitId }];
  const studentIds = [studentId, ...memberIds];
  let lectures = [];
  if (fullCatalog) {
    const sort = await upload(ordering);
    lectures = (await upload(lecture)).lectures;
    items.unshift({ kind: 'lecture', refId: lectures[0].id });
    items.push({ kind: 'unit', refId: sort.unitId });
  }
  const course = await teacher.data('/api/teacher/courses', 'POST', { name });
  const route = `/api/teacher/courses/${course.id}`;
  await teacher.data(route + '/members', 'POST', { studentIds });
  const { added } = await teacher.data(route + '/items', 'POST', { items, visible: true });
  if (fullCatalog) await teacher.data('/api/teacher/course-items/' + added.at(-1).id, 'PATCH', { visible: false });

  const unitPath = `/api/student/courses/${course.id}/units/${work.unitId}`;
  const { runId, attemptId } = await student.data(unitPath + '/attempt', 'POST', {});
  srv.tick();
  if (submission !== 'draft') await submitPractice(student, unitPath, runId, submission === 'ink');
  return { ...accounts, courseId: course.id, runId, attemptId, lectures };
}

function studentIdentity({ id, displayName, loginName, accountKind }) {
  return { id, displayName, loginName, ...(accountKind === undefined ? {} : { accountKind }) };
}

async function readLibrary(teacher, lectures) {
  const { folders } = await teacher.data('/api/teacher/library/folders');
  const { units } = await teacher.data('/api/teacher/library/units');
  for (const unit of units) {
    for (const question of unit.questions) {
      const route = `/api/teacher/questions/${encodeURIComponent(question.id)}?unitId=${unit.id}`;
      question.detail = await teacher.data(route);
    }
  }
  const documents = [];
  for (const { id } of lectures) {
    documents.push(await teacher.data('/api/teacher/lectures/' + id));
  }
  return { folders, units, lectures: documents };
}

async function readCourse({ teacher, student, courseId, lectures, runId, attemptId, readPair }) {
  const pair = await readPair?.();
  const { students } = await teacher.data('/api/teacher/students');
  const route = '/api/teacher/courses/' + courseId;
  const { records } = await student.data('/api/student/records');
  const { spec, namespaceId, principalId, originErasureSeq } = await student.data(`/api/kernel/runs/${runId}/bootstrap`);
  const studentLecture = lectures.length
    ? await student.data(`/api/student/lectures/${lectures[0].id}?courseId=${courseId}`)
    : null;
  return {
    teacher: await teacher.data('/api/teacher/me'),
    student: studentIdentity(await student.data('/api/student/me')),
    ...(pair ? { pair: { teacher: pair.teacher, student: studentIdentity(pair.student) } } : {}),
    roster: students.map(row => ({
      ...studentIdentity(row), note: row.note, archived: row.archived, lastActivityAt: row.lastActivityAt,
      pendingCount: row.pendingCount, inProgressLessonCount: row.inProgressLessonCount,
    })),
    library: await readLibrary(teacher, lectures),
    course: {
      teacher: await teacher.data(route),
      student: await student.data('/api/student/courses/' + courseId),
      progress: await teacher.data(route + '/progress'),
      studentLecture,
    },
    bootstrap: { namespaceId, principalId, originErasureSeq },
    spec, records,
    attempt: await teacher.data('/api/teacher/attempts/' + attemptId),
  };
}

async function readInkFile(portal, { documentUrl, pngUrl, inkId }) {
  const { representation, generatedFromRevision } = await portal.data(documentUrl);
  const png = await portal.raw(pngUrl);
  if (!png.ok || png.headers.get('content-type') !== 'image/png') throw new Error('旧版笔迹 PNG 读取失败');
  const downloadedSha256 = sha256(new Uint8Array(await png.arrayBuffer()));
  return { inkId, ...representation, generatedFromRevision, downloadedSha256 };
}

async function readInk({ student, teacher }, attempt) {
  const { runId, attemptId, studentId, unitId, questions } = attempt;
  const { questionFacts } = await student.data(`/api/student/attempts/${attemptId}/context`);
  const question = questions.find(row => row.ink);
  const fact = questionFacts.find(row => row.ink);
  return {
    runId, attemptId, studentId, unitId, questionId: question.questionId, inkState: question.inkState,
    teacher: await readInkFile(teacher, question.ink),
    student: await readInkFile(student, fact.ink),
    annotation: await student.data(`/api/v3/annotations/${runId}/${question.questionId}`),
  };
}

function normalizeCatalog({ library, course, student, attempt }, define, link) {
  for (const [i, folder] of library.folders.entries()) folder.id = define('folder', folder.id, i);
  for (const [i, doc] of library.lectures.entries()) doc.id = define('lecture', doc.id, i);
  for (const [i, unit] of library.units.entries()) {
    unit.id = define('unit', unit.id, i);
    unit.specId = define('spec', unit.specId, i);
    unit.specVersion = define('version', unit.specVersion, i);
    unit.folderId = link('folder', unit.folderId, 'library.units.folderId');
    for (const { detail } of unit.questions) {
      detail.unitId = link('unit', detail.unitId, 'questions.detail.unitId', unit.id);
    }
  }

  attempt.unitId = link('unit', attempt.unitId, 'attempt.unitId');
  const { teacher, progress, studentLecture } = course;
  teacher.id = define('course', teacher.id);
  course.student.id = link('course', course.student.id, 'course.student.id', teacher.id);
  progress.courseId = link('course', progress.courseId, 'progress.courseId', teacher.id);
  for (const [i, item] of teacher.items.entries()) {
    item.id = define('item', item.id, i);
    item.refId = link(item.kind, item.refId, 'teacher.items.refId');
  }
  for (const item of course.student.items) {
    item.id = link('item', item.id, 'student.items.id');
    const source = teacher.items.find(row => row.id === item.id);
    item.refId = link(item.kind, item.refId, 'student.items.refId', source.refId);
  }
  if (studentLecture) {
    studentLecture.id = link('lecture', studentLecture.id, 'studentLecture.id');
    studentLecture.courseId = link('course', studentLecture.courseId, 'studentLecture.courseId', teacher.id);
  }
  for (const member of teacher.members) {
    member.studentId = link('student', member.studentId, 'teacher.members.studentId');
  }
  requireReference(teacher.members.length === progress.members.length, 'progress.members.studentId');
  for (const [i, member] of progress.members.entries()) {
    member.studentId = link('student', member.studentId, 'progress.members.studentId', teacher.members[i].studentId);
  }
  for (const unit of progress.units) {
    unit.unitId = link('unit', unit.unitId, 'progress.units.unitId');
  }
  for (const cell of progress.cells) {
    cell.studentId = link('student', cell.studentId, 'progress.cells.studentId', student.id);
    cell.unitId = link('unit', cell.unitId, 'progress.cells.unitId', attempt.unitId);
    for (const row of cell.history) {
      row.attemptId = link('attempt', row.attemptId, 'history.attemptId', attempt.attemptId);
    }
  }
}

function normalizeCourseAttempt({ student, library, records, attempt, spec }, define, link) {
  attempt.courseId = link('course', attempt.courseId, 'attempt.courseId');
  attempt.studentId = link('student', attempt.studentId, 'attempt.studentId', student.id);
  const unit = library.units.find(row => row.id === attempt.unitId);
  const rawVersion = spec.version;
  spec.specId = define('course-spec', spec.specId);
  spec.version = link('version', rawVersion, 'spec.version', unit.specVersion);
  for (const record of records) {
    requireReference(record.runId === attempt.runId, 'records.runId');
    record.courseId = link('course', record.courseId, 'records.courseId', attempt.courseId);
    record.unitId = link('unit', record.unitId, 'records.unitId', attempt.unitId);
    record.attemptId = link('attempt', record.attemptId, 'records.attemptId', attempt.attemptId);
  }
  requireReference(spec.nodes.length === attempt.questions.length, 'attempt.questions');
  for (const [i, row] of attempt.questions.entries()) {
    const node = spec.nodes[i];
    requireReference(row.questionId === node.nodeId, 'attempt.questions.questionId');
    const header = `${attempt.runId}:${node.nodeId}:${node.slots[0].itemRef.itemId}@`;
    requireReference(row.publicQuestion.questionRevisionId === header + rawVersion, 'publicQuestion.questionRevisionId');
    row.publicQuestion.questionRevisionId = header + spec.version;
    for (const { itemRef } of node.slots) {
      itemRef.version = link('version', itemRef.version, 'itemRef.version', spec.version);
    }
    row.unitId = link('unit', row.unitId, 'attempt.questions.unitId', attempt.unitId);
    if (row.responseId !== null) row.responseId = define('response', row.responseId, i);
    if (row.ink) {
      row.ink.inkId = define('ink', row.ink.inkId, i);
      normalizeInkUrls(row.ink, attempt.runId, row.questionId, row.questionId, id => define('artifact', id, i));
    }
  }
}

export function normalizeCourses(raw) {
  const result = structuredClone(raw);
  const { classes, personal, ink } = result;
  const ids = createReferences();
  for (const room of [...classes, personal]) {
    const { teacher, student, roster, pair, bootstrap, attempt } = room;
    const scope = kind => teacher.loginName + '/' + kind;
    const define = (kind, key, i) => ids.define(scope(kind), key, kind,
      i === undefined ? scope(kind) : `${scope(kind)}/${i}`);
    const link = (kind, key, field, expected) => ids.resolve(scope(kind), key, field, expected);
    teacher.id = define('teacher', teacher.id);
    bootstrap.namespaceId = define('namespace', bootstrap.namespaceId);
    for (const [i, member] of roster.entries()) member.id = define('student', member.id, i);
    student.id = link('student', student.id, 'student.id');
    bootstrap.principalId = link('student', bootstrap.principalId, 'bootstrap.principalId', student.id);
    if (pair) {
      pair.teacher.id = link('teacher', pair.teacher.id, 'pair.teacher.id', teacher.id);
      pair.student.id = link('student', pair.student.id, 'pair.student.id', student.id);
    }
    attempt.attemptId = define('attempt', attempt.attemptId);
    normalizeCatalog(room, define, link);
    normalizeCourseAttempt(room, define, link);
    if (attempt.runId === ink.runId) {
      const question = attempt.questions.find(row => row.questionId === ink.questionId);
      requireReference(question?.ink, 'ink.questionId');
      ink.attemptId = link('attempt', ink.attemptId, 'ink.attemptId', attempt.attemptId);
      ink.studentId = link('student', ink.studentId, 'ink.studentId', student.id);
      ink.unitId = link('unit', ink.unitId, 'ink.unitId', attempt.unitId);
      for (const doc of [ink.teacher, ink.student]) {
        doc.inkId = link('ink', doc.inkId, 'ink.inkId', question.ink.inkId);
      }
    }
  }
  requireReference(classes.some(room => room.attempt.runId === ink.runId), 'ink.runId');
  return result;
}

export async function seedCourseScenes(srv) {
  srv.move(initialTime);
  const first = await createClassroom(srv);
  srv.tick();
  const extra = await enroll(srv, first.teacher, '李华');
  const personal = await createPersonal(srv, first.teacher);
  const second = await createClassroom(srv, { loginName: 't_wang', setup: false });
  const a = await seedCourse(srv, first, {
    name: '一班数学', memberIds: [extra.studentId], fullCatalog: true, submission: 'ink',
  });
  const b = await seedCourse(srv, second, { name: '二班数学', submission: 'draft' });
  const self = await seedCourse(srv, personal, { name: '个人自学', submission: 'scalar' });
  return { a, b, self };
}

export async function captureRawCourses() {
  const srv = createV3TestServer({ prefix: 'ownclass-v3-courses-', initialTime, useBlankTemplate: false });
  try {
    await srv.restart();
    const { a, b, self } = await seedCourseScenes(srv);
    await srv.restart();
    const classes = [await readCourse(a), await readCourse(b)];
    return { classes, personal: await readCourse(self), ink: await readInk(a, classes[0].attempt) };
  } finally {
    await srv.dispose();
  }
}

export async function captureV3Baseline() {
  const origin = provenance();
  const courses = normalizeCourses(await captureRawCourses());
  const exam = await captureExamScenes();
  return { provenance: origin, snapshot: { ...courses, exam } };
}
