import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAudit } from '../../scripts/mutant-audit.mjs';

const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url));
const original = Buffer.from("\uFEFFexport const score = 2;\r\nexport const count = 5;\r\nexport const subject = '数学';\r\n");
const clean = [2, 5];
const changed = [3, 5];
const pass = { status: 'PASS', exitCode: 0, tests: 1, matched: 1, assertions: 1 };
const killed = { status: 'ASSERTION_FAILED', exitCode: 1, tests: 1, matched: 1, assertions: 1 };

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

function project(t, scenario = 'normal') {
  const cwd = process.cwd();
  const context = process.env.NODE_TEST_CONTEXT;
  const root = mkdtempSync(join(fixtures, 'p03-tmp-'));
  const file = join(root, 'score.mjs');
  const log = join(root, 'history');
  t.after(() => {
    try {
      assert.deepEqual(readFileSync(file), original);
      assert.equal(process.cwd(), cwd);
      assert.equal(process.env.NODE_TEST_CONTEXT, context);
    } finally {
      assert.equal(dirname(root), fixtures);
      rmSync(root, { recursive: true, force: true });
    }
  });
  writeFileSync(file, original);
  writeFileSync(join(root, 'scenario.txt'), scenario);
  copyFileSync(join(fixtures, 'p03-probe.mjs'), join(root, 'probe.mjs'));
  const history = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { root, file, history };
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
  assert.deepEqual(history(), [clean, changed, clean]);
});

for (const mode of ['exact', 'native-diff']) {
  test(`精确断言 ${mode} 在变异后失败，原生差异和空行不影响识别`, async t => {
    const { root, history } = project(t, `always:${mode}`);
    const { exitCode, results } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 0);
    assert.partialDeepStrictEqual(results[0], {
      status: 'KILLED', baseline: pass, mutant: killed, recovery: pass, restored: true,
    });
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

for (const [mode, status] of [
  ['zero', 'NOT_FOUND'],
  ['other-name', 'NOT_FOUND'],
  ['duplicate', 'NOT_FOUND'],
  ['no-proof', 'NOT_FOUND'],
  ['borrowed-proof', 'NOT_FOUND'],
  ['skip', 'SKIPPED'],
  ['other-case', 'UNRELATED_FAILURE'],
  ['other-assertion', 'UNRELATED_FAILURE'],
  ['other-error', 'UNRELATED_FAILURE'],
  ['moved', 'UNRELATED_FAILURE'],
  ...unrelated.map(mode => [mode, 'UNRELATED_FAILURE']),
  ['load', 'LOAD_ERROR'],
  ['exit', 'ABNORMAL_EXIT'],
  ['signal', 'ABNORMAL_EXIT'],
  ['timeout', 'TIMEOUT'],
]) {
  test(`变异后的 ${mode} 归为 ${status}，恢复后重新核对原断言`, async t => {
    const { root, history } = project(t, `mutant:${mode}`);
    const changeCount = ['other-case', 'duplicate', 'other-name', 'after-proof'].includes(mode);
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

for (const mode of [...unrelated, 'moved']) {
  test(`恢复后 ${mode} 不能证明原断言通过`, async t => {
    const { root, history } = project(t, `recovery:${mode}`);
    const { results, exitCode } = await runAudit({ root, targets: [target()] });
    assert.equal(exitCode, 1);
    assert.partialDeepStrictEqual(results[0], {
      status: 'RECOVERY_FAILED', baseline: pass, mutant: killed, restored: true,
      recovery: {
        status: mode === 'moved' ? 'NOT_FOUND' : 'UNRELATED_FAILURE',
        exitCode: mode === 'moved' ? 0 : 1, tests: 1, matched: 1,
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
