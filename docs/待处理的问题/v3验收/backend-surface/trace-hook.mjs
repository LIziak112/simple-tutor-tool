import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';

// 此钩子仅用于第二遍覆盖观察。不写应用/依赖文件；不记录请求 URL、参数、头、正文或身份。
const target = new URL('../../../../apps/server/dist/v3-app.js', import.meta.url).href;
const output = process.env.OWNCLASS_AUDIT_TRACE_DIR;
const suite = path.basename(process.argv[1] ?? '');
if (output && (/^[\w-]+\.test\.mjs$/.test(suite) || suite === 'probe.mjs')) {
  const hits = new Map();
  const key = Symbol.for('ownclass.audit.match');
  globalThis[key] = (terminal, status) => {
    if (!terminal || terminal.path === '/*') return;
    const label = `${terminal.method} ${terminal.path}`;
    if (!hits.has(label)) hits.set(label, new Set());
    hits.get(label).add(Math.floor(status / 100));
  };
  registerHooks({ load(url, context, next) {
    const r = next(url, context);
    if (url !== target) return r;
    const source = typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString();
    const mark = 'const app = new Hono();'; assert.equal(source.split(mark).length, 2);
    return { ...r, source: source.replace(mark, mark + `\n    app.use(async (c, next) => { await next(); globalThis[Symbol.for('ownclass.audit.match')](c.req.matchedRoutes[c.req.routeIndex], c.res.status); });`) };
  } });
  process.on('exit', () => {
    writeFileSync(path.join(output, `${suite}.${process.pid}.json`), JSON.stringify({ suite, hits: Object.fromEntries([...hits].map(([route, codes]) => [route, [...codes].sort()])) }), { flag: 'wx' });
  });
}
