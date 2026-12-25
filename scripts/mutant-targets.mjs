const flow = 'packages/ownclass-l3/flow.mjs';
const run = 'packages/ownclass-l3/run.mjs';
const projections = 'packages/ownclass-l4/projections.mjs';

// 旧编号用于逐项对照原检查意图。迁移到新入口后，实际验证范围以具体用例为准。
export const targets = [
  {
    id: 'M01_guard_fail_open', module: flow,
    intent: '原鉴权未配置时拒绝访问。新视图要求身份带有有效角色，同空间同一学生也不能省略角色。',
    pattern: /ok\(teacher \|\| a\.role === 'student'\);/,
    replace: "ok(teacher || a.role === 'student' || a.role === undefined);",
  },
  {
    id: 'M02_guard_cross_namespace', module: flow,
    intent: '同一身份在原命名空间外无权读取。新视图按空间限制场次读取。',
    pattern: /WHERE r\.space=\? AND r\.id=\?/,
    replace: 'WHERE ? IS NOT NULL AND r.id=?',
  },
  {
    id: 'M03_rollup_self_authored_leak', module: 'packages/ownclass-l3/rollup.mjs',
    intent: '学生自评不能计入客观成绩。仅有自评时自动判分应为空。',
    pattern: /const scoreAuto = autoWin \? autoWin\.bp : null;/,
    replace: 'const scoreAuto = autoWin ? autoWin.bp : selfWin?.bp ?? null;',
  },
  {
    id: 'M04_rollup_pending_collapse', module: flow,
    intent: '已提交且没有有效裁决时应保留待判状态和空分。该状态与旧版的永久失败不同。',
    pattern: /pending = true;/,
    replace: 'pending = false;',
  },
  {
    id: 'M04legacy_rollup_unscorable_collapse', module: 'packages/kernel-core/dist/rollup-policy.js',
    intent: '仅作旧版过渡对照。判分永久失败后应保留 unscorable，不能归为答错。P36 前重审。',
    pattern: /else if \(resolvedUnits\.some\(\(u\) => u\.outcome === 'unscorable'\)\)/,
    replace: 'else if (false)',
    testFile: 'tests/gates/p03-mutant-legacy.test.mjs',
  },
  {
    id: 'M05_projection_blind_summary_leak', module: projections,
    intent: '学生已交卷并完成判分，未放榜时仍不可见结果汇总。',
    pattern: /isTeacher \|\| effectiveReleased(?=\s*\? \{\s*evaluationStatus: summary\.status)/,
    replace: 'true',
  },
  {
    id: 'M06_blind_plugin_unstripped', module: projections,
    intent: '原插件快照隔离转至学生交互视图。未放榜时槽位不披露判分、纪元和复核标志。',
    pattern: /isTeacher \|\| effectiveReleased(?=\s*\? \{ bp: s\.bp)/,
    replace: 'true',
  },
  {
    id: 'M06b_restricted_question_leak', module: projections,
    intent: '未放榜的学生只读公开题面，受限答案与题解不能进入视图。',
    pattern: /isTeacher \|\| effectiveReleased(?= \? locked\.restricted : locked\.public;)/,
    replace: 'true',
  },
  {
    id: 'M07_equivalent_sort_tiebreak', module: flow,
    intent: '同权裁决仍按序号降序取胜。',
    pattern: /b\.weight - a\.weight \|\| b\.seq - a\.seq/,
    replace: 'b.weight - a.weight || (b.seq >= a.seq ? b.seq - a.seq : -(a.seq - b.seq))',
    expected: 'EQUIVALENT',
    equivalentReason: '两个序号都是正安全整数，差值也在安全整数内。后者较小时交换两数再取负，差值和排序均不变。',
  },
  {
    id: 'M08_v22_3_1_extend_after_publish', module: run,
    intent: '发布后的过期实例不能因延期重新进入作答。',
    pattern: /if\(p==='LOCKED_EXPIRED'&&!state\.published\)/,
    replace: "if(p==='LOCKED_EXPIRED')",
  },
  {
    id: 'M09_v22_3_1_errata_withholds_unpublish', module: run,
    intent: '放榜后的自动判分勘误应撤榜并发出 Govern.RunUnpublished。',
    pattern: /if\(p==='RELEASED'\)\{/,
    replace: 'if(false){',
  },
  {
    id: 'M10_v22_3_2_view_leaks_unreleased_score', module: flow,
    intent: '未放榜时学生场次视图不能含有成绩或关联概念字段。',
    pattern: /if \(teacher \|\| row\.phase === 'RELEASED'\) \{/,
    replace: 'if (true) {',
  },
  {
    id: 'M11_v22_3_3_dag_stale_epoch_unfiltered', module: flow,
    intent: '对已勘误的槽位，过滤旧纪元的自动判分。',
    pattern: /if \(!e\.human && e\.epoch < epochs\[i\]\) continue;/,
    replace: 'if (false) continue;',
  },
  {
    id: 'M12_v22_3_3_dag_authority_weight_ignored', module: flow,
    intent: '模型穷举乱序与重复投递，后到的低权裁决不能抢占高权裁决。',
    pattern: /b\.weight - a\.weight \|\| b\.seq - a\.seq/,
    replace: 'b.seq - a.seq',
  },
].map(({ testFile = 'tests/gates/p03-mutant-behavior.test.mjs', ...target }) => {
  const testName = target.id.split('_', 1)[0];
  return {
    expected: 'KILLED', ...target, testName,
    testCmd: [process.execPath, '--test', '--test-name-pattern=^' + testName + '$', testFile],
    assertion: { code: 'ERR_ASSERTION', message: 'P03-' + testName },
  };
});
