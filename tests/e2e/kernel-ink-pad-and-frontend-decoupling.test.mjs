import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { InkCanvasEngine } from '@ownclass/ink-kit';
import { InkArtifactDriver } from '@ownclass/plugins';

test('Frontend kernel imports shared ink primitives without importing legacy feature implementations', () => {
  const kernelDir = path.resolve('apps/web/src/kernel');
  const files = fs.readdirSync(kernelDir, { recursive: true }).filter((f) => /\.tsx?$/.test(f));
  assert.ok(files.length >= 10);

  for (const file of files) {
    const content = fs.readFileSync(path.join(kernelDir, file), 'utf8');
    for (const { fileName } of ts.preProcessFile(content).importedFiles) {
      const sourcePath = fileName.startsWith('.') ? path.relative(path.resolve(kernelDir, '..'), path.resolve(kernelDir, path.dirname(file), fileName)).split(path.sep).join('/')
        : fileName.replace(/^@\//, '');
      if (/^features\/ink\/(?:engine|replay)(?:\/|$)/.test(sourcePath)) continue;
      assert.doesNotMatch(sourcePath, /^features\/(?:ink|annotation|student-ai)(?:\/|$)/, `${file} imports ${fileName}`);
    }
  }
});

test('KernelInkPad @ownclass/ink-kit output round-trips cleanly through real InkArtifactDriver (ownclass.ink@1.0.0)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ink-roundtrip-'));
  try {
    const engine = new InkCanvasEngine();
    engine.onPointerDown({ pointerId: 1, pointerType: 'pen', x: 100, y: 120, pressure: 0.7, timestampMs: 1000 });
    engine.onPointerMove({ pointerId: 1, pointerType: 'pen', x: 200, y: 150, pressure: 0.8, timestampMs: 1020 });
    engine.onPointerUp(1);

    const strokes = engine.getStrokes();
    assert.equal(strokes.length, 1);

    const payload = {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: strokes
        .filter((s) => !s.deleted)
        .map((s) => ({
          id: s.strokeId,
          tool: s.tool,
          color: s.color,
          weight: s.width,
          points: s.points.map((pt) => ({ x: pt.x, y: pt.y, p: pt.pressure, t: pt.timestampMs })),
        })),
      deleted: [],
    };

    const driver = new InkArtifactDriver(dir);
    const frozen = await driver.freezeAndVerify({
      actor: { namespaceId: 'default', principalId: 'student_1', principalKind: 'human', auditPurpose: 'test' },
      rawContent: payload,
    });
    assert.equal(frozen.ok, true);

    const rendered = await driver.renderReadOnly(frozen.value);
    assert.equal(rendered.ok, true);
    assert.equal(rendered.value.representation.strokeCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('App.tsx keeps execution/grading routes on KernelMigratedPages while restoring full non-execution pages (Wave 1)', () => {
  const appSrc = fs.readFileSync(path.resolve('apps/web/src/App.tsx'), 'utf8');
  const retiredExecutionImports = [
    './pages/teacher/AttemptDetailPage',
    './pages/student/StudentAssignmentAttemptPage',
    './pages/student/StudentAttemptPage',
    './pages/student/StudentLessonPage',
  ];
  for (const imp of retiredExecutionImports) {
    assert.equal(appSrc.includes(imp), false, `App.tsx must keep execution/grading route decoupled from "${imp}"`);
  }
  const restoredNonExecutionImports = [
    './pages/InkFeelPage',
    './pages/student/StudentAiConnectionPage',
    './pages/student/StudentWrongQuestionsPage',
    './pages/student/StudentLessonLandingPage',
  ];
  for (const imp of restoredNonExecutionImports) {
    assert.equal(appSrc.includes(imp), true, `App.tsx must mount full non-execution page "${imp}"`);
  }
  assert.ok(appSrc.includes('./kernel/KernelMigratedPages'));
});
