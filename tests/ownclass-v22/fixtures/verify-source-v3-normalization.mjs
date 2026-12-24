import assert from 'node:assert/strict';
import { captureRawExamScenes, normalizeExamScenes } from './source-v3-exam.mjs';
import { captureRawCourses, normalizeCourses } from './source-v3.mjs';

export async function verifyRawNormalization(t, { exam: expectedExam, ...expectedCourses }) {
  const courses = await captureRawCourses();
  const exam = await captureRawExamScenes();
  assert.deepEqual(normalizeCourses(structuredClone(courses)), expectedCourses);
  assert.deepEqual(normalizeExamScenes(structuredClone(exam)), expectedExam);

  const references = [
    ['教师墨迹标识伪装成别名', exam, normalizeExamScenes, expectedExam, /inkId/, e => {
      e.multiSlot.teacher.paper.questions[6].ink.inkId = 'ink-1';
    }],
    ['额外节点抢占字典键', exam, normalizeExamScenes, expectedExam, /view\.nodes/, e => {
      const { view } = e.unsure.student;
      view.nodes = { 'node-1': { unexpected: 1 }, ...view.nodes };
    }],
    ['笔迹文档指向另一份卷', exam, normalizeExamScenes, expectedExam, /ink\.documentUrl/, e => {
      const { ink } = e.multiSlot.student.questionFacts[6];
      ink.documentUrl = ink.documentUrl.replace(e.multiSlot.student.runId, e.sealed.student.runId);
      ink.pngUrl = ink.documentUrl + '&format=png';
    }],
    ['同名学生跨班换位', courses, normalizeCourses, expectedCourses, /studentId/, c => {
      const [a, b] = c.classes.map(room => room.course.teacher.members[0]);
      [a.studentId, b.studentId] = [b.studentId, a.studentId];
    }],
    ['课程笔迹引用伪装成别名', courses, normalizeCourses, expectedCourses, /inkId/, c => {
      c.ink.student.inkId = 't_lin/ink/5';
    }],
  ];
  for (const [label, raw, normalize, expected, field, mutate] of references) {
    await t.test(`归一化前拒绝 · ${label}`, () => {
      const broken = structuredClone(raw);
      mutate(broken);
      assert.notDeepEqual(broken, raw);
      assert.throws(() => normalize(broken), { code: 'V3_REFERENCE_ERROR', message: field });
      assert.deepEqual(normalize(structuredClone(raw)), expected);
    });
  }

  await t.test('课程标题和名册备注恰好等于原标识或别名时保留原文', () => {
    const copy = structuredClone(courses);
    const room = copy.classes[0];
    const text = room.student.id;
    room.roster[0].note = text;
    room.roster[1].note = 't_lin/student/0';
    room.course.teacher.name = text;
    room.course.student.name = text;
    const result = normalizeCourses(copy).classes[0];
    assert.equal(result.student.id, 't_lin/student/0');
    assert.deepEqual(result.roster.map(member => member.note), [text, 't_lin/student/0']);
    assert.deepEqual([result.course.teacher.name, result.course.student.name], [text, text]);
  });

  await t.test('试卷题干与节点标识同文时只替换引用', () => {
    const copy = structuredClone(exam);
    const { student } = copy.unsure;
    const text = student.questionFacts[0].nodeId;
    student.publicItems[0].publicPayload.stemMd = text;
    student.publicItems[1].publicPayload.stemMd = 'node-1';
    const read = normalizeExamScenes(copy).unsure.student;
    assert.equal(read.questionFacts[0].nodeId, 'node-1');
    assert.deepEqual(read.publicItems.map(item => item.publicPayload.stemMd), [text, 'node-1']);
  });
}
