import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fromBufferPromise } from 'yauzl';
import { chromium, items, lecture, loopback, practice, question, upload } from './fixtures/pr229-b-loopback.mjs';

const library = '/api/teacher/library';
const lectureApi = id => '/api/teacher/lectures/' + id;
const unitApi = id => '/api/teacher/units/' + id;
const questionApi = id => '/api/teacher/questions/' + id;
const handouts = async (teacher, query = '') => (await teacher.data(library + '/lectures' + query)).lectures;
const units = async (teacher, query = '') => (await teacher.data(library + '/units' + query)).units;
const folders = async teacher => (await teacher.data(library + '/folders')).folders;
const getById = (rows, id) => rows.find(row => row.id === id);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('#234 catalog persists filters, counts, receipts and references within the owner namespace', async t => {
  const app = await loopback(t);
  const teacher = await app.teacher('b_catalog_owner');
  const stranger = await app.teacher('b_catalog_other');
  const student = await app.student(teacher);
  const f1 = await teacher.data(library + '/folders', 'POST', { name: '编目第一' });
  await app.tick();
  const f2 = await teacher.data(library + '/folders', 'POST', { name: '编目第二' });
  const foreign = await stranger.data(library + '/folders', 'POST', { name: '外部归类' });
  const a = (await upload(teacher, practice('catalog_inside', '库内题'), f1.id)).unitId;
  const b = (await upload(teacher, practice('catalog_outside', '库外题'))).unitId;
  const la = (await upload(teacher, lecture('编目甲讲义', '保留正文'), f1.id)).lectures[0].id;
  const lb = (await upload(teacher, lecture('编目乙讲义', '未分类正文'))).lectures[0].id;
  const foreignUnit = (await upload(stranger, practice('catalog_foreign', '别人的题'))).unitId;
  const course = await teacher.data('/api/teacher/courses', 'POST', { name: '编目引用课程' });
  await teacher.data(`/api/teacher/courses/${course.id}/members`, 'POST', { studentIds: [student.id] });
  const added = await items(teacher, course.id, [{ kind: 'lecture', refId: la }, { kind: 'unit', refId: a }]);
  const readLecture = () => student.data('/api/student/lectures/' + la);
  assert.match((await readLecture()).markdown, /保留正文/);
  assert.deepEqual((await folders(teacher)).map(row => [row.lectureCount, row.unitCount]), [[1, 1], [0, 0]]);
  assert.deepEqual((await handouts(teacher, '?folderId=' + f1.id)).map(row => row.id), [la]);
  assert.deepEqual((await handouts(teacher, '?folderId=none')).map(row => row.id), [lb]);
  assert.deepEqual((await handouts(teacher, '?q=' + encodeURIComponent('乙讲义'))).map(row => row.id), [lb]);
  assert.deepEqual((await units(teacher, '?q=CATALOG_OUTSIDE')).map(row => row.id), [b]);
  assert.equal((await units(teacher)).length, 2);
  assert.equal((await handouts(teacher)).length, 2);
  assert.equal(getById(await handouts(teacher), la).courseCount, 1);
  assert.deepEqual((await teacher.data('/api/teacher/content')).courses.map(row => row.id), [course.id]);
  assert.deepEqual((await teacher.data(lectureApi(la) + '/usage')).courses, [{ id: course.id, name: course.name, visible: true }]);
  await teacher.data('/api/teacher/course-items/' + added.added[0].id, 'PATCH', { visible: false });
  assert.equal((await teacher.data(lectureApi(la) + '/usage')).courses[0].visible, false);
  await teacher.data('/api/teacher/course-items/' + added.added[0].id, 'PATCH', { visible: true });

  const batch = (kind, ids, folderId) => teacher.data(library + '/batch', 'POST', { kind, ids, folderId, action: 'move' });
  assert.equal((await teacher.raw(library + '/batch', 'POST', { kind: 'unit', ids: [a], folderId: foreign.id, action: 'move' })).status, 404);
  assert.equal((await stranger.raw(unitApi(a) + '/usage')).status, 404);
  assert.equal((await student.raw(lectureApi(la), 'DELETE')).status, 401);
  assert.deepEqual((await batch('unit', [a, foreignUnit], f2.id)).results.map(x => x.ok), [true, false]);
  assert.deepEqual((await batch('lecture', [la], f2.id)).results, [{ id: la, ok: true }]);
  assert.equal(getById(await units(stranger), foreignUnit).folderId, null);
  assert.equal(getById(await units(teacher), b).folderId, null);
  assert.equal(getById(await handouts(teacher), lb).folderId, null);
  await teacher.data(library + '/folders/reorder', 'POST', { ids: [f2.id, f1.id] });
  await app.tick();
  const renamed = await teacher.data(library + '/folders/' + f1.id, 'PATCH', { name: '编目改名' });
  assert.deepEqual(renamed, { ...f1, name: '编目改名', order: 1 });
  assert.deepEqual(getById(await folders(teacher), f1.id), renamed);

  for (const [id, path, list] of [[a, unitApi(a), units], [la, lectureApi(la), handouts]]) {
    assert.equal((await teacher.raw(path + '/purge', 'DELETE')).status, 409);
    await teacher.data(path, 'DELETE');
    assert.equal(getById(await list(teacher), id), undefined);
    assert.equal(getById(await list(teacher, '?deleted=1'), id).folderId, f2.id);
    await teacher.data(path + '/restore', 'POST');
    assert.equal(getById(await list(teacher, '?deleted=1'), id), undefined);
    assert.equal(getById(await list(teacher), id).folderId, f2.id);
  }
  assert.deepEqual(await teacher.data(library + '/folders/' + f2.id, 'DELETE'), { movedUnits: 1, movedLectures: 1 });
  assert.notEqual(await app.restart(), app.pid);
  assert.equal(getById(await units(teacher, '?folderId=none'), a).folderId, null);
  assert.equal(getById(await handouts(teacher, '?folderId=none'), la).folderId, null);
  assert.equal(getById(await folders(teacher), f2.id), undefined);
  assert.deepEqual(getById(await folders(teacher), f1.id), renamed);
  assert.match((await readLecture()).markdown, /保留正文/);
  assert.equal((await teacher.data(unitApi(a) + '/usage')).courses[0].id, course.id);
  if (chromium) app.browser({ action: 'library', cookie: teacher.cookie });
});

test('#235 authoring revisions keep frozen answers, and both real teaching packs re-import with media', async t => {
  const source = await loopback(t);
  const target = await loopback(t);
  const teacher = await source.teacher('b_author_owner');
  const outside = await source.teacher('b_author_other');
  const destination = await target.teacher('b_author_reimport');
  const student = await source.student(teacher);
  const mc = await source.mcp(teacher);
  const media = await mc.callTool({ name: 'upload_image', arguments: { dataBase64: PNG.toString('base64'), filename: 'fixture.png' } });
  assert.equal(media.isError, undefined);
  await mc.close();
  const src = media.structuredContent.src;
  const img = `::image{src="${src}" alt="合成插图"}`;
  const unit = (await upload(teacher, practice('author_scope', `甲题原文\n\n${img}`, '乙题原文'))).unitId;
  const la = (await upload(teacher, lecture('讲义初稿', `最初的内容。\n\n${img}`))).lectures[0].id;
  const course = await teacher.data('/api/teacher/courses', 'POST', { name: '作者课程' });
  const cr = '/api/teacher/courses/' + course.id;
  await teacher.data(cr + '/members', 'POST', { studentIds: [student.id] });
  await items(teacher, course.id, [{ kind: 'unit', refId: unit }, { kind: 'lecture', refId: la }]);
  const base = `/api/student/courses/${course.id}/units/${unit}`;
  const frozen = await student.data(base + '/attempt', 'POST', {});
  const bootstrap = id => student.data('/api/kernel/runs/' + id + '/bootstrap');
  const before = await bootstrap(frozen.runId);
  for (const node of before.spec.nodes) {
    await student.data('/api/kernel/runs/' + frozen.runId + '/commands', 'POST', {
      kind: 'submit_delivery', operationId: randomUUID(), runId: frozen.runId, nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
    });
  }
  await student.data(base + '/submit', 'POST', { runId: frozen.runId });
  const frozenBytes = JSON.stringify((await bootstrap(frozen.runId)).publicItems);
  const [first, second] = getById(await units(teacher), unit).questions;
  const untouched = await teacher.data(questionApi(second.id));
  assert.match((await teacher.data(questionApi(first.id))).sourceMd, /甲题原文/);
  assert.equal((await outside.raw(questionApi(first.id))).status, 404);
  assert.equal((await student.raw(lectureApi(la))).status, 401);
  assert.equal((await teacher.raw(questionApi(first.id), 'PUT', { sourceMd: question('wrong_id', '试图换 ID') })).status, 422);
  const patch = await teacher.data(questionApi(first.id), 'PUT', { sourceMd: question(first.id, `甲题修订\n\n${img}`) });
  assert.equal(patch.id, first.id);
  assert.equal(patch.version, first.version + 1);
  assert.match((await teacher.data(questionApi(first.id))).sourceMd, /甲题修订/);
  assert.deepEqual(await teacher.data(questionApi(second.id)), untouched);
  await teacher.data('/api/teacher/reorder', 'POST', { kind: 'question', ids: [second.id, first.id] });
  assert.deepEqual(getById(await units(teacher), unit).questions.map(x => x.id), [second.id, first.id]);
  assert.deepEqual((await teacher.data(unitApi(unit), 'PATCH', { topic: '新主题' })).topic, '新主题');
  await teacher.data(lectureApi(la), 'PUT', { markdown: `# 讲义修订\n\n保存后的内容。\n\n${img}` });
  assert.match((await teacher.data(lectureApi(la))).markdown, /保存后的内容/);
  assert.equal((await teacher.data(lectureApi(la) + '/usage')).courses[0].id, course.id);
  assert.match((await student.data('/api/student/lectures/' + la)).markdown, /保存后的内容/);
  const lesson = (await upload(teacher, practice('author_lesson', '题块含教师答案').replace('kind: practice', 'kind: lesson')
    .replace('::::question', '# 含题讲练\n\n课堂公开内容\n\n::::question'))).lectures[0].id;
  await items(teacher, course.id, [{ kind: 'lecture', refId: lesson }]);
  const publicLesson = await student.data('/api/student/lectures/' + lesson);
  assert.doesNotMatch(JSON.stringify(publicLesson), /::::question|- \[x\]/);
  assert.match((await teacher.data(lectureApi(lesson))).markdown, /::::question/);

  const importClient = await target.mcp(destination);
  for (const [path, expected] of [[unitApi(unit), '甲题修订'], [lectureApi(la), '保存后的内容']]) {
    const text = await teacher.raw(path + '/export.md');
    assert.equal(text.status, 200);
    const rawMarkdown = await text.text();
    assert.match(rawMarkdown, new RegExp(expected));
    const zipRes = await teacher.raw(path + '/export-pack.zip');
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zip = Buffer.from(await zipRes.arrayBuffer());
    const archive = await fromBufferPromise(zip, { lazyEntries: true, validateEntrySizes: true });
    const entries = new Map();
    for await (const entry of archive.eachEntry()) {
      const stream = await archive.openReadStreamPromise(entry);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      entries.set(entry.fileName, Buffer.concat(chunks));
    }
    assert.equal(entries.get('content.md').toString(), rawMarkdown);
    assert(JSON.parse(entries.get('capabilities-snapshot.json').toString()));
    assert.deepEqual(entries.get(src), PNG);
    for (const mode of ['preview', 'commit']) {
      const report = await importClient.callTool({ name: 'import_zip', arguments: { mode, dataBase64: zip.toString('base64') } });
      assert.notEqual(report.isError, true, JSON.stringify(report));
      assert.equal(report.structuredContent.files.length, 1);
    }
  }
  await importClient.close();
  const [imported] = await units(destination);
  assert.equal(imported.topic, '新主题');
  assert.deepEqual(imported.questions.map(row => row.id), [second.id, first.id]);
  assert.match((await destination.data(questionApi(first.id))).sourceMd, new RegExp(src));
  const [importedLecture] = await handouts(destination);
  const detail = await destination.data(lectureApi(importedLecture.id));
  assert.match(detail.markdown, /保存后的内容/);
  assert(detail.markdown.includes(src));
  const image = await destination.raw('/' + src);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
  if (chromium) target.browser({ action: 'authoring', cookie: destination.cookie, questionId: first.id,
    revisedQuestion: question(first.id, '教师浏览器改题'), revisedLecture: '# 教师浏览器改讲义\n\n教师浏览器改正文。' });
  await teacher.data(questionApi(first.id), 'DELETE');
  assert.notEqual(await source.restart(), source.pid);
  assert.equal((await teacher.raw(questionApi(first.id))).status, 404);
  assert.deepEqual(getById(await units(teacher), unit).questions.map(row => row.id), [second.id]);
  assert.equal(getById(await units(teacher), unit).topic, '新主题');
  assert.equal(JSON.stringify((await bootstrap(frozen.runId)).publicItems), frozenBytes);
  const next = await student.data(base + '/redo', 'POST', { runId: frozen.runId });
  assert.equal((await bootstrap(next.runId)).spec.nodes.length, 1);
  assert.match((await teacher.data(lectureApi(la))).markdown, /保存后的内容/);
});

test('#233 mounted personal pages use one owned frozen run and never send the old reads', { skip: !chromium }, async t => {
  const app = await loopback(t);
  const invite = randomUUID();
  await app.admin.data('/api/admin/settings', 'PATCH', { personalInviteCode: invite });
  const owner = await app.personal('b_personal_owner', invite);
  const other = await app.personal('b_personal_other', invite);
  const unit = (await upload(owner.teacher, practice('personal_workspace', '本人工作台合成题'))).unitId;
  const emptyUnit = (await upload(owner.teacher, practice('personal_empty', '未打开的练习'))).unitId;
  async function personalCourse(title, resource) {
    const course = await owner.teacher.data('/api/teacher/courses', 'POST', { name: title });
    await owner.teacher.data(`/api/teacher/courses/${course.id}/members`, 'POST', { studentIds: [owner.pair.student.id] });
    await items(owner.teacher, course.id, [{ kind: 'unit', refId: resource }]);
    return course;
  }
  const course = await personalCourse('个人工作台课程', unit);
  const empty = await personalCourse('个人空白课程', emptyUnit);
  const args = { loginName: owner.loginName, password: owner.password, courseId: course.id, unitId: unit, unitLabel: 'personal_workspace' };
  const result = app.browser({ ...args, action: 'personal-start', emptyName: empty.name });
  const records = (await owner.student.data('/api/student/records')).records;
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.runId, result.runId);
  assert.equal(record.attemptId, result.attemptId);
  assert(record.submittedAt && record.answersReleased);
  assert.notEqual(await app.restart(), app.pid);
  const context = await owner.student.data('/api/student/attempts/' + record.attemptId + '/context');
  assert.equal(context.runId, record.runId);
  assert.equal((await other.student.raw('/api/student/attempts/' + record.attemptId + '/context')).status, 404);
  assert.equal((await other.student.raw('/api/kernel/runs/' + record.runId + '/bootstrap')).ok, false);
  app.browser({ ...args, action: 'personal-restart', attemptId: record.attemptId,
    other: { loginName: other.loginName, password: other.password } });
  assert.equal((await owner.student.data('/api/student/records')).records.length, 1);
  assert.equal((await other.student.data('/api/student/records')).records.length, 0);
});
