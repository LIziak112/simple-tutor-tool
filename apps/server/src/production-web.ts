import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function isInsideRoot(root: string, candidate: string): boolean {
  if (process.platform === 'win32') {
    const r = root.toLowerCase();
    const c = candidate.toLowerCase();
    return c === r || c.startsWith(r + path.sep);
  }
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * Mount after API routes. Serves built frontend assets directly via `node:fs`
 * (avoiding `@hono/node-server/serve-static` Windows `C:\` drive-letter colon rejection).
 */
export function mountProductionWeb(app: Hono, webRoot: string): void {
  const root = fs.realpathSync(webRoot);
  const indexHtmlPath = path.join(root, 'index.html');
  if (!fs.statSync(indexHtmlPath).isFile()) {
    throw new Error('Missing built web index.html');
  }

  app.get('*', async (c, next) => {
    const rawUrl = c.req.path;
    if (rawUrl === '/api' || rawUrl.startsWith('/api/') || rawUrl.startsWith('/blobs/') || rawUrl.startsWith('/mcp')) {
      return next();
    }
    let decodedUrl = rawUrl;
    try {
      decodedUrl = decodeURIComponent(rawUrl);
    } catch {
      return c.notFound();
    }
    if (decodedUrl.includes('\0') || decodedUrl.includes('\\') || decodedUrl.split('/').some((part) => part === '..' || part === '.')) {
      return c.notFound();
    }

    const relTarget = decodedUrl.replace(/^\/+/, '');
    const candidate = relTarget ? path.resolve(root, relTarget) : indexHtmlPath;
    if (!isInsideRoot(root, candidate)) return c.notFound();

    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (!isInsideRoot(root, real)) return c.notFound();
      const st = fs.statSync(real);
      if (st.isFile()) {
        const ext = path.extname(real).toLowerCase();
        const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
        const isImmutableHashed = decodedUrl.startsWith('/assets/') && ext !== '.html';
        return c.body(fs.readFileSync(real), 200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': isImmutableHashed ? 'public, max-age=31536000, immutable' : 'no-cache',
        });
      }
    }

    // SPA History routing fallback for portal routes (`/`, `/s`, `/t`, `/p`, `/a`, `/login`)
    const accept = c.req.header('Accept') ?? '*/*';
    if (
      (decodedUrl === '/' || /^\/(s|t|p|a|login|dev)(\/|$)/.test(decodedUrl)) &&
      !path.extname(decodedUrl) &&
      (accept.includes('text/html') || accept.includes('*/*'))
    ) {
      return c.body(fs.readFileSync(indexHtmlPath), 200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      });
    }

    return next();
  });
}
