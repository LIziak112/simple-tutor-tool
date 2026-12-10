import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { InkCanvasEngine } from '@ownclass/ink-kit';
import { InkArtifactDriver } from '@ownclass/plugins';

const RETIRED_KERNEL_IMPORT_RE =
  /^(?:features\/(?:attempt|answering|teacher-attempts)|pages\/(?:teacher\/AttemptDetailPage|student\/(?:StudentAssignmentAttemptPage|StudentAttemptPage|StudentLessonPage|StudentCourseUnitPage))|@learning-kernel\/runtime|@ownclass\/(?:plugins|authority-store|annotation-store|cognitive-core))(?:\/|\.tsx?$|$)/;

test('Frontend kernel freely reuses active features/* UI components while blocking retired glue and server packages', () => {
  const kernelDir = path.resolve('apps/web/src/kernel');
  const files = fs.readdirSync(kernelDir, { recursive: true }).filter((f) => /\.tsx?$/.test(String(f)));
  assert.ok(files.length >= 10);

  for (const activeModule of [
    'features/ink/CompactInkToolbar',
    'features/ink/NoteToolbar',
    'features/ink/InkPad',
    'features/annotation/use-reading-toolbar',
    'features/markdown/SolutionFold',
    'features/student-ai/QuestionMemoCapture',
    'components/patterns/MaterialPanel',
    'components/patterns/AiTutorPrimitives',
  ]) {
    assert.equal(RETIRED_KERNEL_IMPORT_RE.test(activeModule), false, `${activeModule} must remain importable by kernel/*`);
  }

  for (const file of files) {
    const relFile = String(file);
    const content = fs.readFileSync(path.join(kernelDir, relFile), 'utf8');
    for (const { fileName } of ts.preProcessFile(content).importedFiles) {
      const sourcePath = fileName.startsWith('.')
        ? path.relative(path.resolve(kernelDir, '..'), path.resolve(kernelDir, path.dirname(relFile), fileName)).split(path.sep).join('/')
        : fileName.replace(/^@\//, '');
      assert.doesNotMatch(sourcePath, RETIRED_KERNEL_IMPORT_RE, `${relFile} imports retired or cross-plane module ${fileName}`);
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

test('App & modular portal routes keep execution/grading routes on Kernel workspaces while mounting full non-execution pages', () => {
  const portalsDir = path.resolve('apps/web/src/portals');
  const routeFiles = [
    path.resolve('apps/web/src/App.tsx'),
    ...fs.readdirSync(portalsDir, { recursive: true })
      .filter((f) => /routes.*\.tsx?$/.test(String(f)))
      .map((f) => path.join(portalsDir, String(f))),
  ];
  const combinedRoutesSrc = routeFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  const retiredExecutionModules = [
    'pages/teacher/AttemptDetailPage',
    'pages/student/StudentAssignmentAttemptPage',
    'pages/student/StudentAttemptPage',
    'pages/student/StudentLessonPage',
    'pages/student/StudentCourseUnitPage',
  ];
  for (const mod of retiredExecutionModules) {
    assert.equal(combinedRoutesSrc.includes(mod), false, `Portal routes must stay decoupled from retired "${mod}"`);
  }
  const restoredNonExecutionModules = [
    'pages/InkFeelPage',
    'pages/student/StudentAiConnectionPage',
    'pages/student/StudentWrongQuestionsPage',
    'pages/student/StudentLessonLandingPage',
  ];
  for (const mod of restoredNonExecutionModules) {
    assert.equal(combinedRoutesSrc.includes(mod), true, `Portal routes must mount full non-execution page "${mod}"`);
  }
  assert.ok(combinedRoutesSrc.includes('KernelMigratedPages'));
});
