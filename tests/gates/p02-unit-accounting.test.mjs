import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = new URL('../../scripts/run-unit-nobuild.mjs', import.meta.url);
const shared = 'tests/auth/same.test.mjs';
const tck = 'tests/tck/same.tck.mjs';
const gate = 'tests/gates/sub/same.test.mjs';
const server = 'apps/server/test/same.test.mjs';
const v22 = 'tests/ownclass-v22/g1/same.test.mjs';
const types = 'packages/workspace-shell/tests/negative-types.test.mjs';
const good = "test('同名', () => mark('通过'));";
const prelude = `
  import { test, suite } from 'node:test';
  import { appendFileSync } from 'node:fs';
  import assert from 'node:assert/strict';
  function mark(label) { appendFileSync('seen', label + '\\n'); }
`;

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'oc-p02-units-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, '临时 工程');
  mkdirSync(cwd);
  function write(file, content) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  }
  const entry = (file, body) => write(file, prelude + body);
  const env = { ...process.env, OWNCLASS_SECRET_KEY: 'synthetic', NODE_COMPILE_CACHE: join(root, 'cache') };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  function invoke(args) {
    write('seen', '');
    const child = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(child.error);
    const output = child.stdout + child.stderr;
    assert.equal(child.signal, null, output);
    const seen = readFileSync(join(cwd, 'seen'), 'utf8').split('\n').filter(Boolean);
    return { status: child.status, output, seen };
  }
  const cli = (...args) => invoke([fileURLToPath(runner), '--cwd=' + cwd, ...args]);
  function api(opts = {}) {
    const result = join(root, 'result.json');
    writeFileSync(result, '');
    const child = invoke([join(root, 'invoke.mjs'), JSON.stringify({ cwd, concurrency: 1, ...opts })]);
    assert.equal(child.status, 0, child.output);
    return { ...child, report: JSON.parse(readFileSync(result, 'utf8')) };
  }
  writeFileSync(join(root, 'invoke.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { runUnitNobuild } from ${JSON.stringify(runner.href)};
    const report = await runUnitNobuild(JSON.parse(process.argv[2]));
    writeFileSync('result.json', JSON.stringify(report));
  `);
  return { cwd, env, write, entry, cli, api };
}

const complete = { ok: true, tests: 1, pass: 1 };
function checkReport({ report, output }, totals, byFile) {
  assert.partialDeepStrictEqual(report, {
    ok: false, totalFiles: Object.keys(byFile).length, passedFiles: 0,
    totalTests: 0, totalPass: 0, totalFail: 0, totalSkipped: 0, totalCancelled: 0, totalTodo: 0,
    ...totals,
  }, output);
  assert.deepEqual(report.entries.map((row) => row.file).sort(), Object.keys(byFile).sort());
  for (const row of report.entries) {
    const { error = false, issues = [], ...counts } = byFile[row.file];
    assert.partialDeepStrictEqual(row, {
      ok: false, tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0, ...counts,
    }, row.file);
    assert.deepEqual(row.suiteIssues, issues, row.file);
    if (error) assert.match(row.runnerError, /\S/, row.file);
    else assert.equal(row.runnerError, '', row.file);
  }
}

test('Q02 普通 CLI 与 --include-all 按通道执行，串行顺序、缓存和测试环境可核对', (t) => {
  const { cwd, env, entry, cli } = project(t);
  for (const file of [shared, tck, gate, server, v22, types, 'tests/e2e/other.test.mjs', 'packages/dist/tests/other.test.mjs']) {
    entry(file, `
      test('同名', () => {
        assert.equal(process.env.OWNCLASS_SECRET_KEY, undefined);
        assert.equal(process.env.NODE_COMPILE_CACHE, process.env.EXPECT_CACHE);
        mark(${JSON.stringify(file)});
      });
    `);
  }
  env.EXPECT_CACHE = env.NODE_COMPILE_CACHE;
  const normal = cli('--concurrency=1');
  assert.equal(normal.status, 0, normal.output);
  assert.deepEqual(normal.seen, [shared, tck, server, v22, types]);
  assert.match(normal.output, /Running 5 test files \(order=forward, channels=3\)/);
  assert.match(normal.output, /PASSED: 5\/5 files, 5\/5 tests in \d+ms \(shared=\d+ms, server=\d+ms, tsc=\d+ms\)/);
  delete env.NODE_COMPILE_CACHE;
  env.EXPECT_CACHE = join(cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
  const reverse = cli('--include-all', '--order=reverse', '--concurrency=1');
  assert.equal(reverse.status, 0, reverse.output);
  assert.deepEqual(reverse.seen, [tck, gate, shared, v22, server, types]);
  assert.ok(existsSync(env.EXPECT_CACHE));
  assert.match(reverse.output, /Running 6 test files \(order=reverse, channels=3\)/);
  assert.match(reverse.output, /PASSED: 6\/6 files, 6\/6 tests/);
});

test('Q02 CLI 按发起入口统计辅助文件中的子项，运行中跳过不能算通过', (t) => {
  const { write, entry, cli } = project(t);
  entry(shared, "import { run } from '../../children.mjs'; test('父项', t => run(t, mark));");
  entry(tck, good);
  const child = (action) => write('children.mjs', `
    export async function run(t, mark) {
      await t.test('子项', sub => { mark('进入'); ${action} mark('完成'); });
    }
  `);
  child('');
  const normal = cli();
  child("sub.skip('临时跳过'); return;");
  const skipped = cli();
  child('');
  const fixed = cli();
  for (const run of [normal, fixed]) {
    assert.deepEqual(run.seen, ['进入', '完成', '通过']);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /PASSED: 2\/2 files, 3\/3 tests/);
  }
  assert.deepEqual(skipped.seen, ['进入', '通过']);
  assert.equal(skipped.status, 1, skipped.output);
  assert.match(skipped.output, /failed=0 skipped=1 cancelled=0 todo=0\b/);
  assert.match(skipped.output, /FAILED: 1\/2 files, 2\/3 tests/);
});

test('Q02 不匹配任何入口时 CLI 明确拒绝，不能误跑未选的门禁', (t) => {
  const { entry, cli } = project(t);
  entry(gate, good);
  const empty = cli();
  assert.equal(empty.status, 1, empty.output);
  assert.match(empty.output, /Matched 0 test files/);
  assert.deepEqual(empty.seen, []);
  const included = cli('--include-all');
  assert.equal(included.status, 0, included.output);
  assert.deepEqual(included.seen, ['通过']);
});

test('Q02 并行三通道按入口归属同名子项，复用辅助文件不增入口，不重复运行', (t) => {
  const { write, entry, api } = project(t);
  write('children.mjs', `
    export async function children(t, mark, tag, count) {
      for (let n = 0; n < count; n++) await t.test('同名', () => mark(tag + n));
    }
  `);
  entry(shared, "import { children } from '../../children.mjs'; test('同名', t => children(t, mark, 'A', 2));");
  entry(v22, "import { children } from '../../../children.mjs'; test('同名', t => children(t, mark, 'B', 7));");
  entry(server, "suite('套件', () => suite('内层', () => test('同名', () => mark('C'))));");
  entry(types, "test('同名', () => mark('D'));");
  const run = api({ concurrency: 2 });
  assert.deepEqual(run.seen.sort(), ['A0', 'A1', 'B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'C', 'D']);
  checkReport(run, { ok: true, passedFiles: 4, totalTests: 13, totalPass: 13 }, {
    [shared]: { ok: true, tests: 3, pass: 3 },
    [v22]: { ok: true, tests: 8, pass: 8 },
    [server]: complete, [types]: complete,
  });
});

test('Q02 同文件一过一败时只有完整通过的文件算通过，修好后同一目录复跑', (t) => {
  const { entry, api } = project(t);
  entry(server, good);
  entry(v22, good + "test('另一项', () => { mark('失败'); assert.fail('PARTIAL_FAILURE'); });");
  const failed = api({ concurrency: 2 });
  entry(v22, good + "test('另一项', () => mark('修复'));");
  const fixed = api({ concurrency: 2 });
  assert.deepEqual(failed.seen.sort(), ['失败', '通过', '通过']);
  assert.deepEqual(fixed.seen.sort(), ['修复', '通过', '通过']);
  assert.match(failed.output, /PARTIAL_FAILURE/);
  checkReport(failed, { passedFiles: 1, totalTests: 3, totalPass: 2, totalFail: 1 }, {
    [server]: complete, [v22]: { tests: 2, pass: 1, fail: 1 },
  });
  checkReport(fixed, { ok: true, passedFiles: 2, totalTests: 3, totalPass: 3 }, {
    [server]: complete, [v22]: { ok: true, tests: 2, pass: 2 },
  });
});

test('Q02 辅助文件中的断言失败保留源码定位，父项和子项均归原入口', (t) => {
  const { write, entry, api } = project(t);
  entry(shared, "import { child } from '../../child.mjs'; test('父项', t => child(t, mark));");
  write('child.mjs', `
    export async function child(t, mark) {
      await t.test('子项', () => { mark('子项'); throw Error('CHILD_FAILURE'); });
    }
  `);
  entry(tck, good);
  const run = api();
  assert.deepEqual(run.seen, ['子项', '通过']);
  assert.match(run.output, /child\.mjs:3:\d+/);
  assert.match(run.output, /CHILD_FAILURE/);
  checkReport(run, { passedFiles: 1, totalTests: 3, totalPass: 1, totalFail: 2 }, {
    [shared]: { tests: 2, fail: 2 }, [tck]: complete,
  });
});

const abort = `
  const controller = new AbortController();
  test('取消项', { signal: controller.signal }, () => mark('不应执行'));
  controller.abort();
`;
const skip = "test.skip('跳过项', () => mark('不应执行'));";
const todo = "test.todo('待办项');";

test('Q02 CLI 没有断言失败时也拒绝跳过和待办，并单列缺口', (t) => {
  const { entry, cli } = project(t);
  entry(shared, good + skip);
  entry(types, todo);
  entry(v22, "test('正常项', () => mark('完成'));");
  const run = cli('--concurrency=2');
  assert.deepEqual(run.seen.sort(), ['完成', '通过']);
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /\[test:unit:nobuild\] failed=0 skipped=1 cancelled=0 todo=1\b/);
  assert.match(run.output, /FAILED: 1\/3 files, 2\/4 tests/);
});

test('Q02 CLI 分开报告断言失败与取消，保留失败来源', (t) => {
  const { entry, cli } = project(t);
  entry(server, abort);
  entry(v22, good + "test('失败', () => { mark('失败'); assert.fail('FAIL_V22'); });");
  const run = cli('--concurrency=2');
  assert.deepEqual(run.seen, ['通过', '失败']);
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /FAIL_V22/);
  assert.match(run.output, /failed=1 skipped=0 cancelled=1 todo=0\b/);
  assert.match(run.output, /FAILED: 0\/2 files, 1\/3 tests/);
});

for (const [name, code, seen, totals, counts] of [
  ['跳过', skip, [], { totalSkipped: 1 }, { skipped: 1 }],
  ['待办', todo, [], { totalTodo: 1 }, { todo: 1 }],
  ['待办内抛异常', "test.todo('待办', () => { mark('已进待办'); throw Error('TODO'); });",
    ['已进待办'], { totalTodo: 1 }, { todo: 1 }],
  ['取消', abort, [], { totalCancelled: 1 }, { cancelled: 1 }],
]) {
  test('Q02 ' + name + '单列，保留同一入口的通过项', (t) => {
    const { entry, api } = project(t);
    entry(shared, good + code);
    const run = api();
    assert.deepEqual(run.seen, ['通过', ...seen]);
    checkReport(run, { totalTests: 2, totalPass: 1, ...totals }, {
      [shared]: { tests: 2, pass: 1, ...counts },
    });
  });
}

for (const [status, code] of [
  ['skipped', "suite.skip('集合', () => test('隐藏项', () => mark('不应执行')));"],
  ['todo', "suite.todo('集合', () => {});"],
  ['empty', "suite('集合', () => {});"],
  ['failed', "suite('集合', () => { throw Error('SUITE_SETUP'); });"],
]) {
  test('Q02 套件 ' + status + ' 留在所属入口，不能臆造子项数量', (t) => {
    const { entry, api } = project(t);
    entry(server, good + code);
    entry(v22, "suite('集合', () => test('同名', () => mark('套内')));");
    const run = api();
    assert.deepEqual(run.seen, ['通过', '套内']);
    checkReport(run, { passedFiles: 1, totalTests: 2, totalPass: 2 }, {
      [server]: { tests: 1, pass: 1, issues: [{ name: '集合', status }] }, [v22]: complete,
    });
  });
}

for (const [name, code, passed] of [
  ['空入口', '', 0],
  ['提前正常退出', 'process.exit(0);', 0],
  ['异常退出', 'process.exit(17);', 0],
  ['注册后顶层抛异常', good + "throw Error('AFTER_REGISTER');", 0],
  ['一条通过后仍异常退出', good + 'process.exitCode = 23;', 1],
]) {
  test('Q02 ' + name + '不冒充业务用例，不影响其他入口的归属', (t) => {
    const { entry, api } = project(t);
    entry(shared, "mark('加载');" + code);
    entry(tck, "test('独立项', () => mark('独立'));");
    const run = api();
    assert.deepEqual(run.seen, passed ? ['加载', '通过', '独立'] : ['加载', '独立']);
    checkReport(run, { passedFiles: 1, totalTests: 1 + passed, totalPass: 1 + passed }, {
      [shared]: { error: true, tests: passed, pass: passed }, [tck]: complete,
    });
  });
}

function checkCliLines(output, expected) {
  const rows = output.split(/\r?\n/).filter((line) => /\[test:unit:nobuild\] (file|failed)=/.test(line));
  assert.deepEqual(rows.sort(), expected.sort());
}

test('Q02 同一辅助文件给同名入口注册不同结果，CLI 逐个归属并只列未通过的入口', (t) => {
  const { write, entry, cli } = project(t);
  write('child.mjs', `
    export async function child(t, mark, tag) {
      await t.test('同名子项', sub => {
        mark(tag);
        if (tag === 'shared') return sub.skip('未执行');
        throw Error('CHILD_IN_SERVER');
      });
    }
  `);
  entry(shared, "import { child } from '../../child.mjs'; test('同名', t => child(t, mark, 'shared'));");
  entry(server, "import { child } from '../../../child.mjs'; test('同名', t => child(t, mark, 'server'));");
  entry(tck, "test('同名', () => mark('tck'));");
  entry(v22, "test('同名', () => mark('v22'));" + abort);
  entry(types, "mark('types');" + todo);
  const run = cli('--concurrency=2');
  assert.equal(run.status, 1, run.output);
  assert.deepEqual(run.seen.sort(), ['server', 'shared', 'tck', 'types', 'v22']);
  assert.match(run.output, /CHILD_IN_SERVER/);
  checkCliLines(run.output, [
    '[test:unit:nobuild] file=tests/auth/same.test.mjs passed=1 failed=0 skipped=1 cancelled=0 todo=0',
    '[test:unit:nobuild] file=apps/server/test/same.test.mjs passed=0 failed=2 skipped=0 cancelled=0 todo=0',
    '[test:unit:nobuild] file=tests/ownclass-v22/g1/same.test.mjs passed=1 failed=0 skipped=0 cancelled=1 todo=0',
    '[test:unit:nobuild] file=packages/workspace-shell/tests/negative-types.test.mjs passed=0 failed=0 skipped=0 cancelled=0 todo=1',
    '[test:unit:nobuild] failed=2 skipped=1 cancelled=1 todo=1',
  ]);
  assert.match(run.output, /FAILED: 1\/5 files, 3\/8 tests/);
});

test('Q02 空入口、空套件、进程异常分别列零项，同名且在首行首列注册的真实测试仍算通过', (t) => {
  const { write, entry, cli } = project(t);
  entry(shared, "mark('empty');");
  entry(server, "mark('suite'); suite('空集合', () => {});");
  entry(types, "mark('exit'); process.exit(17);");
  write(v22, `test(relative(process.cwd(), import.meta.filename), () => mark('real'));
    import { relative } from 'node:path';
  ` + prelude);
  const run = cli('--concurrency=2');
  assert.equal(run.status, 1, run.output);
  assert.deepEqual(run.seen.sort(), ['empty', 'exit', 'real', 'suite']);
  checkCliLines(run.output, [
    '[test:unit:nobuild] file=tests/auth/same.test.mjs passed=0 failed=0 skipped=0 cancelled=0 todo=0',
    '[test:unit:nobuild] file=apps/server/test/same.test.mjs passed=0 failed=0 skipped=0 cancelled=0 todo=0',
    '[test:unit:nobuild] file=packages/workspace-shell/tests/negative-types.test.mjs passed=0 failed=0 skipped=0 cancelled=0 todo=0',
    '[test:unit:nobuild] failed=0 skipped=0 cancelled=0 todo=0',
  ]);
  assert.match(run.output, /FAILED: 1\/4 files, 1\/1 tests/);
});

function exitAfterFirst(code) {
  // 先让 Node 送出上一项的终态，避免同步退出直接丢掉尚未发送的事件。
  return `test('下一项', async () => {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    mark('退出');
    process.exit(${code});
  });`;
}

test('Q02 退出 31 前辅助模块注册的顶层失败仍归入口，恢复后两项均通过', (t) => {
  const { entry, api } = project(t);
  const load = "import '../../../helper.mjs';";
  entry('helper.mjs', "test('首项', () => { mark('辅助'); assert.fail('FAIL_BEFORE_EXIT'); });");
  entry(server, load + exitAfterFirst(31));
  const broken = api();
  entry('helper.mjs', "test('首项', () => mark('辅助'));");
  entry(server, load + "test('下一项', () => mark('恢复'));");
  const fixed = api();
  assert.deepEqual(broken.seen, ['辅助', '退出']);
  assert.deepEqual(fixed.seen, ['辅助', '恢复']);
  assert.match(broken.output, /FAIL_BEFORE_EXIT/);
  assert.match(broken.output, /helper\.mjs:\d+:\d+/);
  checkReport(broken, { totalTests: 1, totalFail: 1 }, {
    [server]: { error: true, tests: 1, fail: 1 },
  });
  assert.match(broken.report.entries[0].runnerError, /\b31\b/);
  checkReport(fixed, { ok: true, passedFiles: 1, totalTests: 2, totalPass: 2 }, {
    [server]: { ok: true, tests: 2, pass: 2 },
  });
});

test('Q02 退出 32 前与入口路径同名的首项确已通过，进程异常不算断言失败', (t) => {
  const { write, api } = project(t);
  const first = `test(${JSON.stringify(server)}, () => mark('同名'));` + prelude;
  write(server, first + exitAfterFirst(32));
  const broken = api();
  write(server, first + "test('下一项', () => mark('恢复'));");
  const fixed = api();
  assert.deepEqual(broken.seen, ['同名', '退出']);
  assert.deepEqual(fixed.seen, ['同名', '恢复']);
  checkReport(broken, { totalTests: 1, totalPass: 1 }, {
    [server]: { error: true, tests: 1, pass: 1 },
  });
  assert.match(broken.report.entries[0].runnerError, /\b32\b/);
  checkReport(fixed, { ok: true, passedFiles: 1, totalTests: 2, totalPass: 2 }, {
    [server]: { ok: true, tests: 2, pass: 2 },
  });
});

test('Q02 退出 33 前并发完成的一过一败都要保留，未结束的父子项不计数', (t) => {
  const { entry, api } = project(t);
  function run(broken) {
    entry(server, `
      const broken = ${broken};
      test('父项', { concurrency: 4 }, async (t) => {
        const release = Promise.withResolvers();
        const ready = Promise.withResolvers();
        const first = t.test('等待', async () => {
          mark('等待');
          ready.resolve();
          await release.promise;
          mark('首项完成');
        });
        const second = t.test('断言', () => {
          mark('断言');
          if (broken) assert.fail('FAIL_BEFORE_33');
        });
        const third = t.test('成功', () => mark('成功'));
        const last = t.test('收尾', async () => {
          await Promise.all([ready.promise, second, third]);
          await new Promise(resolve => setImmediate(resolve));
          await new Promise(resolve => setImmediate(resolve));
          if (broken) {
            mark('退出');
            process.exit(33);
          }
          mark('放行');
          release.resolve();
        });
        await Promise.all([first, second, third, last]);
        mark('父项完成');
      });
    `);
    return api();
  }
  const interrupted = run(true);
  const fixed = run(false);
  for (const { seen } of [interrupted, fixed]) {
    assert.deepEqual(seen.slice(0, 3).sort(), ['等待', '断言', '成功'].sort());
  }
  assert.deepEqual(interrupted.seen.slice(3), ['退出']);
  assert.deepEqual(fixed.seen.slice(3), ['放行', '首项完成', '父项完成']);
  checkReport(interrupted, { totalTests: 2, totalPass: 1, totalFail: 1 }, {
    [server]: { error: true, tests: 2, pass: 1, fail: 1 },
  });
  assert.match(interrupted.report.entries[0].runnerError, /\b33\b/);
  checkReport(fixed, { ok: true, passedFiles: 1, totalTests: 5, totalPass: 5 }, {
    [server]: { ok: true, tests: 5, pass: 5 },
  });
});

test('Q02 用例通过后出现未捕获异常，即使退出码被置零也不能把入口算作通过', (t) => {
  const { entry, api, cli } = project(t);
  const sample = (action) => entry(server, good + `
    setImmediate(() => { mark('回调'); ${action} });
    process.on('exit', () => { mark('退出'); process.exitCode = 0; });
  `);
  sample("throw Error('UNCAUGHT');");
  const broken = api();
  const command = cli('--concurrency=1');
  sample('');
  const fixed = api();
  for (const run of [broken, command, fixed]) assert.deepEqual(run.seen, ['通过', '回调', '退出']);
  assert.match(command.output, /UNCAUGHT/);
  assert.doesNotMatch(fixed.output, /UNCAUGHT/);
  checkReport(broken, { totalTests: 1, totalPass: 1 }, {
    [server]: { error: true, tests: 1, pass: 1 },
  });
  assert.equal(command.status, 1, command.output);
  assert.match(command.output, /FAILED: 0\/1 files, 1\/1 tests/);
  checkCliLines(command.output, [
    '[test:unit:nobuild] file=apps/server/test/same.test.mjs passed=1 failed=0 skipped=0 cancelled=0 todo=0',
    '[test:unit:nobuild] failed=0 skipped=0 cancelled=0 todo=0',
  ]);
  checkReport(fixed, { ok: true, passedFiles: 1, totalTests: 1, totalPass: 1 }, { [server]: complete });
});
