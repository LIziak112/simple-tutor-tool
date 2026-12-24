import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAudit } from '../../scripts/mutant-audit.mjs';

const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url));
const helper = new URL('../../scripts/mutant-assertion.mjs', import.meta.url);
const original = Buffer.from("\uFEFFexport const score = 2;\r\nexport const count = 5;\r\nexport const subject = '数学';\r\n");
const clean = [2, 5];
const changed = [3, 5];
const pass = { status: 'PASS', exitCode: 0, tests: 1, matched: 1, assertions: 1 };
const killed = { status: 'ASSERTION_FAILED', exitCode: 1, tests: 1, matched: 1, assertions: 1 };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function target(overrides = {}) {
  return {
    id: 'Q03',
    module: 'score.mjs',
    pattern: /score = 2/,
    replace: 'score = 3',
    testCmd: [process.execPath, '--test', 'probe.mjs'],
    testName: 'score-case',
    assertion: { code: 'ERR_ASSERTION', message: 'Q03-score' },
    expected: 'KILLED',
    ...overrides,
  };
}

function probe(root, scenario, source = original) {
  const file = join(root, 'score.mjs');
  const log = join(root, 'history');
  writeFileSync(file, source);
  writeFileSync(join(root, 'scenario.txt'), scenario);
  writeFileSync(join(root, 'mutant-assertion.mjs'), `export * from ${JSON.stringify(helper.href)};\n`);
  copyFileSync(join(fixtures, 'p03-probe.mjs'), join(root, 'probe.mjs'));
  const history = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { root, file, history };
}

function project(t, scenario = 'normal') {
  const cwd = process.cwd();
  const context = process.env.NODE_TEST_CONTEXT;
  const root = mkdtempSync(join(fixtures, 'p03-tmp-'));
  t.after(() => {
    try {
      assert.deepEqual(readFileSync(join(root, 'score.mjs')), original);
      assert.equal(process.cwd(), cwd);
      assert.equal(process.env.NODE_TEST_CONTEXT, context);
    } finally {
      assert.equal(dirname(root), fixtures);
      rmSync(root, { recursive: true, force: true });
    }
  });
  return probe(root, scenario);
}

function checkProof(root, { baseline, mutant, recovery }, operator = 'strictEqual') {
  const { proof } = baseline;
  assert.partialDeepStrictEqual(proof, { message: 'Q03-score', operator, outcome: 'pass' });
  const file = proof.file.startsWith('file:') ? fileURLToPath(proof.file) : resolve(root, proof.file);
  assert.equal(file, join(root, 'probe.mjs'));
  const line = readFileSync(file, 'utf8').split(/\r?\n/)[proof.line - 1];
  const call = operator === '==' ? 'assertTargetOk(' : 'assertTarget(';
  assert.equal(line.indexOf(call) + 1, proof.column);
  assert.ok(proof.column > 0);
  assert.deepEqual(mutant.proof, { ...proof, outcome: 'fail' });
  assert.deepEqual(recovery.proof, proof);
}

test('仅在基线与恢复都命中断言、单点变异触发目标断言时计为拦截', async t => {
  const { root, history } = project(t);
  const { exitCode, results } = await runAudit({ root, targets: [target()] });
  assert.equal(exitCode, 0);
  assert.equal(results.length, 1);
  assert.partialDeepStrictEqual(results[0], {
    id: 'Q03', round: 1, matches: 1, status: 'KILLED',
    baseline: pass, mutant: killed, recovery: pass, restored: true,
  });
  checkProof(root, results[0]);
  assert.deepEqual(history(), [clean, changed, clean]);
});

test('严格相等断言能区分数字 2 和字符串 2', async t => {
  const { root, history } = project(t);
  const { results, exitCode } = await runAudit({ root, targets: [target({ replace: "score = '2'" })] });
  assert.equal(exitCode, 0);
  assert.partialDeepStrictEqual(results[0], {
    status: 'KILLED', baseline: pass, mutant: killed, recovery: pass, restored: true,
  });
  checkProof(root, results[0]);
  assert.deepEqual(history(), [clean, ['2', 5], clean]);
});

for (const mode of ['exact', 'native-diff']) {
  test(`精确断言 ${mode} 在变异后失败，原生差异和空行不影响识别`, async t => {
    const { root, history } = project(t, `always:${mode}`);
    const { exitCode, results } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 0);
    assert.partialDeepStrictEqual(results[0], {
      status: 'KILLED', baseline: pass, mutant: killed, recovery: pass, restored: true,
    });
    checkProof(root, results[0], mode === 'exact' ? '==' : 'strictEqual');
    const [{ error }] = results[0].mutant.failures;
    if (mode === 'exact') assert.equal(error.message, 'Q03-score');
    else {
      assert.ok(error.message.startsWith('Q03-score\n'));
      assert.ok(error.message.includes('数学\\n\\n3'));
      assert.ok(error.message.includes('数学\\n\\n2'));
    }
    assert.deepEqual(history(), [clean, changed, clean]);
  });
}

const unrelated = ['extra-line', 'blank-line', 'fake-diff', 'extra-line-with-diff', 'after-proof'];

for (const [mode, status, matched] of [
  ['wrong', 'ASSERTION_FAILED', 1],
  ...unrelated.map(mode => [mode, 'UNRELATED_FAILURE', 1]),
  ['zero', 'NOT_FOUND', 0],
  ['other-name', 'NOT_FOUND', 0],
  ['duplicate', 'NOT_FOUND', 2],
  ['no-proof', 'NOT_FOUND', 1],
  ['twice', 'NOT_FOUND', 1],
  ['borrowed-proof', 'NOT_FOUND', 1],
  ['skip', 'SKIPPED', 1],
]) {
  test(`基线 ${mode} 不能启动变异`, async t => {
    const { root, history } = project(t, `baseline:${mode}`);
    const { results, exitCode } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      status: 'BASELINE_FAILED', baseline: { status, matched }, mutant: null,
    });
    assert.deepEqual(history(), [clean]);
  });
}

test('缺少可执行文件时保留基线启动失败，不计为拦截', async t => {
  const { root, history } = project(t);
  const missing = target({ testCmd: [join(root, 'missing-node'), '--test', 'probe.mjs'] });
  const { results, exitCode } = await runAudit({ root, targets: [missing] });
  assert.equal(exitCode, 1);
  assert.partialDeepStrictEqual(results[0], {
    status: 'BASELINE_FAILED', baseline: { status: 'SPAWN_ERROR' }, mutant: null,
  });
  assert.deepEqual(history(), []);
});

for (const [name, patch, matches] of [
  ['未命中', { pattern: /score = 9/ }, 0],
  ['命中两处', { pattern: / = \d/ }, 2],
  ['字节未改变', { replace: 'score = 2' }, 1],
]) {
  test(`源码${name}时拒绝写入`, async t => {
    const { root, history } = project(t);
    let writes = 0;
    const { results, exitCode } = await runAudit({
      root, targets: [target(patch)], writeSource() { writes++; },
    });
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], { status: 'TARGET_MISMATCH', matches, mutant: null });
    assert.equal(writes, 0);
    assert.ok(history().every(([score, count]) => score === 2 && count === 5));
  });
}

const uncovered = { pattern: /count = 5/, replace: 'count = 9' };

for (const channel of ['stdout', 'diagnostic']) {
  test(`全局错误原文出现在 ${channel} 时，仍只计真实的指定断言失败`, async t => {
    const { root, history } = project(t, `always:${channel}`);
    const { results: [result], exitCode } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 0);
    assert.deepEqual(history(), [clean, changed, clean]);
    assert.partialDeepStrictEqual(result, {
      status: 'KILLED', baseline: pass, mutant: killed, recovery: pass,
      restored: true, restoredSha256: sha256(original),
    });
    checkProof(root, result);
    for (const probe of [result.baseline, result.mutant, result.recovery]) {
      assert.deepEqual(probe.globalErrors ?? [], []);
      const [{ diagnostics }] = probe.matchedCases;
      for (const event of ['uncaughtException', 'unhandledRejection']) {
        assert.equal(diagnostics.some(text => text.includes(event)), channel === 'diagnostic');
      }
    }
  });
}

const globalFailure = { status: 'UNRELATED_FAILURE', exitCode: 1, tests: 1, matched: 1, assertions: 0 };

for (const [kind, other] of [
  ['uncaughtException', 'unhandledRejection'],
  ['unhandledRejection', 'uncaughtException'],
]) {
  for (const [before, after] of [[kind, ''], ['', kind], [kind, other]]) {
    test(`目标断言失败，前有 ${before || '无'}，后有 ${after || '无'}，不能算拦截`, async t => {
      const { root, history } = project(t, `mutant:global:${before}:${after}`);
      const { results: [result], exitCode } = await runAudit({ root, targets: [target()] });
      const events = [before, 'ERR_ASSERTION', after].filter(Boolean);
      assert.deepEqual(history(), [clean, 'pass', changed, ...events, clean, 'pass']);
      assert.partialDeepStrictEqual(result, {
        baseline: pass, recovery: pass, restored: true, restoredSha256: sha256(original),
        mutant: { counts: { failed: 1, passed: 0 } },
      });
      assert.deepEqual(result.mutant.failures.map(f => f.error.code), ['ERR_ASSERTION']);
      assert.deepEqual([result.status, result.mutant.status, exitCode], ['UNRELATED_FAILURE', 'UNRELATED_FAILURE', 1]);
      assert.partialDeepStrictEqual(result.mutant, globalFailure);
      assert.deepEqual(result.mutant.globalErrors, [before, after].filter(Boolean));
    });
  }

  for (const [phase, expected, trace] of [
    ['baseline', 'BASELINE_FAILED', [clean, 'pass', kind]],
    ['mutant', 'UNRELATED_FAILURE', [clean, 'pass', [2, 9], 'pass', kind, clean, 'pass']],
    ['recovery', 'RECOVERY_FAILED', [clean, 'pass', changed, 'ERR_ASSERTION', clean, 'pass', kind]],
  ]) {
    test(`${phase} 断言通过后单独出现 ${kind}，整批失败且保留阶段`, async t => {
      const { root, history } = project(t, `${phase}:global::${kind}`);
      const targets = [target(phase === 'mutant' ? uncovered : {})];
      const { results: [result], exitCode } = await runAudit({ root, targets });
      assert.deepEqual(history(), trace);
      assert.equal(exitCode, 1);
      assert.partialDeepStrictEqual(result, {
        status: expected, restored: true, restoredSha256: sha256(original),
        baseline: phase === 'baseline' ? globalFailure : pass,
        mutant: phase === 'baseline' ? null : phase === 'mutant' ? globalFailure : killed,
        recovery: phase === 'baseline' ? null : phase === 'recovery' ? globalFailure : pass,
      });
      assert.partialDeepStrictEqual(result[phase].counts, { failed: 0, passed: 1 });
      assert.deepEqual(result[phase].globalErrors, [kind]);
    });
  }
}

for (const mode of ['count-first', 'branch-first', 'count-last']) {
  test(`同消息的 count 断言失败不能冒充 score 失败，${mode}`, async t => {
    const { root, history } = project(t, `always:${mode}`);
    const { results, exitCode } = await runAudit({ root, targets: [target(uncovered)] });
    assert.deepEqual(history(), [clean, [2, 9], clean]);
    assert.equal(results[0].status, 'UNRELATED_FAILURE');
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      baseline: pass, mutant: { status: 'UNRELATED_FAILURE', exitCode: 1, tests: 1, matched: 1 },
      recovery: pass, restored: true,
    });
  });
}

for (const mode of ['swallowed', 'operator']) {
  test(`同一位置的异常被替换或断言操作改变时不能计为拦截，${mode}`, async t => {
    const { root, history } = project(t, `always:${mode}`);
    const { results, exitCode } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      status: 'UNRELATED_FAILURE', baseline: pass, recovery: pass, restored: true,
      mutant: { status: 'UNRELATED_FAILURE', exitCode: 1, tests: 1, matched: 1 },
    });
    assert.deepEqual(history(), [clean, changed, clean]);
  });
}

for (const when of ['baseline', 'always']) {
  test(`普通诊断无法证明基线执行过目标断言，${when}`, async t => {
    const { root, history } = project(t, `${when}:diagnostic-only`);
    const { results, exitCode } = await runAudit({ root, targets: [target()] });
    assert.equal(results[0].status, 'BASELINE_FAILED');
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      baseline: { status: 'NOT_FOUND', exitCode: 0, tests: 1, matched: 1, assertions: 0 }, mutant: null,
    });
    assert.deepEqual(history(), [clean]);
  });
}

for (const phase of ['baseline', 'mutant', 'recovery']) {
  test(`测试在 ${phase} 擅改源码，保留首个异常摘要、恢复并中止后续目标`, async t => {
    const { root, history } = project(t, `${phase}:tamper`);
    const targets = [target(), target({ id: 'later' })];
    const { results, exitCode } = await runAudit({ root, targets });
    const expected = phase === 'mutant' ? Buffer.from(original.toString().replace('score = 2', 'score = 3')) : original;
    assert.equal(results[0].status, 'SOURCE_MODIFIED');
    assert.equal(exitCode, 1);
    assert.equal(results.length, 1);
    assert.partialDeepStrictEqual(results[0], {
      restored: true, restoredSha256: sha256(original), baseline: pass,
      mutant: phase === 'baseline' ? null : killed,
      pollution: {
        phase, module: 'score.mjs', expectedSha256: sha256(expected),
        observedSha256: sha256(Buffer.concat([expected, Buffer.from('// 意外写入\n')])),
      },
    });
    if (phase === 'baseline') assert.deepEqual(history(), [clean]);
    else if (phase === 'mutant' && !results[0].recovery) assert.deepEqual(history(), [clean, changed]);
    else {
      assert.partialDeepStrictEqual(results[0].recovery, pass);
      assert.deepEqual(history(), [clean, changed, clean]);
    }
  });
}

for (const order of ['before', 'after']) {
  test(`恢复测试擅改同批另一目标，核对${order === 'before' ? '已执行' : '尚未执行'}文件的原始字节`, async t => {
    const { root, history } = project(t, 'recovery:tamper-other');
    const dir = join(root, 'other');
    mkdirSync(dir);
    const bytes = Buffer.concat([original, Buffer.from('// 另一个目标\r\n')]);
    const other = probe(dir, 'normal', bytes);
    const sibling = target({ id: 'other', module: 'other/score.mjs', testCmd: [process.execPath, '--test', 'other/probe.mjs'] });
    const targets = order === 'before' ? [sibling, target()] : [target(), sibling];
    const { results, exitCode } = await runAudit({ root, targets });
    assert.equal(exitCode, 1);
    assert.deepEqual(readFileSync(other.file), bytes);
    assert.deepEqual(history(), [clean, changed, clean]);
    assert.deepEqual(other.history(), order === 'before' ? [clean, changed, clean] : []);
    assert.deepEqual(results.map(r => r.id), order === 'before' ? ['other', 'Q03'] : ['Q03']);
    assert.partialDeepStrictEqual(results.at(-1), {
      status: 'SOURCE_MODIFIED', baseline: pass, mutant: killed, recovery: pass,
      restored: true, restoredSha256: sha256(original),
      pollution: {
        phase: 'recovery', module: 'other/score.mjs', expectedSha256: sha256(bytes),
        observedSha256: sha256(Buffer.concat([bytes, Buffer.from('// 意外写入\n')])),
      },
    });
  });
}

for (const [mode, status] of [
  ['zero', 'NOT_FOUND'],
  ['other-name', 'NOT_FOUND'],
  ['duplicate', 'NOT_FOUND'],
  ['no-proof', 'NOT_FOUND'],
  ['diagnostic-only', 'NOT_FOUND'],
  ['twice', 'NOT_FOUND'],
  ['borrowed-proof', 'NOT_FOUND'],
  ['skip', 'SKIPPED'],
  ['other-case', 'UNRELATED_FAILURE'],
  ['other-assertion', 'UNRELATED_FAILURE'],
  ['other-error', 'UNRELATED_FAILURE'],
  ['moved', 'UNRELATED_FAILURE'],
  ['shifted', 'UNRELATED_FAILURE'],
  ...unrelated.map(mode => [mode, 'UNRELATED_FAILURE']),
  ['load', 'LOAD_ERROR'],
  ['exit', 'ABNORMAL_EXIT'],
  ['signal', 'ABNORMAL_EXIT'],
  ['timeout', 'TIMEOUT'],
]) {
  test(`变异后的 ${mode} 归为 ${status}，恢复后重新核对原断言`, async t => {
    const { root, history } = project(t, `mutant:${mode}`);
    const changeCount = ['other-case', 'duplicate', 'other-name', 'after-proof', 'twice'].includes(mode);
    const { results, exitCode } = await runAudit({
      root, targets: [target(changeCount ? uncovered : {})], timeoutMs: mode === 'timeout' ? 2000 : 10_000,
    });
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      status, baseline: pass, mutant: { status }, recovery: pass, restored: true,
    });
    if (mode === 'exit') assert.equal(results[0].mutant.exitCode, 19);
    if (mode === 'signal' && process.platform !== 'win32') assert.equal(results[0].mutant.signal, 'SIGTERM');
    if (mode === 'other-case') assert.equal(results[0].mutant.tests, 2);
    if (mode === 'zero') assert.equal(results[0].mutant.matched, 0);
    if (mode.endsWith('-proof')) assert.equal(results[0].mutant.assertions, 0);
    assert.deepEqual(history(), [clean, changeCount ? [2, 9] : changed, clean]);
  });
}

test('源码部分写入后报错仍按原始字节恢复，不能执行残缺模块', async t => {
  const { root, file, history } = project(t);
  let interrupted = false;
  const { results, exitCode } = await runAudit({
    root, targets: [target()],
    writeSource(path, contents) {
      assert.equal(path, file);
      if (interrupted) return writeFileSync(path, contents);
      writeFileSync(path, Buffer.from(contents).subarray(0, 9));
      interrupted = true;
      throw Object.assign(new Error('合成的磁盘写入故障'), { code: 'ENOSPC' });
    },
  });
  assert.equal(interrupted, true);
  assert.equal(exitCode, 1);
  assert.partialDeepStrictEqual(results[0], {
    status: 'WRITE_ERROR', baseline: pass, mutant: null, recovery: pass, restored: true,
  });
  assert.deepEqual(history(), [clean, clean]);
});

test('原始字节已还原但复跑失败时，目标断言失败也不能算拦截', async t => {
  const { root, history } = project(t, 'recovery:wrong');
  const { results, exitCode } = await runAudit({ root, targets: [target()] });
  assert.equal(exitCode, 1);
  assert.partialDeepStrictEqual(results[0], {
    status: 'RECOVERY_FAILED', baseline: pass, mutant: killed, recovery: { status: 'ASSERTION_FAILED' },
    restored: true,
  });
  assert.deepEqual(history(), [clean, changed, clean]);
});

for (const mode of [...unrelated, 'moved', 'shifted', 'diagnostic-only', 'twice']) {
  test(`恢复后 ${mode} 不能证明原断言通过`, async t => {
    const { root, history } = project(t, `recovery:${mode}`);
    const { results, exitCode } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      status: 'RECOVERY_FAILED', baseline: pass, mutant: killed, restored: true,
      recovery: {
        status: unrelated.includes(mode) ? 'UNRELATED_FAILURE' : 'NOT_FOUND',
        exitCode: unrelated.includes(mode) ? 1 : 0, tests: 1, matched: 1,
      },
    });
    assert.deepEqual(history(), [clean, changed, clean]);
  });
}

const equivalent = {
  replace: 'score = 1 + 1', expected: 'EQUIVALENT', equivalentReason: '常量 1 + 1 与 2 的值及类型相同',
};

test('已说明理由的等价项单列，不能归入拦截数', async t => {
  const { root, history } = project(t);
  const { results, exitCode } = await runAudit({ root, targets: [target(equivalent)] });
  assert.equal(exitCode, 0);
  assert.partialDeepStrictEqual(results[0], {
    status: 'SURVIVED_EQUIVALENT', baseline: pass, mutant: pass, recovery: pass, restored: true,
  });
  assert.deepEqual(history(), [clean, clean, clean]);
});

test('存活与无依据的等价声明都使整批失败，仍保留后续有效项', async t => {
  const { root, history } = project(t);
  const targets = [
    target({ ...uncovered, id: 'gap' }),
    target({ ...equivalent, id: 'unsupported', equivalentReason: ' ' }),
    target(),
  ];
  const { results, exitCode } = await runAudit({ root, targets });
  assert.equal(exitCode, 1);
  assert.deepEqual(results.map(r => [r.id, r.status]), [
    ['gap', 'TEST_GAP'], ['unsupported', 'TEST_GAP'], ['Q03', 'KILLED'],
  ]);
  assert.deepEqual(history(), [clean, [2, 9], clean, clean, clean, clean, clean, changed, clean]);
});

test('同一文件的各目标按轮次逐项执行，下一目标读到原始值', async t => {
  const { root, history } = project(t);
  const targets = [target(), target({ id: 'second', replace: 'score = 4' })];
  const { results, exitCode } = await runAudit({ root, targets, rounds: 2 });
  assert.equal(exitCode, 0);
  assert.deepEqual(results.map(r => [r.round, r.id, r.status]), [
    [1, 'Q03', 'KILLED'], [1, 'second', 'KILLED'], [2, 'Q03', 'KILLED'], [2, 'second', 'KILLED'],
  ]);
  const round = [clean, changed, clean, clean, [4, 5], clean];
  assert.deepEqual(history(), [...round, ...round]);
});
