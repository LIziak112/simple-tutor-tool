#!/usr/bin/env node
/**
 * V2-C Key-Module Mutation Audit Runner (Guard, RollupPolicy, ProjectionPolicy)
 *
 * Injects concrete faults into real tsc-compiled dist modules, runs the real test suites,
 * and emits `baselines/mutant-audit.md` classifying every mutant as KILLED or
 * human-audited EQUIVALENT (failing immediately if any non-equivalent TEST_GAP survives).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const AUDIT_MD = path.join(ROOT, 'baselines', 'mutant-audit.md');

const MUTANTS = [
  {
    id: 'M01_guard_fail_open',
    module: 'packages/kernel-runtime/dist/guard.js',
    pattern: /if\s*\(!this\.resolver\)\s*\{\s*return\s+unauth\('HostAuthResolver is not configured \(fail-closed\)\.'\);\s*\}/,
    replace: "if (!this.resolver) { return { ok: true, value: { capabilities: new Set(['spec:publish']) } }; }",
    testCmd: ['node', '--test', 'tests/redteam/redteam-attack-tree.test.mjs'],
    expected: 'KILLED',
  },
  {
    id: 'M02_guard_cross_namespace',
    module: 'packages/kernel-runtime/dist/guard.js',
    pattern: /if\s*\(input\.actor\.namespaceId\s*!==\s*input\.resource\.namespaceId\)\s*\{/,
    replace: "if (false && input.actor.namespaceId !== input.resource.namespaceId) {",
    testCmd: ['node', '--test', 'tests/redteam/redteam-attack-tree.test.mjs'],
    expected: 'KILLED',
  },
  {
    id: 'M03_rollup_self_authored_leak',
    module: 'packages/kernel-core/dist/rollup-policy.js',
    pattern: /const\s+isObj\s*=\s*!effective\.winningIsSelfAuthored\s*&&/,
    replace: "const isObj = true &&",
    testCmd: ['node', '--test', 'packages/kernel-core/tests/layer0-core.test.mjs'],
    expected: 'KILLED',
  },
  {
    id: 'M04_rollup_unscorable_collapse',
    module: 'packages/kernel-core/dist/rollup-policy.js',
    pattern: /\}\s*else\s+if\s*\(resolvedUnits\.some\(\(u\)\s*=>\s*u\.outcome\s*===\s*'unscorable'\)\)\s*\{\s*aggOutcome\s*=\s*'unscorable';/,
    replace: "} else if (false && resolvedUnits.some((u) => u.outcome === 'unscorable')) { aggOutcome = 'unscorable';",
    testCmd: ['node', '--test', 'packages/kernel-runtime/tests/v2a-async-lifecycle.test.mjs'],
    expected: 'KILLED',
  },
  {
    id: 'M05_projection_blind_summary_leak',
    module: 'packages/kernel-core/dist/projection-policy.js',
    pattern: /const\s+canSeeSummary\s*=\s*hasRawVerdicts\s*\|\|\s*\(hasGatedVerdicts\s*&&\s*runReleased\);/,
    replace: "const canSeeSummary = hasRawVerdicts || hasGatedVerdicts;",
    testCmd: ['node', '--test', 'packages/kernel-core/tests/layer0-core.test.mjs'],
    expected: 'KILLED',
  },
  {
    id: 'M06_blind_plugin_unstripped',
    module: 'packages/kernel-core/dist/blind-sanitize.js',
    pattern: /verdictsByDelivery:\s*\{\},\s*jointVerdictsByAttempt:\s*\{\},/,
    replace: "verdictsByDelivery: snapshot.verdictsByDelivery, jointVerdictsByAttempt: snapshot.jointVerdictsByAttempt,",
    testCmd: ['node', '--test', 'packages/kernel-core/tests/layer0-core.test.mjs'],
    expected: 'KILLED',
  },
  {
    id: 'M07_equivalent_sort_tiebreak',
    module: 'packages/kernel-core/dist/rollup-policy.js',
    pattern: /return\s+b\.runSeq\s*-\s*a\.runSeq;/,
    replace: "return b.runSeq >= a.runSeq ? b.runSeq - a.runSeq : -(a.runSeq - b.runSeq);",
    testCmd: ['node', '--test', 'packages/kernel-core/tests/layer0-core.test.mjs'],
    expected: 'EQUIVALENT',
    equivalentReason: '算术恒等变换：对任意整数 a,b，条件分支返回值与 b.runSeq - a.runSeq 完全等价，属于不可杀死的等价变异体。',
  },
  {
    id: 'M08_v22_3_1_extend_after_publish',
    module: 'packages/ownclass-l3/run.mjs',
    pattern: /if\(p==='LOCKED_EXPIRED'&&!state\.published\)state\.phase='IN_PROGRESS'/,
    replace: "if(p==='LOCKED_EXPIRED')state.phase='IN_PROGRESS'",
    testCmd: ['node', 'tests/ownclass-v22/g3/state.mjs', '.'],
    expected: 'KILLED',
  },
  {
    id: 'M09_v22_3_1_errata_withholds_unpublish',
    module: 'packages/ownclass-l3/run.mjs',
    pattern: /if\(p==='RELEASED'\)\{/,
    replace: "if(false&&p==='RELEASED'){",
    testCmd: ['node', 'tests/ownclass-v22/g3/six.mjs', '.'],
    expected: 'KILLED',
  },
  {
    id: 'M10_v22_3_2_view_leaks_unreleased_score',
    module: 'packages/ownclass-l3/flow.mjs',
    pattern: /if \(teacher \|\| row\.phase === 'RELEASED'\) \{/,
    replace: "if (true || teacher || row.phase === 'RELEASED') {",
    testCmd: ['node', 'tests/ownclass-v22/g3/disclosure.mjs', '.'],
    expected: 'KILLED',
  },
  {
    id: 'M11_v22_3_3_dag_stale_epoch_unfiltered',
    module: 'packages/ownclass-l3/flow.mjs',
    pattern: /if \(!e\.human && e\.epoch < epochs\[i\]\) continue;/,
    replace: "if (false && !e.human && e.epoch < epochs[i]) continue;",
    testCmd: ['node', 'tests/ownclass-v22/g3/flow.mjs', '.'],
    expected: 'KILLED',
  },
  {
    id: 'M12_v22_3_3_dag_authority_weight_ignored',
    module: 'packages/ownclass-l3/flow.mjs',
    pattern: /const win = \[\.\.\.frontier\.values\(\)\]\.sort\(\(a, b\) => b\.weight - a\.weight \|\| b\.seq - a\.seq\)\[0\];/,
    replace: "const win = [...frontier.values()].sort((a, b) => b.seq - a.seq)[0];",
    testCmd: ['node', 'specs/verify-models.mjs'],
    expected: 'KILLED',
  },
];

const results = [];
let testGaps = 0;

for (const m of MUTANTS) {
  const abs = path.join(ROOT, m.module);
  const orig = fs.readFileSync(abs, 'utf8');
  if (!m.pattern.test(orig)) {
    throw new Error(`Mutant ${m.id} target snippet not found in ${m.module}`);
  }
  const mutated = orig.replace(m.pattern, m.replace);
  fs.writeFileSync(abs, mutated, 'utf8');
  let status;
  try {
    const res = spawnSync(m.testCmd[0], m.testCmd.slice(1), { cwd: ROOT, encoding: 'utf8' });
    status = res.status !== 0 ? 'KILLED' : m.expected === 'EQUIVALENT' ? 'SURVIVED_EQUIVALENT' : 'TEST_GAP';
  } finally {
    fs.writeFileSync(abs, orig, 'utf8');
  }
  if (status === 'TEST_GAP') testGaps++;
  results.push({ ...m, status });
}

const lines = [
  '# 关键模块变异审计报告（Guard / RollupPolicy / ProjectionPolicy）',
  '',
  '| 变异体编号 | 目标模块 | 审计结果 | 说明 |',
  '| :--- | :--- | :--- | :--- |',
  ...results.map((r) => {
    const note = r.status === 'KILLED' ? `被 \`${r.testCmd.join(' ')}\` 杀死` : r.equivalentReason ?? '发现真实测试盲区';
    return `| \`${r.id}\` | \`${r.module.includes('/dist/') ? r.module.replace('/dist/', '/src/').replace('.js', '.ts') : r.module}\` | **${r.status}** | ${note} |`;
  }),
  '',
  `- 总变异体：${results.length}（杀死 ${results.filter((r) => r.status === 'KILLED').length}，人工审计确认等价 ${results.filter((r) => r.status === 'SURVIVED_EQUIVALENT').length}，真实漏测 ${testGaps}）`,
];
fs.mkdirSync(path.dirname(AUDIT_MD), { recursive: true });
fs.writeFileSync(AUDIT_MD, lines.join('\n') + '\n', 'utf8');
console.log(`MUTANT AUDIT COMPLETE: ${results.filter((r) => r.status === 'KILLED').length} killed, ${results.filter((r) => r.status === 'SURVIVED_EQUIVALENT').length} audited equivalent, ${testGaps} TEST_GAP.`);
if (testGaps > 0) process.exit(1);
