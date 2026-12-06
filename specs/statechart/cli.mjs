#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO_ROOT, installLiveTsHooks, resolveRepoPath } from './live-ts-loader.mjs';

const CLI_FILE_PATH = fileURLToPath(import.meta.url);
const TARGET_ORDER = ['formal-ai-task', 'recovery-coordinator', 'scoped-event-outbox'];
const VALID_TARGETS = new Set([...TARGET_ORDER, 'all']);

function parseCliArgs(argv) {
  let positionalTarget = null, flagTarget = null, viewPath = null, outDir = null;
  let regression = false, selfAuditMutations = false, json = false;
  const takeVal = (flag, idx) => {
    const next = argv[idx + 1];
    return !next || next.startsWith('-') ? { err: `参数 ${flag} 缺少取值` } : { val: next.trim() };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--regression' || arg === '--ci-gate') regression = true;
    else if (arg === '--self-audit-mutations') selfAuditMutations = true;
    else if (arg === '--json') json = true;
    else if (arg.startsWith('--target=')) flagTarget = arg.slice(9).trim();
    else if (arg === '--target') { const r = takeVal(arg, i++); if (r.err) return { error: r.err }; flagTarget = r.val; }
    else if (arg.startsWith('--view=')) viewPath = arg.slice(7).trim();
    else if (arg === '--view') { const r = takeVal(arg, i++); if (r.err) return { error: r.err }; viewPath = r.val; }
    else if (arg.startsWith('--out=')) outDir = arg.slice(6).trim();
    else if (arg.startsWith('--out-dir=')) outDir = arg.slice(10).trim();
    else if (arg === '--out' || arg === '--out-dir') { const r = takeVal(arg, i++); if (r.err) return { error: r.err }; outDir = r.val; }
    else if (arg.startsWith('-')) return { error: `未知 CLI 参数: ${arg}` };
    else if (positionalTarget === null) positionalTarget = arg.trim();
    else return { error: `多余的位置参数: ${arg}` };
  }
  if (positionalTarget && flagTarget && positionalTarget !== flagTarget) {
    return { error: `位置参数目标 (${positionalTarget}) 与 --target (${flagTarget}) 冲突` };
  }
  const target = flagTarget ?? positionalTarget ?? 'all';
  if (!VALID_TARGETS.has(target)) return { error: `非法验证目标 "${target}"（可选: ${[...VALID_TARGETS].join(' | ')}）` };
  if (viewPath !== null && target === 'all') return { error: '--view 仅支持单目标验证，不能与 all 同时使用' };
  if (viewPath !== null && selfAuditMutations) return { error: '--view 不能与 --self-audit-mutations 同时使用' };
  return { target, viewPath, outDir, regression, selfAuditMutations, json, error: null };
}

async function loadCustomViewOrExit(viewArg) {
  const cwdCand = path.resolve(process.cwd(), viewArg);
  const absPath = fs.existsSync(cwdCand) ? cwdCand : resolveRepoPath(viewArg);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    process.stderr.write(`[statechart] 找不到 --view 文件: ${viewArg}\n`);
    process.exit(2);
  }
  let mod;
  try { mod = await import(pathToFileURL(absPath).href); } catch (err) {
    process.stderr.write(`[statechart] 加载 --view 模块失败 (${viewArg}): ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  if (mod.default && typeof mod.default === 'object' && !Array.isArray(mod.default)) return mod.default;
  if (mod.view && typeof mod.view === 'object' && !Array.isArray(mod.view)) return mod.view;
  const candidates = Object.values(mod).filter(
    (v) => v && typeof v === 'object' && !Array.isArray(v) && (typeof v.state === 'function' || 'title' in v),
  );
  if (candidates.length === 1) return candidates[0];
  process.stderr.write(`[statechart] --view 模块未导出合法的视图对象 (${viewArg})\n`);
  process.exit(2);
}

async function executeTarget(target, customView) {
  const opts = customView ? { view: customView } : {};
  if (target === 'formal-ai-task') return (await import('./formal-ai-task.model.mjs')).runFormalAiModelCheck(opts);
  if (target === 'recovery-coordinator') return (await import('./recovery-coordinator.model.mjs')).runRecoveryCoordinatorModelCheck(opts);
  return (await import('./scoped-event-outbox.model.mjs')).runScopedOutboxModelCheck(opts);
}

function writeTargetArtifacts(baseOutDir, res, isSingleTarget) {
  const resolvedBase = path.resolve(process.cwd(), baseOutDir);
  const targetDir = path.join(resolvedBase, res.name);
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'chart.mmd'), `${res.chartMmd}\n`, 'utf8');
  fs.writeFileSync(path.join(targetDir, 'report.md'), `${res.reportMd}\n`, 'utf8');
  if (isSingleTarget) {
    fs.writeFileSync(path.join(resolvedBase, 'chart.mmd'), `${res.chartMmd}\n`, 'utf8');
    fs.writeFileSync(path.join(resolvedBase, 'report.md'), `${res.reportMd}\n`, 'utf8');
  }
}

async function runSelfAuditMutations(targetFilter, jsonMode) {
  const { BUILTIN_SCRATCH_MUTATIONS } = await import('./mutations.mjs');
  const selected = targetFilter === 'all' ? BUILTIN_SCRATCH_MUTATIONS : BUILTIN_SCRATCH_MUTATIONS.filter((m) => m.target === targetFilter);
  const outcomes = [];
  for (const m of selected) {
    const t0 = performance.now();
    let mutatedSource = '', patchError = null;
    try {
      const raw = fs.readFileSync(resolveRepoPath(m.relFile), 'utf8');
      mutatedSource = m.applyMutation(raw);
      if (typeof mutatedSource !== 'string' || mutatedSource === raw) patchError = `变异未改变文件内容: ${m.relFile}`;
    } catch (err) { patchError = err instanceof Error ? err.message : String(err); }
    if (patchError) {
      outcomes.push({ id: m.id, target: m.target, expectedBrokenInvariantId: m.expectedBrokenInvariantId, caught: false, brokenInvariantIds: [], wallMs: Math.round(performance.now() - t0), error: patchError });
      if (!jsonMode) process.stderr.write(`✖ [MUT:${m.id}] 补丁应用失败: ${patchError}\n`);
      continue;
    }
    const child = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--experimental-transform-types', CLI_FILE_PATH, m.target, '--json'],
      { cwd: REPO_ROOT, env: { ...process.env, STATECHART_OVERLAY_JSON: JSON.stringify({ [m.relFile]: mutatedSource }) }, encoding: 'utf8' },
    );
    let brokenIds = [], firstActions = {};
    try {
      const tgt = JSON.parse(child.stdout || '{}')?.targets?.[0];
      brokenIds = tgt?.brokenInvariantIds ?? [];
      firstActions = tgt?.counterexampleFirstActions ?? {};
    } catch { /* ignore */ }
    const outboxProofOk =
      (m.id !== 'MUT-OUTBOX-5' || firstActions['INV-OUTBOX-5'] === 'scoped_inflight_dispose') &&
      (m.id !== 'MUT-OUTBOX-5B' || firstActions['INV-OUTBOX-5'] === 'unscoped_inflight_dispose');
    const caught = child.status === 1 && brokenIds.includes(m.expectedBrokenInvariantId) && outboxProofOk;
    const wallMs = Math.round(performance.now() - t0);
    outcomes.push({ id: m.id, target: m.target, relFile: m.relFile, expectedBrokenInvariantId: m.expectedBrokenInvariantId, caught, brokenInvariantIds: brokenIds, exitStatus: child.status, wallMs });
    if (!jsonMode) (caught ? process.stdout : process.stderr).write(`${caught ? '✔' : '✖'} [MUT:${m.id}] ${m.target} -> 期望违例 ${m.expectedBrokenInvariantId}，实测 [${brokenIds.join(', ')}] (${wallMs}ms)\n`);
  }
  const passedCount = outcomes.filter((o) => o.caught).length;
  if (!jsonMode) (passedCount === outcomes.length ? process.stdout : process.stderr).write(`[statechart:mutations] 真代码破防变异自审: ${passedCount}/${outcomes.length} 命中\n`);
  return { ok: passedCount === outcomes.length && outcomes.length > 0, passedCount, totalCount: outcomes.length, outcomes };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.error) { process.stderr.write(`[statechart] 参数错误: ${opts.error}\n`); process.exit(2); }

  let exitCode = 0;
  const targetSummaries = [];
  if (!opts.selfAuditMutations || opts.regression || Boolean(opts.outDir)) {
    const customView = opts.viewPath ? await loadCustomViewOrExit(opts.viewPath) : null;
    installLiveTsHooks();
    const targets = opts.target === 'all' ? TARGET_ORDER : [opts.target];
    const known = opts.regression ? JSON.parse(fs.readFileSync(resolveRepoPath('specs/statechart/known-findings.json'), 'utf8')) : null;

    for (const t of targets) {
      const res = await executeTarget(t, customView);
      if (res.exitCode === 2) {
        process.stderr.write(`[statechart:${t}] 视图完备性错误 (exit 2): ${res.errorMessage}\n`);
        process.exit(2);
      }
      if (opts.outDir) writeTargetArtifacts(opts.outDir, res, targets.length === 1);
      let targetOk = res.exitCode === 0, unexpectedNew = [], resolvedStale = [];
      if (opts.regression) {
        const expectedSet = new Set((known?.targets?.[t] ?? []).map((item) => item.invariantId));
        const actualSet = new Set(res.brokenInvariantIds);
        unexpectedNew = [...actualSet].filter((id) => !expectedSet.has(id)).sort();
        resolvedStale = [...expectedSet].filter((id) => !actualSet.has(id)).sort();
        targetOk = unexpectedNew.length === 0 && resolvedStale.length === 0;
        if (unexpectedNew.length > 0) process.stderr.write(`✖ [statechart:${t}] 新增未登记违例 (${unexpectedNew.join(', ')}): 请检查业务逻辑回归或运行 verify:statechart 查看反例。\n`);
        if (resolvedStale.length > 0) process.stderr.write(`✖ [statechart:${t}] 已登记缺陷不再复现 (${resolvedStale.join(', ')}): 缺陷已修复，请同步从 specs/statechart/known-findings.json 移除陈旧条目以锁死防回退门禁。\n`);
      }
      if (!targetOk) exitCode = 1;
      if (!opts.json) {
        process.stdout.write(`${targetOk ? '✔' : '✖'} [statechart:${t}] (${opts.regression ? 'regression' : 'strict'}) states=${res.statesExplored} transitions=${res.transitionsExplored} nodes=${res.chartStateCount} arrows=${res.visibleArrowCount} broken=[${res.brokenInvariantIds.join(', ')}] in ${res.wallMs}ms\n`);
      }
      targetSummaries.push({
        name: res.name, coveredFiles: res.coveredFiles, exitCode: res.exitCode, targetOk, wallMs: res.wallMs,
        statesExplored: res.statesExplored, transitionsExplored: res.transitionsExplored,
        chartStateCount: res.chartStateCount, visibleArrowCount: res.visibleArrowCount,
        hiddenActionCounts: res.hiddenActionCounts, brokenInvariantIds: res.brokenInvariantIds,
        counterexampleFirstActions: Object.fromEntries(res.counterexamples.map((cx) => [cx.invariantId, cx.steps[0]?.action ?? 'initial'])),
        unexpectedNew, resolvedStale,
      });
    }
  }

  let mutationSummary = null;
  if (opts.selfAuditMutations) {
    mutationSummary = await runSelfAuditMutations(opts.target, opts.json);
    if (!mutationSummary.ok) exitCode = 1;
  }
  if (opts.json) process.stdout.write(`${JSON.stringify({ exitCode, regression: opts.regression, targets: targetSummaries, mutations: mutationSummary }, null, 2)}\n`);
  process.exit(exitCode);
}

await main();
