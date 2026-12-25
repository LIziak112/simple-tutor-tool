import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSlots } from '../../packages/ownclass-l1/assets.mjs';
import { practice } from './fixtures/p06-corpus.mjs';
import { classroom, personal, source, space, student, teacher } from './fixtures/p06-server.mjs';
import { checkPublic, sha256 } from './fixtures/p06-storage.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const key = sha256(png);
const src = 'blobs/media/' + key + '.png';
const image = '::image{src="' + src + '" alt="数轴图"}';
const explanation = '私有解析甲，较小的数在左边。';
const statement = '零下三度比零下一度高。[[错误]]';

async function publish(t, inStem, keepSource) {
  const room = await classroom(t, { withStudy: true });
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'number-line.png');
  const upload = await room.json(personal, '/portal/upload-media', form);
  assert.deepEqual(upload.data.data, { src, bytes: 68 });
  const position = inStem ? statement : explanation;
  const markdown = practice.replace(position, position + '\n\n' + image);
  const { id, restricted: descriptor } = compileSlots(markdown).find(q => q.id === 'q-judge');
  assert.equal(descriptor.solutionMd, inStem ? explanation : explanation + '\n\n' + image);
  assert.equal(descriptor.stemMd, inStem ? statement + '\n\n' + image : statement);
  assert.ok(descriptor.sourceMd.includes(image));
  if (!keepSource) delete descriptor.sourceMd;
  const entityId = 'weather';
  const lockId = 'lock_weather';
  const cohortId = 'cohort_weather';
  const paper = {
    type: 'lecture', stemMd: '书房练习',
    manifest: { items: [{ id: 'part_0', entityId: id, order: 0, weightBp: 10000 }] },
  };
  await room.json(personal, '/teacher/author', { entities: [{ id, descriptor }, { id: entityId, descriptor: paper }] });
  const { data } = await room.json(teacher, '/teacher/author', {
    locks: [{ lockId, entityId, weights: [10000], sourceSpace: source }],
    cohorts: [{ cohortId, lockId, entityId, policy: { disclosure: 'on_cohort_release' } }],
    runs: [{ runId: 'run_weather', studentId: student, entityId, cohortId, lockId, kinds: ['auto'] }],
  });
  assert.deepEqual(data.createdRuns, ['run_weather']);
  return room;
}

function registrations(room, owner) {
  return room.reader.prepare(`SELECT visibility_slot,sha256,size_bytes FROM media_public_assets
    WHERE space_id=? AND media_key=? ORDER BY asset_id`).all(owner, key);
}

async function readImage(room, role, path) {
  const response = await room.request(role, path);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (response.status === 200) {
    assert.deepEqual(bytes, png);
    return bytes.length;
  }
  assert.ok([403, 404].includes(response.status), role + ' ' + path + ' 返回 ' + response.status);
  assert.equal(bytes.includes(png), false);
  assert.doesNotMatch(response.headers.get('content-type') ?? '', /^image\//i);
  return null;
}

async function readPaper(room, inStem) {
  const learner = await room.bootstrap(student, 'run_weather');
  const grader = await room.bootstrap(teacher, 'run_weather');
  const snapshot = await room.json(student, '/portal/snapshot', {});
  const course = await room.json(student, '/portal/query', { op: 'student.courseAttachments', params: {} });
  const staff = await room.json(teacher, '/portal/snapshot', {});
  checkPublic(learner.raw);
  checkPublic(snapshot.raw);
  assert.ok(snapshot.data.runs.some(run => run.runId === 'run_weather'));
  if (!inStem) assert.deepEqual(course.data.data.attachments, []);
  assert.equal(learner.publicItems[0].publicPayload.id, 'q-judge');
  const stem = '零下三度比零下一度高。[[]]' + (inStem ? '\n\n' + image : '');
  for (const view of [learner, grader]) assert.equal(view.publicItems[0].publicPayload.stemMd, stem);
  const assets = grader.initialView.nodes[grader.spec.nodes[0].nodeId].feedback.assets;
  assert.deepEqual(assets.referenceAnswer, { kind: 'judge', value: false });
  assert.equal(assets.solutionMd, inStem ? explanation : explanation + '\n\n' + image);
  const media = staff.data.attachments.find(a => a.mediaKey === key);
  assert.ok(media, '教师应能从班级读取已发试卷的图片');
  const registered = registrations(room, space);
  for (const row of registered) assert.deepEqual([row.sha256, row.size_bytes], [key, 68]);

  async function files(role) {
    return {
      image: await readImage(room, role, '/' + src),
      media: await readImage(room, role, '/media_public/' + key),
      attachment: await readImage(room, role, '/api/' + role + '/attachments/' + encodeURIComponent(media.id) + '/file'),
    };
  }
  return {
    registrations: [...new Set(registered.map(row => row.visibility_slot))],
    teacherVisibility: media.visibilitySlot,
    studentPaper: learner.raw.includes(key),
    studentSnapshot: snapshot.raw.includes(key),
    studentList: snapshot.data.attachments.some(a => a.mediaKey === key),
    teacherFiles: await files(teacher),
    studentFiles: await files(student),
  };
}

for (const [name, inStem, keepSource] of [
  ['原稿与解析均含图，学生不能读取解析图', false, true],
  ['仅解析字段含图，学生不能读取解析图', false, false],
  ['同一张图用于公开题干，书房和班级分别登记后学生仍可读', true, true],
]) {
  test('P06 跨空间发卷及撤源重启后，' + name, async t => {
    const room = await publish(t, inStem, keepSource);
    assert.ok(registrations(room, source).length > 0);
    const before = await readPaper(room, inStem);
    await room.restart({ withdraw: true });
    assert.deepEqual(registrations(room, source), []);
    assert.equal(room.reader.prepare('SELECT count(*) AS n FROM entity_revisions WHERE space_id=?').get(source).n, 0);
    const after = await readPaper(room, inStem);
    const visibility = inStem ? 'public' : 'restricted';
    const visible = { image: 68, media: 68, attachment: 68 };
    const expected = {
      registrations: [visibility], teacherVisibility: visibility,
      studentPaper: inStem, studentSnapshot: inStem, studentList: inStem,
      teacherFiles: visible, studentFiles: inStem ? visible : { image: null, media: null, attachment: null },
    };
    assert.deepEqual({ before, after }, { before: expected, after: expected });
  });
}
