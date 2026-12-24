import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = new URL('../../scripts/run-e2e-nobuild.mjs', import.meta.url);
const sample = 'probe.test.mjs';
const isolated = 'tests/e2e/ai-policy-and-connection-diagnostics.test.mjs';
const success = "test('real case', () => assert.equal(1 + 1, 2));";
const fault = "test('P02_ASSERTION', () => assert.fail('P02_FAILURE_DETAIL'));";
const parent = (body) => `test('parent', async t => { await t.test('nested', sub => { ${body} }); });`;
const healthy = parent('assert.equal(2, 2);');
const skipped = parent("sub.skip('P02_NESTED_SKIP');");
const markedSuccess = `
  import { appendFileSync } from 'node:fs';
  test('independent case', () => { assert.ok(true); appendFileSync('ran-good', '1'); });
`;
const trace = `
  import { appendFileSync, existsSync } from 'node:fs';
  import { setTimeout as delay } from 'node:timers/promises';
  const mark = (step) => appendFileSync('steps', step);
`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'oc-p02-e2e-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  function write(file, body) {
    const target = join(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "import test, { describe, it } from 'node:test';\nimport assert from 'node:assert/strict';\n" + body);
  }

  function execute(args, status) {
    // 隔离父测试的 NODE_TEST_CONTEXT，否则内层 node --test 会拒绝执行。
    const result = spawnSync(process.execPath, args, {
      cwd, encoding: 'utf8', timeout: 30_000,
      env: { SystemRoot: process.env.SystemRoot, NODE_DISABLE_COMPILE_CACHE: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  }

  function api(files, options = {}) {
    const program = `
      import { runE2eNobuild } from ${JSON.stringify(runner.href)};
      const summary = await runE2eNobuild(JSON.parse(process.argv[1]));
      console.log(JSON.stringify(summary));
    `;
    const args = JSON.stringify({ quiet: true, timeoutMs: 10_000, files, ...options });
    return JSON.parse(execute(['--input-type=module', '--eval', program, args], 0).stdout);
  }

  function cli(files, status, ...options) {
    return execute([fileURLToPath(runner), '--timeout-ms=10000', '--files=' + files.join(','), ...options], status);
  }
  return { cwd, write, api, cli };
}

function assertCounts(summary, expected, totalFiles = Object.keys(expected).length) {
  const files = Object.keys(expected).sort();
  assert.equal(summary.totalFiles, totalFiles);
  assert.equal(summary.completedFiles, files.length);
  assert.deepEqual(summary.results.map((r) => r.file).sort(), files);
  const failures = [];
  const totals = { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 };
  for (const record of summary.results) {
    const counts = { pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0, ...expected[record.file] };
    const tests = counts.pass + counts.fail + counts.skipped + counts.cancelled + counts.todo;
    const ok = tests > 0 && counts.pass === tests;
    if (!ok) failures.push(record.file);
    assert.equal(record.ok, ok, record.file);
    assert.equal(record.code === 0, ok, record.file);
    for (const [key, value] of Object.entries({ tests, ...counts })) {
      assert.equal(record[key], value, record.file + ' ' + key);
      totals[key] += value;
    }
  }
  assert.equal(summary.ok, totalFiles > 0 && failures.length === 0 && files.length === totalFiles);
  assert.equal(summary.passedFiles, files.length - failures.length);
  assert.equal(summary.failedFiles, failures.length);
  assert.deepEqual(summary.failures.map((r) => r.file).sort(), failures.sort());
  assert.equal(summary.totalTests, totals.tests);
  assert.equal(summary.passedTests, totals.pass);
  assert.equal(summary.failedTests, totals.fail);
  assert.equal(summary.skippedTests, totals.skipped);
  assert.equal(summary.cancelledTests, totals.cancelled);
  assert.equal(summary.todoTests, totals.todo);
}

function assertBreakdown({ stdout, stderr }, expected) {
  const lines = (stdout + '\n' + stderr).split(/\r?\n/);
  const labels = Object.entries(expected).map(([label, count]) =>
    new RegExp(`\\b(?:${label}\\s*[:=]?\\s*${count}|${count}\\s+${label})\\b`, 'i'));
  assert.ok(lines.some((line) => labels.every((pattern) => pattern.test(line))), stdout + stderr);
}

test('Q02 正常子测试能通过，真实断言失败后修复能恢复', (t) => {
  const { write, api, cli } = fixture(t);
  write(sample, healthy);
  const before = cli([sample], 0);
  assert.match(before.stdout, /✔ \[1\/1\] probe\.test\.mjs \(2 pass, \d+ms\)/);
  assert.match(before.stdout, /✔ \[e2e:nobuild\] 1\/1 files passed \(2\/2 tests, maxWorkers=1\/1\)/);
  write(sample, fault);
  const failed = api([sample]);
  assert.equal(failed.ok, false);
  assert.equal(failed.failedTests, 1);
  assert.equal(failed.passedTests, 0);
  assert.match(failed.failures[0].output, /P02_FAILURE_DETAIL/);
  write(sample, healthy);
  const after = api([sample]);
  assert.equal(after.ok, true);
  assert.equal(after.passedTests, 2);
  assert.equal(after.failedTests, 0);
});

test('Q02 子测试跳过时逐文件记录与总计均只算一个通过', (t) => {
  const { write, api } = fixture(t);
  write(sample, skipped);
  const blocked = api([sample]);
  write(sample, healthy);
  const restored = api([sample]);
  assertCounts(blocked, { [sample]: { pass: 1, skipped: 1 } });
  assertCounts(restored, { [sample]: { pass: 2 } });
});

test('Q02 子测试跳过时 CLI 非零退出且区分跳过和失败', (t) => {
  const { write, cli } = fixture(t);
  write(sample, skipped);
  const blocked = cli([sample], 1);
  assert.match(blocked.stderr, /✖ \[1\/1\] probe\.test\.mjs failed \(exit=\d+, \d+ms\)/);
  assert.match(blocked.stderr, /P02_NESTED_SKIP/);
  assert.match(blocked.stdout, /✖ \[e2e:nobuild\] 0\/1 files passed \(1\/2 tests, maxWorkers=1\/1\)/);
  assertBreakdown(blocked, { skipped: 1, cancelled: 0, todo: 0, failed: 0 });
  write(sample, healthy);
  assert.match(cli([sample], 0).stdout, /1\/1 files passed \(2\/2 tests,/);
});

test('Q02 待办无论是否触发断言都不能记作通过或失败', (t) => {
  const { write, api } = fixture(t);
  write(sample, `test.todo('later'); test('partial', { todo: 'later' }, () => assert.fail('P02_TODO'));`);
  assertCounts(api([sample]), { [sample]: { todo: 2 } });
});

test('Q02 预先取消的用例不能记作业务失败', (t) => {
  const { write, api } = fixture(t);
  write(sample, `test('cancelled', { signal: AbortSignal.abort() }, () => assert.fail('must not run'));`);
  assertCounts(api([sample]), { [sample]: { cancelled: 1 } });
});

test('Q02 整组跳过须单独留据，不能推算出未注册的子测试数', (t) => {
  const { write, api } = fixture(t);
  write(sample, `
    ${success}
    describe.skip('blocked suite', () => {
      it('unregistered one', () => assert.fail());
      it('unregistered two', () => assert.fail());
    });
  `);
  const summary = api([sample]);
  assert.equal(summary.ok, false);
  assert.equal(summary.failedFiles, 1);
  assert.equal(summary.totalTests, 1);
  assert.equal(summary.passedTests, 1);
  assert.equal(summary.failedTests, 0);
  assert.equal(summary.skippedTests, 0);
  const [record] = summary.results;
  assert.equal(record.ok, false);
  assert.ok(record.suiteIssues.some((s) => s.name === 'blocked suite' && s.status === 'skipped'));
});

test('Q02 同名文件分池，保留独立成功项、组内失败及三类未完成项', (t) => {
  const { write, api, cli } = fixture(t);
  const other = 'other/ai-policy-and-connection-diagnostics.test.mjs';
  const files = [isolated, other, sample];
  write(isolated, success);
  write(other, `
    describe('group', () => {
      it('success', () => assert.ok(true));
      it('failure', () => assert.fail('P02_MIXED'));
      it.skip('skip', () => {});
      it.todo('todo');
    });
  `);
  write(sample, `test('aborted', { signal: AbortSignal.abort(new Error('cancelled by fixture')) }, () => {});`);
  const summary = api(files, { concurrency: 2 });
  assert.equal(summary.maxActiveWorkers, 2);
  assert.equal(summary.workerLimit, 2);
  assert.match(summary.results.find((r) => r.file === other).output, /P02_MIXED/);
  assertCounts(summary, {
    [isolated]: { pass: 1 }, [other]: { pass: 1, fail: 1, skipped: 1, todo: 1 }, [sample]: { cancelled: 1 },
  });
  const mixed = cli(files, 1, '--concurrency=2');
  assert.match(mixed.stdout, /1\/3 files passed \(2\/6 tests, maxWorkers=2\/2\)/);
  assert.match(mixed.stderr, /P02_MIXED/);
  assertBreakdown(mixed, { skipped: 1, cancelled: 1, todo: 1, failed: 1 });
});

test('Q02 空清单和缺失文件必须明确报错', (t) => {
  const { api, cli } = fixture(t);
  assert.match(cli([], 1).stderr, /Matched 0 test files/);
  assert.match(cli([sample], 1).stderr, /does not exist: probe\.test\.mjs/);
  assertCounts(api([]), {});
});

for (const [name, source, diagnostic] of [
  ['空入口', 'export {};'],
  ['提前正常退出', 'process.exit(0);'],
  ['进程异常退出', "console.error('P02_EXIT'); process.exit(42);", /P02_EXIT/],
]) {
  test('Q02 ' + name + '不能代替业务断言，同文件名的真实用例可正常执行', (t) => {
    const { write, api } = fixture(t);
    write(sample, source);
    const broken = api([sample]);
    write(sample, `test('probe.test.mjs', () => assert.equal(3, 3));`);
    const restored = api([sample]);
    assert.equal(restored.ok, true);
    assert.equal(restored.passedTests, 1);
    if (diagnostic) assert.match(broken.results[0].output, diagnostic);
    assertCounts(broken, { [sample]: {} });
    assertCounts(restored, { [sample]: { pass: 1 } });
  });
}

test('Q02 --bail 只统计已运行的文件，修复后能运行原排队文件', (t) => {
  const { cwd, write, api, cli } = fixture(t);
  const files = [isolated, sample];
  const marker = join(cwd, 'executed');
  write(isolated, fault);
  write(sample, `import { writeFileSync } from 'node:fs'; test('queued', () => writeFileSync('executed', 'yes'));`);
  const stopped = api(files, { bail: true, concurrency: 1 });
  const blocked = cli(files, 1, '--bail', '--concurrency=1');
  assert.match(blocked.stdout, /\[BAILED\] 0\/2 files passed \(0\/1 tests,/);
  assert.equal(existsSync(marker), false);
  assert.equal(stopped.bailed, true);
  assert.match(stopped.results[0].output, /P02_ASSERTION/);
  write(isolated, success);
  const restored = api(files, { bail: true, concurrency: 1 });
  assert.equal(existsSync(marker), true);
  assert.equal(restored.bailed, false);
  assertCounts(stopped, { [isolated]: { fail: 1 } }, 2);
  assertCounts(restored, { [isolated]: { pass: 1 }, [sample]: { pass: 1 } });
});

test('Q02 批次加载中断时保留工具异常，不能补造通过或失败用例', (t) => {
  const { cwd, write, api } = fixture(t);
  const second = 'second.test.mjs';
  write(sample, "console.error('P02_BATCH_EXIT'); process.exit(42);");
  write(second, markedSuccess);
  const broken = api([sample, second]);
  const marker = join(cwd, 'ran-good');
  const executed = existsSync(marker) ? 1 : 0;
  if (executed) assert.equal(readFileSync(marker, 'utf8'), '1');
  assert.equal(broken.ok, false);
  assert.equal(broken.totalFiles, 2);
  assert.equal(broken.passedFiles, executed);
  assert.equal(broken.totalTests, executed);
  assert.equal(broken.passedTests, executed);
  assert.equal(broken.failedTests, 0);
  assert.ok(broken.failures.some((r) => r.file === sample && r.runnerError && r.output.includes('P02_BATCH_EXIT')));
  if (executed) assertCounts(broken, { [sample]: {}, [second]: { pass: 1 } });
  write(sample, success);
  assertCounts(api([sample, second]), { [sample]: { pass: 1 }, [second]: { pass: 1 } });
});

test('Q02 同批两个文件启动都异常，各留原因，逻辑用例总数为零', (t) => {
  const { write, api } = fixture(t);
  const second = 'second.test.mjs';
  write(sample, "console.error('P02_FIRST_EXIT'); process.exit(42);");
  write(second, "console.error('P02_SECOND_EXIT'); process.exit(43);");
  const broken = api([sample, second]);
  assertCounts(broken, { [sample]: {}, [second]: {} });
  for (const [file, reason] of [[sample, 'P02_FIRST_EXIT'], [second, 'P02_SECOND_EXIT']]) {
    const failure = broken.failures.find((r) => r.file === file);
    assert.ok(failure.runnerError && failure.output.includes(reason), file);
  }
});

test('Q02 入口在注册测试后抛错时不能过关，同批有效文件仍须执行', (t) => {
  const { cwd, write, api, cli } = fixture(t);
  const second = 'second.test.mjs';
  const files = [sample, second];
  write(sample, `
    import { writeFileSync } from 'node:fs';
    test('registered', () => writeFileSync('ran-broken', 'yes'));
    throw new Error('P02_AFTER_REGISTER');
  `);
  write(second, markedSuccess);
  const broken = api(files);
  assert.equal(broken.ok, false);
  assertCounts(broken, { [sample]: {}, [second]: { pass: 1 } });
  assert.ok(broken.failures[0].runnerError);
  assert.match(broken.failures[0].output, /P02_AFTER_REGISTER/);
  const blocked = cli(files, 1);
  assert.match(blocked.stderr, /P02_AFTER_REGISTER/);
  assert.match(blocked.stdout, /1\/2 files passed \(1\/1 tests,/);
  assert.equal(existsSync(join(cwd, 'ran-broken')), false);
  assert.equal(readFileSync(join(cwd, 'ran-good'), 'utf8'), '11');
  write(sample, success);
  assertCounts(api(files), { [sample]: { pass: 1 }, [second]: { pass: 1 } });
});

test('Q02 同批有效文件不能替空入口过关', (t) => {
  const { cwd, write, api } = fixture(t);
  const second = 'second.test.mjs';
  write(sample, markedSuccess);
  write(second, 'export {};');
  const summary = api([sample, second]);
  assert.equal(readFileSync(join(cwd, 'ran-good'), 'utf8'), '1');
  assert.equal(summary.ok, false);
  assert.equal(summary.totalTests, 1);
  assertCounts(summary, { [sample]: { pass: 1 }, [second]: {} });
});

test('Q02 --bail 遇待办时，已执行的同批失败不能丢失，未执行的不得计入完成', (t) => {
  const { cwd, write, api } = fixture(t);
  const second = 'second.test.mjs';
  const files = [sample, second];
  write(sample, "test.todo('pending', () => assert.fail('P02_TODO'));");
  write(second, `
    import { appendFileSync } from 'node:fs';
    test('P02_AFTER_TODO', () => { appendFileSync('ran-bad', '1'); assert.fail('P02_REAL_FAILURE'); });
  `);
  const stopped = api(files, { bail: true, concurrency: 1 });
  const marker = join(cwd, 'ran-bad');
  const ran = existsSync(marker);
  assert.equal(stopped.bailed, true);
  assert.equal(stopped.completedFiles, ran ? 2 : 1);
  assertCounts(stopped, { [sample]: { todo: 1 }, ...(ran ? { [second]: { fail: 1 } } : {}) }, 2);
  if (ran) assert.equal(readFileSync(marker, 'utf8'), '1');
  const complete = api(files, { bail: false, concurrency: 1 });
  assert.equal(readFileSync(marker, 'utf8'), ran ? '11' : '1');
  assertCounts(complete, { [sample]: { todo: 1 }, [second]: { fail: 1 } });
  assert.match(complete.failures.find((r) => r.file === second).output, /P02_REAL_FAILURE/);
});

test('Q02 同批超时保留先前通过项与明确失败，不把没启动的尾文件算作完成', (t) => {
  const { cwd, write, api } = fixture(t);
  const first = 'a.test.mjs';
  const slow = 'b.test.mjs';
  const last = 'c.test.mjs';
  write(first, trace + "test('finished', () => mark('A'));");
  write(slow, trace + `
    test('P02_FAIL_BEFORE_TIMEOUT', () => { mark('B'); assert.fail('P02_RED'); });
    test('interrupted', async () => { mark('C'); await delay(12_000); mark('D'); });
  `);
  write(last, trace + "test('unstarted', () => mark('E'));");
  const summary = api([first, slow, last], { timeoutMs: 5_000, concurrency: 1 });
  assert.equal(readFileSync(join(cwd, 'steps'), 'utf8'), 'ABC', '必须先完成前两项且已进入慢用例');
  assert.equal(summary.bailed, false);
  assertCounts(summary, { [first]: { pass: 1 }, [slow]: { fail: 1 } }, 3);
  const [interrupted] = summary.failures;
  assert.equal(interrupted.code, 124);
  assert.match(interrupted.runnerError, /timeout/i);
  assert.match(interrupted.output, /P02_FAIL_BEFORE_TIMEOUT/);
});

test('Q02 单文件 --bail 阻止等待中的用例完成和后续用例启动', (t) => {
  const { cwd, write, api } = fixture(t);
  write(sample, trace + `
    test('P02_STOP_HERE', () => { mark('A'); assert.fail('P02_STOP_HERE'); });
    test('pending', async () => { mark('B'); await delay(2_000); mark('C'); });
    test('unstarted', () => mark('D'));
  `);
  const stopped = api([sample], { bail: true });
  assert.match(readFileSync(join(cwd, 'steps'), 'utf8'), /^AB?$/);
  assert.equal(stopped.bailed, true);
  assert.equal(stopped.failedTests, 1);
  assert.equal(stopped.passedTests, 0);
  assert.match(stopped.failures[0].output, /P02_STOP_HERE/);
});

test('Q02 并发 --bail 按实际发生的断言核对失败，不能再启动排队文件', (t) => {
  const { cwd, write, api } = fixture(t);
  const queued = 'z.test.mjs';
  write(isolated, trace + `
    test('P02_PEER', async () => {
      for (let i = 0; i < 250 && !existsSync('steps'); i++) await delay(20);
      assert.ok(existsSync('steps'), '其他文件未启动');
      await delay(150);
      mark('A');
      assert.fail('P02_PEER');
    });
  `);
  write(sample, trace + `
    test('P02_ALREADY_FAILED', () => { mark('B'); assert.fail('P02_ALREADY_FAILED'); });
    test('pending', async () => { mark('C'); await delay(2_000); mark('D'); });
  `);
  write(queued, trace + "test('queued', () => mark('E'));");
  const stopped = api([isolated, sample, queued], { bail: true, concurrency: 2 });
  const steps = readFileSync(join(cwd, 'steps'), 'utf8');
  assert.match(steps, /^[ABC]+$/);
  assert.ok(steps.includes('B'));
  assert.equal(new Set(steps).size, steps.length);
  assert.equal(stopped.bailed, true);
  assert.equal(stopped.maxActiveWorkers, 2);
  assert.equal(stopped.totalFiles, 3);
  assert.equal(stopped.results.some((r) => r.file === queued), false);
  const failed = steps.includes('A') ? [isolated, sample] : [sample];
  assert.equal(stopped.failedTests, failed.length);
  assert.deepEqual(stopped.results.filter((r) => r.fail === 1).map((r) => r.file).sort(), failed.sort());
  assert.match(stopped.failures.find((r) => r.file === sample).output, /P02_ALREADY_FAILED/);
});

test('Q02 同批多个文件未通过时，CLI 按相对路径各输出一行分类，并独立汇总', (t) => {
  const { write, cli } = fixture(t);
  const left = 'left/shared.test.mjs';
  const right = 'right/shared.test.mjs';
  const cancelled = 'cancelled.test.mjs';
  write(left, `
    test('same label', () => assert.ok(true));
    test.skip('skip one');
    test.skip('skip two');
  `);
  write(right, `
    test('same label', () => assert.fail('P02_FILE_FAILURE'));
    test.todo('later');
  `);
  write(cancelled, "test('cancelled', { signal: AbortSignal.abort(new Error('cancelled')) }, () => {});");
  write(sample, success);
  const { stdout, stderr } = cli([left, right, cancelled, sample], 1, '--concurrency=1');
  const rows = stderr.split(/\r?\n/).filter((line) => line.includes('[e2e:nobuild] file='));
  assert.deepEqual(rows.sort(), [
    '[e2e:nobuild] file=left/shared.test.mjs passed=1 failed=0 skipped=2 cancelled=0 todo=0',
    '[e2e:nobuild] file=right/shared.test.mjs passed=0 failed=1 skipped=0 cancelled=0 todo=1',
    '[e2e:nobuild] file=cancelled.test.mjs passed=0 failed=0 skipped=0 cancelled=1 todo=0',
  ].sort());
  assert.doesNotMatch(stdout, /\[e2e:nobuild\] file=/);
  assert.match(stderr, /P02_FILE_FAILURE/);
  assert.match(stdout, /✖ \[e2e:nobuild\] 1\/4 files passed \(2\/7 tests, maxWorkers=1\/1\)/);
  assertBreakdown({ stdout, stderr: '' }, { failed: 1, skipped: 2, cancelled: 1, todo: 1 });
});

function runConcurrentChildren({ cwd, write, api }, { slowMs, fail = true, bail = false }) {
  const steps = join(cwd, 'steps');
  writeFileSync(steps, '');
  write(sample, "import './support/peers.mjs';");
  write('support/peers.mjs', trace + `
    test('outer', { concurrency: 4 }, async t => {
      await Promise.all([
        t.test('peer', async () => { mark('A'); await delay(${slowMs}); mark('S'); }),
        t.test('peer', () => mark('B')),
        t.test('peer', () => { mark('C'); ${fail ? "assert.fail('DROPPED_ASSERTION');" : 'assert.ok(true);'} }),
        t.test('peer', async () => { await delay(200); mark('D'); }),
      ]);
    });
  `);
  const summary = api([sample], { timeoutMs: 5_000, bail });
  return { summary, marks: [...readFileSync(steps, 'utf8')].sort().join('') };
}

test('Q02 辅助模块的同名并发子测试全部结束时，计入父项并可修复恢复', (t) => {
  const group = fixture(t);
  const broken = runConcurrentChildren(group, { slowMs: 500 });
  assert.equal(broken.marks, 'ABCDS');
  assertCounts(broken.summary, { [sample]: { pass: 3, fail: 2 } });
  assert.match(broken.summary.failures[0].output, /DROPPED_ASSERTION/);
  const recovered = runConcurrentChildren(group, { slowMs: 500, fail: false });
  assert.equal(recovered.marks, 'ABCDS');
  assertCounts(recovered.summary, { [sample]: { pass: 5 } });
});

test('Q02 并发子测试超时，首项仍等待时保留后面两项成功和一项失败', (t) => {
  const { summary, marks } = runConcurrentChildren(fixture(t), { slowMs: 12_000 });
  assert.equal(marks, 'ABCD', '必须启动首项并等到其他三项执行结束');
  assert.equal(summary.bailed, false);
  assert.equal(summary.results[0].code, 124);
  assertCounts(summary, { [sample]: { pass: 2, fail: 1 } });
  assert.match(summary.failures[0].output, /DROPPED_ASSERTION/);
});

test('Q02 并发子测试 --bail 在断言失败时停止，不等首项结束或超时', (t) => {
  const { summary, marks } = runConcurrentChildren(fixture(t), { slowMs: 12_000, bail: true });
  assert.match(marks, /^ABCD?$/);
  assert.equal(summary.bailed, true);
  assert.notEqual(summary.results[0].code, 124);
  assertCounts(summary, { [sample]: { pass: marks.includes('D') ? 2 : 1, fail: 1 } });
  assert.match(summary.failures[0].output, /DROPPED_ASSERTION/);
});

test('Q02 同步连续断言触发 --bail，已完成的成功和每条失败都有记录', (t) => {
  const { cwd, write, api } = fixture(t);
  const steps = join(cwd, 'steps');
  write(sample, trace + `
    test('f1', () => { mark('a'); assert.fail('FAIL1'); });
    test('p2', () => mark('b'));
    test('f3', () => { mark('c'); assert.fail('FAIL3'); });
    test('f4', () => { mark('d'); assert.fail('FAIL4'); });
    test.after(() => mark('e'));
  `);
  const full = api([sample]);
  assert.equal(readFileSync(steps, 'utf8'), 'abcde');
  assertCounts(full, { [sample]: { pass: 1, fail: 3 } });
  for (let round = 0; round < 3; round++) {
    writeFileSync(steps, '');
    const stopped = api([sample], { bail: true });
    const marks = readFileSync(steps, 'utf8');
    assert.match(marks, /^[abcde]+$/);
    assert.ok(marks.includes('a'));
    assert.equal(new Set(marks).size, marks.length);
    const failures = [['a', 'FAIL1'], ['c', 'FAIL3'], ['d', 'FAIL4']].filter(([step]) => marks.includes(step));
    assert.equal(stopped.bailed, true);
    assert.notEqual(stopped.results[0].code, 124);
    assertCounts(stopped, { [sample]: { pass: marks.includes('b') ? 1 : 0, fail: failures.length } });
    for (const [, reason] of failures) assert.ok(stopped.failures[0].output.includes(reason), reason + ' / ' + marks);
  }
});

test('Q02 批量同步断言触发 --bail，逐轮对照已执行项和每条失败诊断，修复后全部通过', (t) => {
  const { cwd, write, api } = fixture(t);
  const steps = join(cwd, 'steps');
  const batch = (broken) => trace + `
    for (let i = 0; i < 64; i++) {
      test('case ' + i, () => {
        const failed = ${broken} && i % 3 === 0;
        mark(failed ? 'f' : 'b');
        if (failed) assert.fail('REV_' + i);
      });
    }
    test.after(() => mark('e'));
  `;
  function run() {
    writeFileSync(steps, '');
    const summary = api([sample], { bail: true });
    return { summary, marks: readFileSync(steps, 'utf8') };
  }

  write(sample, batch(true));
  const stopped = Array.from({ length: 3 }, run);
  write(sample, batch(false));
  const restored = run();
  assert.equal(restored.marks, 'b'.repeat(64) + 'e');
  assert.equal(restored.summary.bailed, false);
  assertCounts(restored.summary, { [sample]: { pass: 64 } });

  for (const { summary, marks } of stopped) {
    assert.match(marks, /^f[bf]{0,63}e?$/);
    const completed = marks.replace(/e$/, '');
    const reasons = new Set([...completed].flatMap((mark, i) => mark === 'f' ? ['REV_' + i] : []));
    assert.equal(summary.bailed, true);
    assert.equal(summary.results[0].runnerError, '');
    assertCounts(summary, { [sample]: { pass: completed.length - reasons.size, fail: reasons.size } });
    assert.deepEqual(new Set(summary.failures[0].output.match(/\bREV_\d+\b/g)), reasons);
  }
});

test('Q02 测试通过后出现未捕获的异步异常，即使退出码为零也应判文件失败', (t) => {
  const { write, api, cli } = fixture(t);
  const source = (activity) => `
    test('ok', () => {});
    ${activity}
    process.on('exit', () => { process.exitCode = 0; });
  `;
  function checkHealthy() {
    write(sample, source(''));
    assertCounts(api([sample]), { [sample]: { pass: 1 } });
    assert.match(cli([sample], 0).stdout, /1\/1 files passed \(1\/1 tests,/);
  }

  checkHealthy();
  try {
    write(sample, source("setImmediate(() => { throw Error('UNCAUGHT'); });"));
    const result = api([sample]);
    assert.equal(result.ok, false);
    assert.deepEqual([result.totalFiles, result.completedFiles, result.passedFiles, result.failedFiles], [1, 1, 0, 1]);
    assert.deepEqual([result.totalTests, result.passedTests, result.failedTests, result.skippedTests,
      result.cancelledTests, result.todoTests], [1, 1, 0, 0, 0, 0]);
    const [record] = result.results;
    assert.equal(record.file, sample);
    assert.equal(record.ok, false);
    assert.notEqual(record.code, 0);
    assert.ok(record.runnerError);
    assert.deepEqual([record.tests, record.pass, record.fail, record.skipped, record.cancelled, record.todo], [1, 1, 0, 0, 0, 0]);
    assert.match(record.output, /UNCAUGHT/);
    const { stdout, stderr } = cli([sample], 1);
    assert.match(stderr, /UNCAUGHT/);
    assert.match(stderr, /^\[e2e:nobuild\] file=probe\.test\.mjs passed=1 failed=0 skipped=0 cancelled=0 todo=0$/m);
    assert.match(stdout, /0\/1 files passed \(1\/1 tests,/);
  } finally {
    checkHealthy();
  }
});

test('Q02 同步清理阻塞时，超时和 --bail 都保留此前五项结果及三条断言诊断', (t) => {
  const { cwd, write, api } = fixture(t);
  const steps = join(cwd, 'steps');
  function run(broken, bail) {
    writeFileSync(steps, '');
    write(sample, trace + `
      test('warm', async () => {
        await new Promise(resolve => setImmediate(resolve));
        mark('w');
      });
      for (const id of 'ABCD') {
        test(id, () => {
          mark(id);
          if (${broken} && id !== 'B') assert.fail('REV_' + id);
        });
      }
      test.after(() => {
        mark('[');
        if (${broken}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);
        mark(']');
      });
    `);
    const result = api([sample], { bail, timeoutMs: 5_000 });
    assert.equal(readFileSync(steps, 'utf8'), broken ? 'wABCD[' : 'wABCD[]');
    return result;
  }

  const timedOut = run(true, false);
  const bailed = run(true, true);
  const restored = run(false, true);
  assert.equal(restored.bailed, false);
  assertCounts(restored, { [sample]: { pass: 5 } });
  assert.equal(timedOut.bailed, false);
  assert.equal(timedOut.results[0].code, 124);
  for (const result of [timedOut, bailed]) {
    assertCounts(result, { [sample]: { pass: 2, fail: 3 } });
    const reasons = result.failures[0].output.match(/\bREV_[A-D]\b/g);
    assert.deepEqual(new Set(reasons), new Set(['REV_A', 'REV_C', 'REV_D']));
  }
  assert.equal(bailed.bailed, true);
  assert.notEqual(bailed.results[0].code, 124);
});
