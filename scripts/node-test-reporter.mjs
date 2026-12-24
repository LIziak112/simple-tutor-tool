import path from 'node:path';
import { Transform } from 'node:stream';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

export const META_PREFIX = '__OC_BATCH_META__';

function zeroCounts() {
  return { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 };
}

export function emptyRecord() {
  return { ...zeroCounts(), suiteIssues: [], runnerError: '', complete: false };
}

export function totals(records) {
  const counts = zeroCounts();
  const keys = Object.keys(counts);
  for (const rec of records) {
    for (const key of keys) counts[key] += rec[key];
  }
  return counts;
}

export function breakdown(rec) {
  return `failed=${rec.fail} skipped=${rec.skipped} cancelled=${rec.cancelled} todo=${rec.todo}`;
}

export function passed(rec) {
  return !rec.runnerError && !rec.suiteIssues.length && rec.tests > 0 && rec.tests === rec.pass;
}

export function hasReportedFailure(rec) {
  return rec.fail > 0 || rec.cancelled > 0 || rec.runnerError !== ''
    || rec.suiteIssues.some((s) => s.status === 'failed' || s.status === 'cancelled');
}

export function validReport(rec, failure) {
  const counts = [rec?.pass, rec?.fail, rec?.skipped, rec?.cancelled, rec?.todo];
  return counts.every((n) => Number.isSafeInteger(n) && n >= 0)
    && rec.tests === counts.reduce((sum, n) => sum + n, 0)
    && typeof rec.complete === 'boolean' && typeof rec.runnerError === 'string'
    && (rec.ms === undefined || Number.isFinite(rec.ms))
    && (failure === undefined || typeof failure === 'string')
    && Array.isArray(rec.suiteIssues) && rec.suiteIssues.every((s) =>
      typeof s?.name === 'string' && typeof s.status === 'string');
}

function testOutcome(data, serialized) {
  if (data.skip !== undefined) return 'skipped';
  if (data.todo !== undefined) return 'todo';
  if (data.details.passed) return 'pass';
  const error = data.details.error;
  if (['testAborted', 'cancelledByParent', 'testTimeoutFailure'].includes(error?.failureType)) return 'cancelled';
  // 默认的 AbortSignal.abort() 异常传出隔离进程后只剩空的 Error。
  if (serialized && error?.name === 'Error' && !error.message && !error.code && !error.failureType) return 'cancelled';
  return 'fail';
}

// pass/fail 按声明顺序输出，慢项会挡住已经完成的并发子项。按 complete 记账，正常结束时用入口汇总校准。
function recordEvent(rec, parents, { type, data }, serialized = false) {
  if (type === 'test:summary') {
    const { tests, passed: pass, failed: fail, skipped, cancelled, todo } = data.counts;
    Object.assign(rec, { tests, pass, fail, skipped, cancelled, todo, complete: true, ms: data.duration_ms });
    if (data.success === false && !hasReportedFailure(rec)) rec.runnerError = 'Node 报告测试文件执行失败';
    return 'summary';
  }
  if (type === 'test:fail' && !data.details.type) {
    rec.runnerError = data.details.error?.message || '测试钩子异常';
    return 'hook';
  }
  if (type !== 'test:complete') return;
  parents.add(data.parentId);
  const status = testOutcome(data, serialized);
  if (data.details.type === 'suite') {
    if (status === 'pass' && parents.has(data.testId)) return;
    const issue = status === 'pass' ? 'empty' : status === 'fail' ? 'failed' : status;
    rec.suiteIssues.push({ name: data.name, status: issue });
    return 'suite';
  }
  rec.tests++;
  rec[status]++;
  return status;
}

// E2E 同步接收完成事件，避免测试清理阻塞事件循环后，已完成的用例还留在读取队列里。
export default class FileReporter extends Transform {
  #record = emptyRecord();
  #parents = new Set();

  constructor() {
    super({ writableObjectMode: true });
    process.once('message', (message) => {
      if (message === 'stop') process.send({ [META_PREFIX]: this.#record }, () => process.exit(1));
    });
    process.channel.unref();
  }

  _transform(event, encoding, done) {
    const status = recordEvent(this.#record, this.#parents, event);
    if (status) {
      const failure = status === 'fail' ? `${event.data.name}: ${event.data.details.error?.message}` : undefined;
      process.send({ [META_PREFIX]: this.#record, failure });
    }
    done();
  }
}

function recordExit(rec, { exitCode, signal, failureType }) {
  if (exitCode === 1 && failureType === 'subtestsFailed') return;
  rec.runnerError = `测试文件异常退出 (exit=${exitCode}, signal=${signal})`;
}

// 每个入口一个原生事件流。用例的 file 是声明位置，只有文件汇总标识实际入口。
// 最后一次 complete 是 Node 外层文件进程的结果，连同其占位和整组诊断一起分离。
async function runFile(file) {
  const rec = { file, ...emptyRecord() };
  const absolute = path.resolve(file);
  const events = await Array.fromAsync(run({ files: [file], concurrency: 1 }));
  const end = events.findLastIndex((event) => event.type === 'test:complete');
  const wrapper = events[end]?.data;
  if (wrapper?.file !== absolute || wrapper.name !== file) throw new Error(`测试入口未正常收尾: ${file}`);
  const parents = new Set();
  const unreported = new Map();
  const output = [];
  let suites = 0;
  for (const event of events.slice(0, end)) {
    const { type, data } = event;
    if (type === 'test:summary' && data.file !== absolute) throw new Error(`测试汇总入口不符: ${file}`);
    recordEvent(rec, parents, event, true);
    if (type === 'test:complete') {
      if (data.details.type === 'suite') suites++;
      unreported.set(data.testId, data);
    } else if (type !== 'test:enqueue' && type !== 'test:dequeue' && type !== 'test:summary') {
      if (type === 'test:pass' || type === 'test:fail') unreported.delete(data.testId);
      output.push(event);
    }
  }
  if (wrapper.details.error) recordExit(rec, wrapper.details.error);
  // 进程提前退出时，慢子项会挡住后面的 pass/fail，但 complete 已含原始结果和定位。
  for (const data of unreported.values()) {
    output.push({ type: data.details.passed ? 'test:pass' : 'test:fail', data });
  }
  return { rec, suites, output };
}

async function runChannel(files, concurrency) {
  const started = performance.now();
  const queue = files.entries();
  const results = [];
  async function worker() {
    for (const [index, file] of queue) results[index] = await runFile(file);
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));

  // 一个通道只打印一份 spec。各文件的诊断和失败定位交给原生报告器，通道统计按入口合计。
  const printer = new spec();
  printer.pipe(process.stdout);
  let suites = 0;
  for (const result of results) {
    process.send({ [META_PREFIX]: result.rec });
    suites += result.suites;
    for (const event of result.output) printer.write(event);
  }
  const { tests, pass, fail, cancelled, skipped, todo } = totals(results.map((result) => result.rec));
  const summary = { tests, suites, pass, fail, cancelled, skipped, todo, duration_ms: Math.round(performance.now() - started) };
  for (const [key, count] of Object.entries(summary)) {
    printer.write({ type: 'test:diagnostic', data: { nesting: 0, message: `${key} ${count}` } });
  }
  printer.end();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , concurrency, ...files] = process.argv;
  if (!files.length) throw new Error('缺少测试文件');
  await runChannel(files, Number(concurrency));
}
