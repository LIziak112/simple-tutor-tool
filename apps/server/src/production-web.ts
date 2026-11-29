import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';

/** Mount after API routes. Only the built public tree is exposed, never the repo/data root. */
export function mountProductionWeb(app: Hono, webRoot: string): void {
  const root = fs.realpathSync(webRoot);
  if (!fs.statSync(path.join(root, 'index.html')).isFile()) throw new Error('Missing built web index.html');
  const assets = serveStatic({ root });
  const shell = serveStatic({ root, path: 'index.html' });
  app.get('*', async (c, next) => {
    const url = c.req.path;
    if (url === '/api' || url.startsWith('/api/')) return next();
    // Refuse encoded/traversal paths before handing them to the file server.
    if (url.includes('%') || url.includes('\\') || url.split('/').some((part) => part.startsWith('.'))) return c.notFound();
    const file = path.resolve(root, '.' + url);
    if (!file.startsWith(root + path.sep) && file !== root) return c.notFound();
    if (fs.existsSync(file)) {
      const real = fs.realpathSync(file);
      if (real !== root && !real.startsWith(root + path.sep)) return c.notFound();
    }
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-cache');
    const response = await assets(c, async () => {});
    if (response) return response;
    // History routing only for application pages; missing assets/API keep a real 404.
    if ((url === '/' || /^\/(s|t|p|a)(\/|$)/.test(url)) && !path.extname(url) && c.req.header('Accept')?.includes('text/html')) {
      return shell(c, next);
    }
    return next();
  });
}
