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

function createFileReadableStream(filePath: string): ReadableStream<Uint8Array> {
  let nodeStream: fs.ReadStream | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
      nodeStream = stream;
      stream.pause();
      stream.on('data', (chunk: Buffer | string) => {
        const bytes =
          typeof chunk === 'string'
            ? Buffer.from(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(bytes);
        if ((controller.desiredSize ?? 1) <= 0) {
          stream.pause();
        }
      });
      stream.on('end', () => {
        nodeStream = null;
        controller.close();
      });
      stream.on('error', (err) => {
        nodeStream = null;
        controller.error(err);
      });
    },
    pull() {
      nodeStream?.resume();
    },
    cancel() {
      if (nodeStream) {
        nodeStream.destroy();
        nodeStream = null;
      }
    },
  });
}

function notFoundNoStore(): Response {
  return new Response('404 Not Found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Mount after API routes. Serves built frontend assets via streaming `node:fs`
 * (avoiding `@hono/node-server/serve-static` Windows `C:\` drive-letter colon rejection)
 * and guarantees missing `/assets/*` or unknown paths return `404` + `Cache-Control: no-store`.
 */
export function mountProductionWeb(app: Hono, webRoot: string): void {
  const root = fs.realpathSync(webRoot);
  const indexHtmlPath = path.join(root, 'index.html');
  if (!fs.statSync(indexHtmlPath).isFile()) {
    throw new Error('Missing built web index.html');
  }

  app.get('*', async (c, next) => {
    const rawUrl = c.req.path;
    if (
      rawUrl === '/api' ||
      rawUrl.startsWith('/api/') ||
      rawUrl.startsWith('/blobs/') ||
      rawUrl.startsWith('/mcp')
    ) {
      return next();
    }

    let decodedUrl = rawUrl;
    try {
      decodedUrl = decodeURIComponent(rawUrl);
    } catch {
      return notFoundNoStore();
    }
    if (
      decodedUrl.includes('\0') ||
      decodedUrl.includes('\\') ||
      decodedUrl.split('/').some((part) => part === '..' || part === '.')
    ) {
      return notFoundNoStore();
    }

    const relTarget = decodedUrl.replace(/^\/+/, '');
    const candidate = relTarget ? path.resolve(root, relTarget) : indexHtmlPath;
    if (!isInsideRoot(root, candidate)) return notFoundNoStore();

    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (!isInsideRoot(root, real)) return notFoundNoStore();
      const st = fs.statSync(real);
      if (st.isFile()) {
        const ext = path.extname(real).toLowerCase();
        const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
        const isImmutableHashed = decodedUrl.startsWith('/assets/') && ext !== '.html';
        const headers: Record<string, string> = {
          'Content-Type': contentType,
          'Content-Length': String(st.size),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': isImmutableHashed ? 'public, max-age=31536000, immutable' : 'no-cache',
        };
        if (c.req.method === 'HEAD') {
          return new Response(null, { status: 200, headers });
        }
        return new Response(
          st.size === 0 ? new Uint8Array(0) : createFileReadableStream(real),
          { status: 200, headers },
        );
      }
    }

    if (decodedUrl.startsWith('/assets/')) {
      return notFoundNoStore();
    }

    // SPA History routing fallback strictly for portal shell routes (`/`, `/s`, `/t`, `/p`, `/a`, `/login`, `/dev`)
    const accept = c.req.header('Accept') ?? '*/*';
    if (
      (decodedUrl === '/' || /^\/(s|t|p|a|login|dev)(\/|$)/.test(decodedUrl)) &&
      !path.extname(decodedUrl) &&
      (accept.includes('text/html') || accept.includes('*/*'))
    ) {
      const indexStat = fs.statSync(indexHtmlPath);
      const headers: Record<string, string> = {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(indexStat.size),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      };
      if (c.req.method === 'HEAD') {
        return new Response(null, { status: 200, headers });
      }
      return new Response(createFileReadableStream(indexHtmlPath), { status: 200, headers });
    }

    return notFoundNoStore();
  });
}
