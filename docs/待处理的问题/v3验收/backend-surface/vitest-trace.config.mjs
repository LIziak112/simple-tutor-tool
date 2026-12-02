import { defineConfig } from 'vitest/config';

// 第二遍观察只记录最终路由模板、响应大类与测试文件；不读实际 URL 或正文。
export default defineConfig({
  plugins: [{ name: 'ownclass-audit-route-classes', enforce: 'pre', transform(source, id) {
    if (!process.env.OWNCLASS_AUDIT_TRACE_DIR || !id.replaceAll('\\', '/').endsWith('/apps/server/src/v3-app.ts')) return;
    const mark = 'const app = new Hono();';
    if (source.split(mark).length !== 2) throw new Error('观察点已经改变，不能沿用记录');
    return { code: `import { expect as auditExpect } from 'vitest';\nimport { writeFileSync as auditWrite } from 'node:fs';\nimport { join as auditJoin, basename as auditBase } from 'node:path';\nconst auditSuites = new Map();\n` + source.replace(mark, mark + `
      app.use(async (c, next) => {
        await next(); const r = c.req.matchedRoutes[c.req.routeIndex]; if (!r || r.path === '/*') return;
        const suite = auditBase(auditExpect.getState().testPath ?? ''); if (!/^[\\w-]+\\.test\\.ts$/.test(suite)) return;
        const hits = auditSuites.get(suite) ?? {}; auditSuites.set(suite, hits);
        const key = r.method + ' ' + r.path, group = Math.floor(c.res.status / 100);
        if ((hits[key] ??= []).includes(group)) return; hits[key].push(group); hits[key].sort();
        auditWrite(auditJoin(process.env.OWNCLASS_AUDIT_TRACE_DIR, suite + '.' + process.pid + '.json'), JSON.stringify({ suite, hits }));
      });`), map: null };
  } }], test: { include: ['tests/e2e/*.test.ts'] }
});
