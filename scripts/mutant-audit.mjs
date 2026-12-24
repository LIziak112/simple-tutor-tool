import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const reason = error => ({ code: error.code, message: error.message });

const samePosition = (a, b) => a.file === b.file && a.line === b.line && a.column === b.column;

function classify({ testName, assertion }, { cases, summary, globalErrors = [] }, processResult, registration) {
  const { exitCode, signal, stderr } = processResult;
  const tests = cases.filter(c => !c.suite);
  const matches = tests.filter(c => c.name === testName);
  const [target] = matches;
  const failures = cases.filter(c => c.failed && !c.skipped && c.error?.type !== 'subtestsFailed');
  const evidence = {
    ...processResult, tests: tests.length, matched: matches.length, assertions: 0,
    counts: summary?.counts, failures, globalErrors, matchedCases: matches,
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
  if (globalErrors.length || failures.some(c => c !== target)) return result('UNRELATED_FAILURE');
  const { proof } = target;
  if (!proof || proof.message !== assertion.message ||
      (registration && (!samePosition(target, registration) || target.nesting !== registration.nesting ||
        !samePosition(proof, registration.proof) || proof.operator !== registration.proof.operator))) {
    return result(target.failed ? 'UNRELATED_FAILURE' : 'NOT_FOUND');
  }
  const diagnostics = target.diagnostics.filter(message => message === assertion.message).length;
  if (target.failed) {
    const { error } = target;
    if (exitCode !== 1 || summary.counts.failed !== 1 || error?.type !== 'testCodeFailure' ||
        !error.assertion || error.code !== assertion.code || !error.matchesMessage ||
        proof.outcome !== 'fail' || diagnostics !== 0) return result('UNRELATED_FAILURE');
  } else {
    if (exitCode !== 0) return result('UNRELATED_FAILURE');
    if (proof.outcome !== 'pass' || diagnostics !== 1) return result('NOT_FOUND');
  }
  return { ...evidence, proof, assertions: 1, status: target.failed ? 'ASSERTION_FAILED' : 'PASS' };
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

function localFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) {
    throw Object.assign(new Error('目标不再是副本内的独立文件'), { code: 'TARGET_MISMATCH' });
  }
  return stat;
}

function readSource(file) {
  localFile(file);
  return readFileSync(file);
}

// 写入前再核对已打开的文件，禁止沿测试替换的链接截断其它文件。
function writeLocal(file, bytes) {
  if (realpathSync(dirname(file)) !== dirname(file)) throw new Error('目标目录已改变');
  if (!lstatSync(file, { throwIfNoEntry: false })) return writeFileSync(file, bytes, { flag: 'wx' });
  const stat = localFile(file);
  const fd = openSync(file, 'r+');
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) throw new Error('目标文件已改变');
    ftruncateSync(fd);
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

// 一次保存全批原件。后面的目标不能把前一次测试留下的内容当成自己的基线。
function snapshotSources(root, targets) {
  const sources = new Map();
  for (const { module } of targets) {
    if (sources.has(module)) continue;
    try {
      const directory = realpathSync(root);
      const file = resolve(directory, module);
      const local = relative(directory, file);
      if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) {
        sources.set(module, { status: 'TARGET_MISMATCH' });
        continue;
      }
      const original = readSource(file);
      sources.set(module, { module, file, original, sha256: digest(original) });
    } catch (error) {
      sources.set(module, { status: error.code === 'TARGET_MISMATCH' ? error.code : 'TOOL_ERROR', error: reason(error) });
    }
  }
  return sources;
}

function changedSources(sources, result, phase) {
  const dirty = [];
  for (const source of sources.values()) {
    if (source.status) continue;
    const { module, file, sha256 } = source;
    const current = file === sources.get(result.module).file;
    let observedSha256 = null;
    try {
      observedSha256 = digest(readSource(file));
    } catch (error) {
      result.error ??= reason(error);
    }
    if (current) result.restoredSha256 = observedSha256;
    const expectedSha256 = phase === 'mutant' && current ? result.mutantSha256 : sha256;
    if (phase && observedSha256 !== expectedSha256) {
      result.pollution ??= { phase, module, expectedSha256, observedSha256 };
    }
    if (observedSha256 !== sha256) dirty.push(source);
  }
  return dirty;
}

function finishPhase(sources, result, phase) {
  const dirty = changedSources(sources, result, phase);
  for (const { file, original } of dirty) {
    try {
      writeLocal(file, original);
    } catch (error) {
      result.error ??= reason(error);
    }
  }
  result.restored = !dirty.length || changedSources(sources, result).length === 0;
  if (!result.restored) return 'RESTORE_ERROR';
  if (result.pollution) return 'SOURCE_MODIFIED';
}

function checkTarget({ root, writeSource, timeoutMs, sources }, target, result) {
  if (!(target.pattern instanceof RegExp) || typeof target.replace !== 'string' ||
      !target.testName?.trim() || target.assertion?.code !== 'ERR_ASSERTION' || !target.assertion.message?.trim() ||
      !target.testCmd?.includes('--test') || !target.testCmd.some(arg => !arg.startsWith('-') && /\.[mc]?[jt]s$/.test(arg))) {
    return 'INVALID_TARGET';
  }
  const { file, original, sha256, status, error } = sources.get(target.module);
  if (status) {
    result.error = error;
    return status;
  }
  result.originalSha256 = sha256;
  const source = original.toString('utf8');
  const pattern = target.pattern;
  const flags = pattern.global ? pattern.flags : pattern.flags + 'g';
  result.matches = Array.from(source.matchAll(new RegExp(pattern.source, flags))).length;
  if (result.matches !== 1 || !Buffer.from(source).equals(original)) return 'TARGET_MISMATCH';
  const changed = Buffer.from(source.replace(new RegExp(pattern), target.replace));
  if (original.equals(changed)) return 'TARGET_MISMATCH';
  result.mutantSha256 = digest(changed);
  for (const phase of ['baseline', 'mutant', 'recovery']) {
    let fault;
    try {
      if (phase === 'mutant') {
        writeSource(file, changed);
        if (digest(readSource(file)) !== result.mutantSha256) throw new Error('写入后的字节与预期变异不符');
      }
      result[phase] = runProbe({ root, timeoutMs }, target, result.baseline?.matchedCases[0]);
    } catch (error) {
      if (phase !== 'mutant') throw error;
      result.error = reason(error);
    } finally {
      fault = finishPhase(sources, result, result[phase] ? phase : undefined);
    }
    if (fault) return fault;
    if (phase === 'baseline' && result.baseline.status !== 'PASS') return 'BASELINE_FAILED';
  }
  if (result.recovery.status !== 'PASS') return 'RECOVERY_FAILED';
  if (!result.mutant) return 'WRITE_ERROR';
  if (result.mutant.status === 'ASSERTION_FAILED') {
    return target.expected === 'EQUIVALENT' ? 'EQUIVALENCE_FAILED' : 'KILLED';
  }
  if (result.mutant.status !== 'PASS') return result.mutant.status;
  return target.expected === 'EQUIVALENT' && target.equivalentReason?.trim()
    ? 'SURVIVED_EQUIVALENT' : 'TEST_GAP';
}

export function runAudit({ root, targets, rounds = 1, timeoutMs = 30_000, writeSource = writeLocal }) {
  if (!Number.isSafeInteger(rounds) || rounds < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('轮数和超时时间必须为正整数');
  }
  const results = [];
  const roundDurationsMs = [];
  const started = performance.now();
  const sources = snapshotSources(root, targets);
  const stopped = () => ['RESTORE_ERROR', 'SOURCE_MODIFIED'].includes(results.at(-1)?.status);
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
        result.status = checkTarget({ root, timeoutMs, writeSource, sources }, target, result);
      } catch (error) {
        result.error = reason(error);
        result.status = result.baseline?.status === 'PASS' && !result.restored ? 'RESTORE_ERROR' : 'TOOL_ERROR';
      }
      result.durationMs = performance.now() - start;
      results.push(result);
      if (stopped()) break;
    }
    roundDurationsMs.push(performance.now() - begin);
    if (stopped()) break;
  }
  const ok = results.length > 0 && results.every(r =>
    (r.status === 'KILLED' && r.expected === 'KILLED') ||
    (r.status === 'SURVIVED_EQUIVALENT' && r.expected === 'EQUIVALENT'));
  return { exitCode: ok ? 0 : 1, results, roundDurationsMs, durationMs: performance.now() - started };
}
