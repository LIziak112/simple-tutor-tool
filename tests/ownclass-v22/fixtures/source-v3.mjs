import { createHash, randomUUID } from 'node:crypto';
import { createV3TestServer } from '../../harness/in-process-v3-server.mjs';
import { createClassroom, createPersonal, enroll, sampleMarkdown as readFixtureText } from './source-v3-http.mjs';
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
    generator: ['source-v3.mjs', 'source-v3-http.mjs', 'source-v3-exam.mjs']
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

// 名册和课程引用同一张别名表，两个班同名也不能合并为一个学生。
function normalizeCourses(classes, personal, ink) {
  const aliases = new Map();
  const remember = (id, alias) => {
    if (id && !aliases.has(id)) aliases.set(id, alias);
  };
  for (const room of [...classes, personal]) {
    const owner = room.teacher.loginName;
    remember(room.teacher.id, owner + '/teacher');
    remember(room.bootstrap.namespaceId, owner + '/namespace');
    room.roster.forEach((student, i) => remember(student.id, owner + '/student/' + i));
    room.library.folders.forEach((folder, i) => remember(folder.id, owner + '/folder/' + i));
    room.library.lectures.forEach((doc, i) => remember(doc.id, owner + '/lecture/' + i));
    room.library.units.forEach((unit, i) => {
      remember(unit.id, owner + '/unit/' + i);
      remember(unit.specId, owner + '/spec/' + i);
      remember(unit.specVersion, owner + '/version/' + i);
    });
    remember(room.course.teacher.id, owner + '/course');
    room.course.teacher.items.forEach((item, i) => remember(item.id, owner + '/item/' + i));
    remember(room.spec.specId, owner + '/course-spec');
    remember(room.attempt.attemptId, owner + '/attempt');
    room.attempt.questions.forEach((row, i) => {
      remember(row.responseId, owner + '/response/' + i);
      if (row.ink) {
        remember(row.ink.inkId, owner + '/ink/' + i);
        remember(row.ink.documentUrl.split('/')[5], owner + '/artifact/' + i);
      }
    });
  }
  const resolve = value => aliases.get(value) ?? value;
  return JSON.parse(JSON.stringify({ classes, personal, ink }, (key, value) => {
    if (typeof value === 'string' && key === 'questionRevisionId') {
      return value.replace(/\d+\.\d+\.\d+$/, resolve);
    }
    if (typeof value === 'string' && (key === 'documentUrl' || key === 'pngUrl')) {
      return value.replace(/ink_[a-f0-9]+/g, id => encodeURIComponent(resolve(id)));
    }
    return resolve(value);
  }));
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

async function captureCourses() {
  const srv = createV3TestServer({ prefix: 'ownclass-v3-courses-', initialTime, useBlankTemplate: false });
  try {
    await srv.restart();
    const { a, b, self } = await seedCourseScenes(srv);
    await srv.restart();
    const classes = [await readCourse(a), await readCourse(b)];
    return normalizeCourses(classes, await readCourse(self), await readInk(a, classes[0].attempt));
  } finally {
    await srv.dispose();
  }
}

export async function captureV3Baseline() {
  const origin = provenance();
  const courses = await captureCourses();
  const exam = await captureExamScenes();
  return { provenance: origin, snapshot: { ...courses, exam } };
}
