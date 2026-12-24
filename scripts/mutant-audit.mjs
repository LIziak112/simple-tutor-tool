import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const reason = error => ({ code: error.code, message: error.message });

function classify({ testName, assertion }, { cases, summary }, processResult, registration) {
  const { exitCode, signal, stderr } = processResult;
  const tests = cases.filter(c => !c.suite);
  const matches = tests.filter(c => c.name === testName);
  const [target] = matches;
  const failures = cases.filter(c => c.failed && !c.skipped && c.error?.type !== 'subtestsFailed');
  const evidence = {
    ...processResult, tests: tests.length, matched: matches.length, assertions: 0,
    counts: summary?.counts, failures, matchedCases: matches,
  };
  const result = status => ({ ...evidence, status });
  if (signal || ![0, 1].includes(exitCode)) return result('ABNORMAL_EXIT');
  if (failures.some(c => ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(c.error?.code) ||
      (c.name !== testName && c.error?.name === 'SyntaxError')) ||
      (!summary && exitCode === 1 && /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError:/.test(stderr))) {
    return result('LOAD_ERROR');
  }
  if (!summary || summary.success !== (exitCode === 0)) return result('ABNORMAL_EXIT');
  if (summary.counts.cancelled) return result('CANCELLED');
  if (matches.length !== 1) return result('NOT_FOUND');
  if (target.skipped) return result('SKIPPED');
  if (failures.some(c => c !== target)) return result('UNRELATED_FAILURE');
  if (registration && (target.file !== registration.file || target.line !== registration.line ||
      target.column !== registration.column || target.nesting !== registration.nesting)) {
    return result(target.failed ? 'UNRELATED_FAILURE' : 'NOT_FOUND');
  }
  const proofs = target.diagnostics.filter(message => message === assertion.message).length;
  if (target.failed) {
    const { error } = target;
    if (exitCode !== 1 || summary.counts.failed !== 1 || error?.type !== 'testCodeFailure' ||
        !error.assertion || error.code !== assertion.code || !error.matchesMessage ||
        proofs !== 0) return result('UNRELATED_FAILURE');
    evidence.assertions = 1;
    return result('ASSERTION_FAILED');
  }
  if (exitCode !== 0) return result('UNRELATED_FAILURE');
  evidence.assertions = proofs;
  return result(evidence.assertions === 1 ? 'PASS' : 'NOT_FOUND');
}

function runProbe({ root, timeoutMs }, target, registration) {
  const [executable, ...args] = target.testCmd;
  const reporter = new URL('./mutant-reporter.mjs', import.meta.url);
  reporter.searchParams.set('message', target.assertion.message);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const start = performance.now();
  // 每次单独启动 Node，禁止再派生测试进程，超时后不会留下仍在使用变异源码的子进程。
  const evidence = {
    exitCode: null, signal: null, tests: 0, matched: 0, assertions: 0,
  };
  let child;
  try {
    child = spawnSync(executable, ['--test-isolation=none', '--test-reporter=' + reporter, ...args], {
      cwd: root, env, timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8',
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    return { ...evidence, status: 'SPAWN_ERROR', error: reason(error), durationMs: performance.now() - start };
  }
  Object.assign(evidence, {
    exitCode: child.status, signal: child.signal, durationMs: performance.now() - start,
    stderr: child.stderr?.slice(-2000) ?? '',
  });
  if (child.error) return {
    ...evidence, status: child.error.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'SPAWN_ERROR',
    error: reason(child.error),
  };
  let events = { cases: [] };
  if (child.output[3]) {
    try {
      events = JSON.parse(child.output[3]);
      return classify(target, events, evidence, registration);
    } catch (error) {
      return { ...evidence, status: 'REPORT_ERROR', error: reason(error) };
    }
  }
  return classify(target, events, evidence, registration);
}

function checkTarget({ root, writeSource, timeoutMs }, target, result) {
  if (!(target.pattern instanceof RegExp) || typeof target.replace !== 'string' ||
      !target.testName?.trim() || target.assertion?.code !== 'ERR_ASSERTION' || !target.assertion.message?.trim() ||
      !target.testCmd?.includes('--test') || !target.testCmd.some(arg => !arg.startsWith('-') && /\.[mc]?[jt]s$/.test(arg))) {
    return 'INVALID_TARGET';
  }
  const file = resolve(root, target.module);
  const local = relative(realpathSync(root), realpathSync(file));
  const stat = lstatSync(file);
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep) ||
      !stat.isFile() || stat.nlink !== 1) return 'TARGET_MISMATCH';
  const original = readFileSync(file);
  result.originalSha256 = digest(original);
  const source = original.toString('utf8');
  const pattern = target.pattern;
  const flags = pattern.global ? pattern.flags : pattern.flags + 'g';
  result.matches = Array.from(source.matchAll(new RegExp(pattern.source, flags))).length;
  if (result.matches !== 1 || !Buffer.from(source).equals(original)) return 'TARGET_MISMATCH';
  const changed = Buffer.from(source.replace(new RegExp(pattern), target.replace));
  if (original.equals(changed)) return 'TARGET_MISMATCH';
  result.mutantSha256 = digest(changed);
  const run = registration => runProbe({ root, timeoutMs }, target, registration);
  result.baseline = run();
  if (result.baseline.status !== 'PASS') return 'BASELINE_FAILED';
  const [registration] = result.baseline.matchedCases;
  try {
    writeSource(file, changed);
    if (!readFileSync(file).equals(changed)) throw new Error('写入后的字节与预期变异不符');
    result.mutant = run(registration);
  } catch (error) {
    result.error = reason(error);
  } finally {
    writeFileSync(file, original);
    result.restoredSha256 = digest(readFileSync(file));
    result.restored = result.restoredSha256 === result.originalSha256;
  }
  if (!result.restored) return 'RESTORE_ERROR';
  result.recovery = run(registration);
  if (result.recovery.status !== 'PASS') return 'RECOVERY_FAILED';
  if (!result.mutant) return 'WRITE_ERROR';
  if (result.mutant.status === 'ASSERTION_FAILED') {
    return target.expected === 'EQUIVALENT' ? 'EQUIVALENCE_FAILED' : 'KILLED';
  }
  if (result.mutant.status !== 'PASS') return result.mutant.status;
  return target.expected === 'EQUIVALENT' && target.equivalentReason?.trim()
    ? 'SURVIVED_EQUIVALENT' : 'TEST_GAP';
}

export function runAudit({ root, targets, rounds = 1, timeoutMs = 30_000, writeSource = writeFileSync }) {
  if (!Number.isSafeInteger(rounds) || rounds < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('轮数和超时时间必须为正整数');
  }
  const results = [];
  const roundDurationsMs = [];
  const started = performance.now();
  for (let round = 1; round <= rounds; round++) {
    const begin = performance.now();
    for (const target of targets) {
      const { id, module, testName, testCmd, assertion, expected, equivalentReason } = target;
      const result = {
        round, id, module, testName, testCmd, assertion, expected, equivalentReason,
        matches: 0, baseline: null, mutant: null, recovery: null, restored: false,
      };
      const start = performance.now();
      try {
        result.status = checkTarget({ root, timeoutMs, writeSource }, target, result);
      } catch (error) {
        result.error = reason(error);
        result.status = result.baseline?.status === 'PASS' && !result.restored ? 'RESTORE_ERROR' : 'TOOL_ERROR';
      }
      result.durationMs = performance.now() - start;
      results.push(result);
      if (result.status === 'RESTORE_ERROR') break;
    }
    roundDurationsMs.push(performance.now() - begin);
    if (results.at(-1)?.status === 'RESTORE_ERROR') break;
  }
  const ok = results.length > 0 && results.every(r =>
    (r.status === 'KILLED' && r.expected === 'KILLED') ||
    (r.status === 'SURVIVED_EQUIVALENT' && r.expected === 'EQUIVALENT'));
  return { exitCode: ok ? 0 : 1, results, roundDurationsMs, durationMs: performance.now() - started };
}
