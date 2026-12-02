import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { learning, learningFacts } from './learning.mjs';
import { catalog } from './catalog.mjs';
import { settings } from './settings.mjs';
import { workflows } from './workflows.mjs';
import { operations, deviceReceipts } from './operations.mjs';
import { authoring, personal, diagnostics } from './portals.mjs';

const suites = { learning, learningFacts, catalog, settings, workflows, operations, authoring, personal, diagnostics, deviceReceipts };
const groups = {
  'teacher-queries': ['review-representative', 'review-kind', 'review-scope', 'review-pages', 'record-pages', 'review-positive-facts'],
  'memo-source': ['source-coordinate'],
  'course-projections': ['course-progress', 'course-detail', 'course-preview', 'course-item-visibility', 'catalog-item-order'],
  'lesson-lifecycle': ['embedded-lesson', 'lesson-restart'],
  'personal-workspace': ['personal-learning-consumers'],
  'library-catalog': ['folder-count', 'library-filter', 'lecture-usage', 'batch-course-picker', 'library-bin', 'folder-delete', 'batch-move', 'folder-rename-receipt', 'lecture-trash-roundtrip'],
  'resource-authoring': ['library-actions', 'author-question-edit', 'author-question-order', 'author-lecture-edit', 'resource-pack-export', 'author-question-delete'],
  'spec-delivery': ['author-spec-docs'],
  'lecture-events': ['lecture-receipt'],
  'admin-accounts': ['admin-create', 'admin-state-receipts', 'admin-account-actions'],
  'preference-revisions': ['teacher-ink-revision', 'student-ink-revision', 'teacher-prompt-revision', 'student-prompt-revision', 'quick-button-revision'],
  'ai-policy': ['ai-settings', 'ai-override'],
  'connection-diagnostics': ['ai-connection-test', 'ai-draft-diagnostics'],
};
const base = JSON.parse(readFileSync(new URL('./observed-c0b7528b.json', import.meta.url), 'utf8'));
const ids = report => Object.values(report).flatMap(s => s.results.map(r => r.id)).sort();
assert.deepEqual(Object.values(groups).flat().sort(), ids(base), '每条基线断言必须且只可归入一个责任组');
const [mode = '--strict', target] = process.argv.slice(2);
const group = target?.startsWith('group:') ? target.slice(6) : undefined;
assert(['--strict', '--observe', '--baseline'].includes(mode) && process.argv.length <= 4 &&
  (!target || (group !== undefined ? Object.hasOwn(groups, group) : Object.hasOwn(suites, target))), '仅支持 --observe / --baseline / --strict 和可选场景名或 group:责任组');
const wanted = group ? new Set(groups[group]) : undefined;
const project = suite => wanted ? { ...suite, results: suite.results.filter(row => wanted.has(row.id)) } : suite;
const report = {}, reference = {};
for (const [name, suite] of Object.entries(suites)) {
  if (wanted ? !base[name].results.some(row => wanted.has(row.id)) : target && name !== target) continue;
  report[name] = project(await suite());
  reference[name] = project(base[name]);
}
assert.deepEqual(ids(report), ids(reference), '不能因没有执行某条断言而通过');
const rows = Object.values(report).flatMap(x => x.results);
if (mode === '--observe') process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else if (mode === '--baseline') {
  assert.deepEqual(report, reference);
  console.log(`逐值比对相同：${rows.length} 条断言；不表示业务通过。`);
} else {
  for (const r of rows) console.log(`${r.pass ? '通过' : '失败'} ${r.id}`);
  console.log(`通过 ${rows.filter(x => x.pass).length}/${rows.length}；夹具前置与正对照另算。`);
  if (rows.some(x => !x.pass)) process.exitCode = 1;
}
