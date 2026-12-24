import { AssertionError } from 'node:assert';
import { writeSync } from 'node:fs';
import { readTargetProof } from './mutant-assertion.mjs';

const message = new URL(import.meta.url).searchParams.get('message');

// 用原始值重建 Node 自动附加的差异，保留自定义消息中的每个换行。
function matchesMessage(cause) {
  if (!(cause instanceof AssertionError) || cause.generatedMessage || !message) return false;
  const { actual, expected, operator, diff } = cause;
  return cause.message === new AssertionError({ actual, expected, operator, diff, message }).message;
}

// 测试标准输出可能含有断言文本。只把 node:test 的事件发到独立管道。
export default async function* report(events) {
  const cases = [];
  let last;
  let summary;
  for await (const { type, data } of events) {
    if (type === 'test:start') last = undefined;
    if (type === 'test:pass' || type === 'test:fail') {
      const { name, nesting, file, line, column, testId, skip, todo, details } = data;
      const error = details.error;
      const cause = error?.cause ?? error;
      last = {
        name, nesting, file, line, column, testId, diagnostics: [],
        proof: readTargetProof(data, message),
        suite: details.type === 'suite', skipped: skip !== undefined || todo !== undefined,
        failed: type === 'test:fail',
        error: error && {
          type: error.failureType, code: cause.code, name: cause.name, message: cause.message,
          assertion: cause instanceof AssertionError, matchesMessage: matchesMessage(cause),
        },
      };
      cases.push(last);
    }
    if (type === 'test:diagnostic' && last && last.nesting === data.nesting &&
        last.file === data.file && last.line === data.line && last.column === data.column &&
        (data.testId === undefined || data.testId === last.testId)) {
      last.diagnostics.push(data.message);
    }
    if (type === 'test:summary') summary = { counts: data.counts, success: data.success };
  }
  writeSync(3, JSON.stringify({ cases, summary }));
}
