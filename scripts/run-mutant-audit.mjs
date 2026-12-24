#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runAudit } from './mutant-audit.mjs';
import { targets } from './mutant-targets.mjs';

function median(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function report(audit, rounds) {
  const { results, exitCode, roundDurationsMs, durationMs } = audit;
  const counts = Object.entries(Object.groupBy(results, r => r.status))
    .map(([status, rows]) => status + ' ' + rows.length).join('，');
  const phase = probe => probe
    ? [probe.status, probe.exitCode ?? probe.signal ?? probe.error?.code, probe.tests, probe.matched, probe.assertions].join(' / ')
    : '未执行';
  const ms = value => value.toFixed(2);
  const lines = [
    '# 关键模块变异审计',
    '',
    `计划每轮 ${targets.length} 项，共 ${rounds} 轮。实际完成 ${results.length} 项。退出码 ${exitCode}。`,
    counts,
    '',
    '三次运行各列依次列出状态、退出码或信号、测试数、同名测试数和目标断言命中数。',
    '',
    '| 轮次 | 目标 | 源码命中 | 基线 | 变异 | 恢复 | 结果 | 总耗时 ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...results.map(r => `| ${r.round} | ${r.testName} | ${r.matches} | ${phase(r.baseline)} | ${phase(r.mutant)} | ${phase(r.recovery)} | ${r.status} | ${ms(r.durationMs)} |`),
    '',
    `各轮耗时为 ${roundDurationsMs.map(ms).join('、')} ms，整批耗时 ${ms(durationMs)} ms。`,
    exitCode === 0
      ? `每轮总耗时中位数为 ${ms(median(roundDurationsMs))} ms。各项耗时包括基线、变异、还原和复跑。`
      : '本批有未通过的目标，保留原始计时，不计入性能比较。',
    '',
    '| 目标 | 模块 | 核验范围与等价理由 | 中位耗时 ms | 峰值 ms |',
    '| --- | --- | --- | --- | --- |',
    ...targets.map(t => {
      const samples = results.filter(r => r.id === t.id).map(r => r.durationMs);
      const timing = exitCode === 0 ? ms(median(samples)) + ' | ' + ms(Math.max(...samples)) : '未计 | 未计';
      return `| ${t.id} | ${t.module} | ${t.intent}${t.equivalentReason ?? ''} | ${timing} |`;
    }),
    '',
    '## 逐项运行证据与源码摘要',
    '',
    '```json',
    JSON.stringify(audit, null, 2),
    '```',
    '',
  ];
  return { counts, markdown: lines.join('\n') };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { rounds: { type: 'string', default: '1' } } });
  if (!['1', '3'].includes(values.rounds)) throw new Error('请指定 --rounds=1 或 --rounds=3');
  const root = process.cwd();
  const rounds = Number(values.rounds);
  const audit = runAudit({ root, targets, rounds });
  const { counts, markdown } = report(audit, rounds);
  const dir = resolve(root, 'baselines');
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'mutant-audit.md'), markdown);
  for (const r of audit.results) {
    console.log(`第 ${r.round} 轮 ${r.id}  ${r.status}  ${r.durationMs.toFixed(2)} ms`);
  }
  console.log(`变异审计结束，${counts}。详见 baselines/mutant-audit.md`);
  process.exitCode = audit.exitCode;
}
