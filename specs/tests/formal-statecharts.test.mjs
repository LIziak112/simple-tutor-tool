import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyAndCompileStatechart } from '../statechart/engine.mjs';
import { BUILTIN_SCRATCH_MUTATIONS } from '../statechart/mutations.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, 'specs', 'statechart', 'cli.mjs');
const SKILL_PATH = path.join(REPO_ROOT, 'skills', 'verify-ownclass-statecharts', 'SKILL.md');
const KNOWN_FINDINGS_PATH = path.join(REPO_ROOT, 'specs', 'statechart', 'known-findings.json');

function execCli(args, extraEnv = {}) {
  try {
    const stdout = execFileSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--experimental-transform-types', CLI_PATH, ...args],
      { cwd: REPO_ROOT, env: { ...process.env, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

test('Engine pure unit: flat/hierarchy/regions projections, breaks vs mayBreak, and all 4 exitCode=2 soundness guards', async () => {
  assert.equal(typeof globalThis.window, 'undefined', 'Shared unit runner must stay free of synthetic window globals');
  assert.equal(globalThis.__FORMAL_AI_PROVIDER_HOOK__, undefined);

  const flatRes = await verifyAndCompileStatechart({
    name: 'toy-flat',
    coveredFiles: [],
    boundsNoteCn: '单测最小模型',
    initialStates: [{ s: 'idle', badAll: false, badPart: false }],
    nextSteps: (v) => {
      if (v.s === 'idle') {
        return [
          { action: 'to_clean_mix', next: { s: 'mix', badAll: false, badPart: false } },
          { action: 'to_dirty_mix', next: { s: 'mix', badAll: false, badPart: true } },
          { action: 'to_hard_fail', next: { s: 'broken', badAll: true, badPart: false } },
          { action: 'aux_cancel', next: { s: 'done', badAll: false, badPart: false } },
        ];
      }
      if (v.s === 'mix') return [{ action: 'finish', next: { s: 'done', badAll: false, badPart: false } }];
      return [];
    },
    invariants: [
      { id: 'INV-ALL', promiseCn: '严禁硬故障', harmCn: '数据损坏', check: (v) => (v.badAll ? '触发硬故障' : null) },
      { id: 'INV-PART', promiseCn: '严禁混态半故障', harmCn: '部分泄漏', check: (v) => (v.badPart ? '触发半故障' : null) },
    ],
    view: {
      title: '最小分类验证图',
      group: (v) => (v.s === 'idle' ? '起始组' : '运行组'),
      colors: { 起始组: { fill: '#eff6ff', stroke: '#2563eb', color: '#1e3a8a' } },
      state: (v) => ({ idle: '空闲待命', mix: '粗粒度混合态', broken: '确定性故障态', done: '正常结束' })[v.s],
      step: (a) => (a === 'aux_cancel' ? null : a),
    },
  });
  assert.equal(flatRes.exitCode, 1);
  assert.deepEqual(flatRes.brokenInvariantIds, ['INV-ALL', 'INV-PART']);
  assert.equal(flatRes.hiddenActionCounts.aux_cancel, 1);
  assert.ok(flatRes.chartMmd.startsWith('flowchart TD\n') && !flatRes.chartMmd.includes('\\n'));
  assert.match(flatRes.chartMmd, /确定性故障态<br\/>【违反: INV-ALL】/);
  assert.match(flatRes.chartMmd, /粗粒度混合态<br\/>【部分路径违反: INV-PART】/);
  assert.match(flatRes.chartMmd, /class S\d+ breaks;/);
  assert.match(flatRes.chartMmd, /class S\d+ mayBreak;/);
  assert.match(flatRes.reportMd, /aux_cancel \(1 步\)/);

  const hierRes = await verifyAndCompileStatechart({
    name: 'toy-hierarchy',
    initialStates: [{ p: 'a' }],
    nextSteps: (v) => (v.p === 'a' ? [{ action: 'advance', next: { p: 'b' } }] : []),
    invariants: [],
    view: { title: '层级子图', state: (v) => (v.p === 'a' ? ['外层阶段', '子态甲'] : ['外层阶段', '子态乙']) },
  });
  assert.equal(hierRes.exitCode, 0);
  assert.match(hierRes.chartMmd, /subgraph H1\["外层阶段"\]/);

  const regRes = await verifyAndCompileStatechart({
    name: 'toy-regions',
    initialStates: [{ net: 'online', buf: 'empty' }],
    nextSteps: (v) => (v.buf === 'empty' ? [{ action: 'enqueue', next: { net: 'online', buf: 'queued' } }] : []),
    invariants: [],
    view: { title: '并行区域图', state: (v) => ({ 网络: v.net, 缓冲: v.buf }) },
  });
  assert.equal(regRes.exitCode, 0);
  assert.match(regRes.chartMmd, /subgraph REG_1\["网络"\]/);
  assert.match(regRes.chartMmd, /enqueue \[当 online\]/);

  // 4 mandatory exitCode === 2 soundness negative guards
  const bad1 = await verifyAndCompileStatechart({ name: 'bad-view', initialStates: [{}], nextSteps: () => [], view: { title: '', state: null } });
  assert.equal(bad1.exitCode, 2);

  const bad2 = await verifyAndCompileStatechart({
    name: 'partial-hide',
    initialStates: [{ k: 0, tag: 'a' }, { k: 0, tag: 'b' }],
    nextSteps: (v) => (v.k === 0 ? [{ action: 'jump', next: { k: 1, tag: v.tag } }] : []),
    view: { title: '半隐藏违规', state: (v) => (v.k === 0 ? '甲' : '乙'), step: (_a, from) => (from.tag === 'a' ? '跳变' : null) },
  });
  assert.equal(bad2.exitCode, 2);
  assert.match(bad2.errorMessage ?? '', /partial step hiding/);

  const bad3 = await verifyAndCompileStatechart({
    name: 'false-dead-end',
    initialStates: [{ k: 0 }],
    nextSteps: (v) => (v.k === 0 ? [{ action: 'secret', next: { k: 1 } }] : []),
    view: { title: '假死胡同', state: (v) => (v.k === 0 ? '起点' : '终点'), step: () => null },
  });
  assert.equal(bad3.exitCode, 2);
  assert.match(bad3.errorMessage ?? '', /false dead-end/);

  const bad4 = await verifyAndCompileStatechart({
    name: 'orphan-node',
    initialStates: [{ k: 0 }],
    nextSteps: (v) => (v.k === 0 ? [{ action: 'vis', next: { k: 1 } }, { action: 'hid', next: { k: 2 } }] : []),
    view: { title: '孤岛状态', state: (v) => `节点_${v.k}`, step: (a) => (a === 'hid' ? null : '可见边') },
  });
  assert.equal(bad4.exitCode, 2);
  assert.match(bad4.errorMessage ?? '', /unreachable chart state/);
});

test('Subprocess CLI & SKILL.md sync lock: regression gate, zero-violation strict audit charts, exit=2, 19 real mutations, and 13-file SHA lock', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-s4-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.equal(BUILTIN_SCRATCH_MUTATIONS.length, 19, 'Expected exact 19 built-in real-code mutations');
  assert.equal(
    new Set(BUILTIN_SCRATCH_MUTATIONS.map((m) => m.expectedBrokenInvariantId)).size,
    17,
    'All 17 invariants across 3 planes must be covered by built-in mutations',
  );

  // 1) --regression gate + <= 20 arrows + coveredFiles extraction in isolated child process
  const regRun = execCli(['--regression', '--json']);
  assert.equal(regRun.status, 0, `Expected --regression exit 0, stderr=${regRun.stderr}`);
  const regPayload = JSON.parse(regRun.stdout);
  assert.equal(regPayload.targets.length, 3);
  for (const tgt of regPayload.targets) {
    assert.equal(tgt.targetOk, true);
    assert.deepEqual(tgt.brokenInvariantIds, []);
    assert.ok(tgt.visibleArrowCount <= 20, `${tgt.name} visibleArrowCount=${tgt.visibleArrowCount} exceeds 20`);
  }

  // 2) Strict audit mode with --out exits 0 with 0 violations across all 3 planes and writes clean flowchart TD & reports
  const outAll = path.join(tmpDir, 'charts');
  const strictRun = execCli(['all', '--out', outAll, '--json']);
  assert.equal(strictRun.status, 0, `Expected strict mode exit 0 after findings fix, stderr=${strictRun.stderr}`);
  const strictByTarget = Object.fromEntries(JSON.parse(strictRun.stdout).targets.map((x) => [x.name, x]));
  for (const name of ['formal-ai-task', 'recovery-coordinator', 'scoped-event-outbox']) {
    assert.equal(strictByTarget[name].exitCode, 0, `${name} strict exitCode must be 0`);
    assert.deepEqual(strictByTarget[name].brokenInvariantIds, [], `${name} must have 0 broken invariants`);
    assert.ok(strictByTarget[name].visibleArrowCount <= 20, `${name} visibleArrowCount must stay <= 20`);
    const mmd = fs.readFileSync(path.join(outAll, name, 'chart.mmd'), 'utf8');
    const rep = fs.readFileSync(path.join(outAll, name, 'report.md'), 'utf8');
    assert.ok(mmd.startsWith('flowchart TD\n'), `${name} chart.mmd must start with flowchart TD`);
    assert.ok(!mmd.startsWith('---') && !mmd.includes('\\n'), `${name} chart.mmd must not contain YAML frontmatter or literal \\n`);
    assert.ok(!/class S\d+ (breaks|mayBreak);/.test(mmd), `${name} clean chart must have zero breaks/mayBreak nodes`);
    assert.ok(rep.includes('形式化状态图验证报告'), `${name} report.md must contain Chinese report header`);
  }

  // Single-target run exits 0 for clean recovery-coordinator and writes both root & subdir artifacts
  const outRec = path.join(tmpDir, 'single-rec');
  const recRun = execCli(['recovery-coordinator', '--out-dir', outRec]);
  assert.equal(recRun.status, 0);
  assert.ok(fs.existsSync(path.join(outRec, 'chart.mmd')) && fs.existsSync(path.join(outRec, 'recovery-coordinator', 'chart.mmd')));

  // 3) Invalid CLI flags & unsound --view exit with code 2
  assert.equal(execCli(['--bogus-flag']).status, 2);
  assert.equal(execCli(['unknown-target']).status, 2);
  const badViewPath = path.join(tmpDir, 'bad.view.mjs');
  fs.writeFileSync(badViewPath, 'export const badView = { title: "坏视图", state: (v) => v.phase, step: () => null };\n');
  assert.equal(execCli(['recovery-coordinator', '--view', badViewPath]).status, 2);

  // 4) Representative real-code mutations across all 3 planes (including newly fixed invariants) fail with exit 1
  for (const mutId of ['MUT-AI-1', 'MUT-AI-5A', 'MUT-AI-8', 'MUT-REC-1', 'MUT-OUTBOX-4']) {
    const mut = BUILTIN_SCRATCH_MUTATIONS.find((m) => m.id === mutId);
    assert.ok(mut, `Missing built-in mutation ${mutId}`);
    const raw = fs.readFileSync(path.join(REPO_ROOT, mut.relFile), 'utf8');
    const mutated = mut.applyMutation(raw);
    const mutRes = execCli([mut.target, '--json'], { STATECHART_OVERLAY_JSON: JSON.stringify({ [mut.relFile]: mutated }) });
    assert.equal(mutRes.status, 1, `Mutation ${mutId} must exit 1`);
    const broken = JSON.parse(mutRes.stdout).targets[0].brokenInvariantIds;
    assert.ok(broken.includes(mut.expectedBrokenInvariantId), `${mutId} expected ${mut.expectedBrokenInvariantId}, got ${broken.join(',')}`);
  }

  // 5) Mechanical lock on skills/verify-ownclass-statecharts/SKILL.md
  const skillMd = fs.readFileSync(SKILL_PATH, 'utf8');
  const syncMatch = skillMd.match(/-\s+\*\*sync_commit\*\*:\s+`([0-9a-f]{40})`/);
  assert.ok(syncMatch, 'SKILL.md must declare a 40-char lowercase hex sync_commit');
  const syncCommit = syncMatch[1];
  const knownFindings = JSON.parse(fs.readFileSync(KNOWN_FINDINGS_PATH, 'utf8'));
  assert.equal(knownFindings.syncCommit, syncCommit, 'known-findings.json syncCommit must match SKILL.md sync_commit');
  execFileSync('git', ['merge-base', '--is-ancestor', syncCommit, 'HEAD'], { cwd: REPO_ROOT });

  const guardedSection = skillMd.split('## Guarded Production Code')[1]?.split(/\n##\s+/)[0] ?? '';
  const skillFiles = new Set();
  for (const line of guardedSection.split('\n')) {
    if (!line.trim().startsWith('|') || line.includes('Production Files') || line.includes(':---')) continue;
    const cols = line.split('|').map((c) => c.trim());
    for (const m of (cols[2] ?? '').matchAll(/`([^`]+\.(?:ts|mjs))`/g)) skillFiles.add(m[1]);
  }
  const modelUnion = [...new Set(regPayload.targets.flatMap((tgt) => tgt.coveredFiles))].sort();
  assert.equal(modelUnion.length, 13, 'Expected exact 13 guarded production files across 3 models');
  assert.deepEqual([...skillFiles].sort(), modelUnion, 'SKILL.md Guarded Production Code table must match 3 models coveredFiles 1:1');
  for (const rel of modelUnion) assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing guarded file: ${rel}`);

  const unsyncedDiff = execFileSync('git', ['diff', '--name-only', `${syncCommit}..HEAD`, '--', ...modelUnion], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  assert.equal(unsyncedDiff, '', `Guarded production files changed since sync_commit (${syncCommit}) without updating SKILL.md:\n${unsyncedDiff}`);
  assert.equal(typeof globalThis.window, 'undefined', 'Shared unit process must remain completely unpolluted');
});
