import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSlots } from '../../packages/ownclass-l1/assets.mjs';
import { practice } from './fixtures/p06-corpus.mjs';
import { classroom, personal, source, space, student, teacher } from './fixtures/p06-server.mjs';
import { checkPublic, sha256 } from './fixtures/p06-storage.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const key = sha256(png);
const mediaPath = '/media_public/' + key;
const ids = ['q-choice', 'q-response', 'q-matching'];
const weights = [5000, 3000, 2000];
const paper = {
  id: 'weather', descriptor: {
    type: 'lecture', stemMd: '书房练习',
    manifest: { items: ids.map((entityId, order) => ({ id: 'part_' + order, entityId, order, weightBp: weights[order] })) },
  },
};

function publication(tag, entityId, shares, kinds, sourceSpace) {
  const lockId = 'lock_' + tag;
  const cohortId = 'cohort_' + tag;
  return {
    locks: [{ lockId, entityId, weights: shares, sourceSpace }],
    cohorts: [{ cohortId, lockId, entityId, policy: { disclosure: 'on_cohort_release' } }],
    runs: [{ runId: 'run_' + tag, studentId: student, entityId, cohortId, lockId, kinds }],
  };
}

async function publish(room, tag, from) {
  const body = publication(tag, paper.id, weights, ['auto', 'manual', 'manual'], from);
  const { data } = await room.json(teacher, '/teacher/author', body);
  assert.deepEqual(data.createdRuns, ['run_' + tag]);
}

async function upload(room) {
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'weather.png');
  const { data } = await room.json(personal, '/portal/upload-media', form);
  assert.deepEqual(data.data, { src: 'blobs/media/' + key + '.png', bytes: png.length });
  return data.data.src;
}

function childrenFor(markdown) {
  const children = compileSlots(markdown).filter(q => ids.includes(q.id)).map(q => ({ id: q.id, descriptor: q.restricted }));
  assert.deepEqual(children.map(q => q.id), ids);
  return children;
}

async function study(t) {
  const room = await classroom(t, { withStudy: true });
  const src = await upload(room);
  const markdown = practice
    .replace(':::seg{id=afternoon}', '::image{src="' + src + '" alt="气象记录"}\n\n:::seg{id=afternoon}')
    .replace('北门中午比清晨升高几摄氏度？', '北门中午比清晨升高几摄氏度？\n\n![测量图](media_public/' + key + ')');
  const children = childrenFor(markdown);
  await room.json(personal, '/teacher/author', { entities: [...children, paper] });
  const control = {
    id: 'control', descriptor: { type: 'judge', stemMd: '正方形是菱形。', answers: { kind: 'judge', value: true } },
  };
  await room.json(teacher, '/teacher/author', {
    entities: [control], ...publication('control', 'control', [10000], ['auto'], space),
  });
  await publish(room, 'cross', source);
  return { room, markdown };
}

function revisions(room, owner) {
  return room.reader.prepare(`SELECT id,rev,body FROM entity_revisions
    WHERE space_id=? AND id IN ('weather','q-choice','q-response','q-matching') ORDER BY id,rev`).all(owner);
}

async function withdraw(room, markdown) {
  const edited = childrenFor(markdown.replace('北门中午比清晨', '改稿后请判断北门中午比清晨'));
  const replacement = structuredClone(paper);
  replacement.descriptor.stemMd = '改稿后的练习';
  replacement.descriptor.manifest.items[1].publishAtMs = 1700000000000;
  await room.json(personal, '/teacher/author', { entities: [edited[0], replacement] });
  const updated = revisions(room, source);
  assert.equal(updated.filter(r => r.id === 'q-choice' && r.body.includes('改稿后请判断')).length, 1);
  assert.equal(updated.filter(r => r.id === 'weather' && r.body.includes('改稿后的练习')).length, 1);
  await room.restart({ withdraw: true });
  assert.deepEqual(revisions(room, source), []);
  for (const table of ['entities', 'entity_components', 'media_public_assets']) {
    assert.equal(room.reader.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE space_id=?').get(source).n, 0);
  }
}

async function publishedPaper(room, tag) {
  const learner = await room.bootstrap(student, 'run_' + tag);
  const grader = await room.bootstrap(teacher, 'run_' + tag);
  checkPublic(learner.raw);
  return {
    questions: learner.publicItems.map(item => item.publicPayload),
    teacherStems: grader.publicItems.map(item => item.publicPayload.stemMd),
    answers: grader.spec.nodes.map(node => grader.initialView.nodes[node.nodeId].feedback?.assets?.referenceAnswer),
  };
}

test('P06 同空间只引用母题的父卷在母题改稿后仍按锁定版本复读，新卷单独读取新稿', async t => {
  const room = await classroom(t);
  const children = childrenFor(practice);
  await room.json(teacher, '/teacher/author', { entities: [...children, paper] });
  await publish(room, 'first', space);
  const first = await publishedPaper(room, 'first');
  assert.deepEqual(first.questions.map(q => q.id), ids);
  assert.equal(first.questions[0].stemMd, '北门中午比清晨升高几摄氏度？');
  const changed = childrenFor(practice.replace('北门中午比清晨', '请问北门中午比清晨'));
  await room.json(teacher, '/teacher/author', { entities: [changed[0]] });
  await publish(room, 'second', space);
  await room.restart();
  const second = await publishedPaper(room, 'second');
  assert.equal(second.questions[0].stemMd, '请问北门中午比清晨升高几摄氏度？');
  assert.deepEqual(second.questions.slice(1), first.questions.slice(1));
  assert.deepEqual(await publishedPaper(room, 'first'), first);
});

test('P06 个人书房撤源与重启不影响对照卷，跨空间原卷仍有三题、共享分段材料和教师参考', async t => {
  const { room, markdown } = await study(t);
  const control = await publishedPaper(room, 'control');
  assert.equal(control.questions[0].stemMd, '正方形是菱形。');
  assert.deepEqual(control.answers, [{ kind: 'judge', value: true }]);
  const first = await publishedPaper(room, 'cross');
  await withdraw(room, markdown);
  assert.deepEqual(await publishedPaper(room, 'control'), control);
  const current = await publishedPaper(room, 'cross');
  assert.deepEqual(current, first);
  assert.deepEqual(current.questions.map(q => [q.id, q.type]), [
    ['q-choice', 'choice'], ['q-response', 'response'], ['q-matching', 'matching'],
  ]);
  assert.deepEqual(current.answers, [
    { kind: 'choice', index: 1 },
    { kind: 'response', referenceMd: '气温从冰点以下升至冰点以上。', variantsMd: ['由早到午，北门气温逐渐回升。'] },
    { kind: 'matching', pairs: { 'slot-1': 'shade', 'slot-2': 'sun' } },
  ]);
  assert.match(current.questions[0].stemMd, /北门中午比清晨升高几摄氏度/);
  assert.match(current.questions[0].stemMd, new RegExp('media_public/' + key));
  for (const q of current.questions) {
    assert.equal(q.materials[0].id, 'weather');
    assert.match(q.materials[0].contentMd, /清晨北门的温度为负二摄氏度/);
    assert.match(q.materials[0].contentMd, new RegExp(key));
  }
  const snapshot = await room.json(student, '/portal/snapshot', {});
  checkPublic(snapshot.raw);
  assert.doesNotMatch(snapshot.raw, /改稿后请判断|改稿后的练习/);
});

test('P06 正式发卷当场复制父子原始修订，撤源后独立查库仍为旧版', async t => {
  const { room, markdown } = await study(t);
  const original = revisions(room, source);
  assert.deepEqual(original.map(r => r.id), ['q-choice', 'q-matching', 'q-response', 'weather']);
  for (const row of original) assert.equal(row.rev, sha256(row.body));
  const copied = revisions(room, space);
  const lockRow = () => room.reader.prepare("SELECT * FROM snapshot_locks WHERE lock_id='lock_cross'").get();
  const before = lockRow();
  assert.equal(before.space_id, space);
  assert.equal(before.rev, original.find(r => r.id === 'weather').rev);
  assert.deepEqual(JSON.parse(before.weights), weights);
  assert.deepEqual(JSON.parse(before.restricted).manifest, paper.descriptor.manifest);
  checkPublic(before.public);
  await withdraw(room, markdown);
  assert.deepEqual(lockRow(), before);
  assert.deepEqual(revisions(room, space), copied);
  assert.deepEqual(copied.map(r => r.id), original.map(r => r.id));
  assert.deepEqual(copied, original);
});

test('P06 公共图片按教学空间登记，撤源重启后学生还能读取相同字节', async t => {
  const { room, markdown } = await study(t);
  const media = () => room.reader.prepare(`SELECT sha256,size_bytes,visibility_slot FROM media_public_assets
    WHERE space_id=? AND media_key=?`).all(space, key);
  const copied = media();
  const first = await room.request(student, mediaPath);
  assert.equal(first.status, 200);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), png);
  await withdraw(room, markdown);
  const reopened = await room.request(student, mediaPath);
  const bytes = Buffer.from(await reopened.arrayBuffer());
  assert.deepEqual({ status: reopened.status, size: bytes.length, hash: sha256(bytes) }, { status: 200, size: png.length, hash: key });
  assert.deepEqual(bytes, png);
  assert.ok(copied.some(row => row.sha256 === key && row.size_bytes === png.length && row.visibility_slot === 'public'));
  assert.deepEqual(media(), copied);
});

test('P06 第二道子题缺图时整个发布回滚，上传原图后复用相同场次、锁和作答号', async t => {
  const room = await classroom(t, { withStudy: true });
  const children = childrenFor(practice.replace('概括北门半天内的气温变化。', '概括北门半天内的气温变化。\n\n![附图](media_public/' + key + ')'));
  await room.json(personal, '/teacher/author', { entities: [...children, paper] });
  const input = publication('retry', paper.id, weights, ['auto', 'manual', 'manual'], source);
  const rejected = await room.request(teacher, '/teacher/author', input);
  await rejected.text();
  const counts = () => ['snapshot_locks', 'lock_concepts', 'cohort_sessions', 'oc_runs'].map(table =>
    room.reader.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  assert.deepEqual({
    rejected: [400, 403, 409, 422].includes(rejected.status), counts: counts(), copies: revisions(room, space).length,
  }, { rejected: true, counts: [0, 0, 0, 0], copies: 0 });
  assert.equal(room.reader.prepare('SELECT count(*) AS n FROM media_public_assets WHERE space_id=?').get(space).n, 0);
  await upload(room);
  const { data } = await room.json(teacher, '/teacher/author', input);
  assert.deepEqual(data.createdRuns, ['run_retry']);
  assert.deepEqual(counts(), [1, 0, 1, 1]);
  const recovered = await publishedPaper(room, 'retry');
  assert.match(recovered.questions[1].stemMd, new RegExp('media_public/' + key));
});
