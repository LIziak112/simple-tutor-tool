import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { Hono } from 'hono';
import { acceptsGzipEncoding } from './api-compression.js';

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
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.webmanifest',
  '.svg',
  '.txt',
  '.map',
]);

const GZIP_MIN_BYTES = 1024;

function isInsideRoot(root: string, candidate: string): boolean {
  if (process.platform === 'win32') {
    const r = root.toLowerCase();
    const c = candidate.toLowerCase();
    return c === r || c.startsWith(r + path.sep);
  }
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * 按 RFC 9110 §8.8.3.2 区分内容编码表示（gzip 附加 `-gz`），
 * 防止客户端或中间缓存对不同 Content-Encoding 误命中跨编码 304。
 */
function buildWeakEtag(st: fs.Stats, gzipEncoded: boolean): string {
  const suffix = gzipEncoded ? '-gz' : '';
  return `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}${suffix}"`;
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return ifNoneMatch
    .split(',')
    .some((part) => part.trim().replace(/^W\//, '') === bare);
}

function createFileReadableStream(filePath: string, gzip = false): ReadableStream<Uint8Array> {
  const fsStream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
  if (!gzip) {
    return Readable.toWeb(fsStream) as ReadableStream<Uint8Array>;
  }
  const gzipStream = zlib.createGzip({ level: 6 });
  fsStream.on('error', (err) => {
    gzipStream.destroy(err);
  });
  gzipStream.on('close', () => {
    if (!fsStream.destroyed) {
      fsStream.destroy();
    }
  });
  fsStream.pipe(gzipStream);
  return Readable.toWeb(gzipStream) as ReadableStream<Uint8Array>;
}

function serveFileResponse(
  filePath: string,
  st: fs.Stats,
  ext: string,
  cacheControl: string,
  method: string,
  ifNoneMatch: string | undefined,
  acceptEncoding: string | undefined,
): Response {
  const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const compressible = COMPRESSIBLE_EXTS.has(ext) && st.size >= GZIP_MIN_BYTES;
  const useGzip = compressible && acceptsGzipEncoding(acceptEncoding);
  const etag = buildWeakEtag(st, useGzip);
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
    ETag: etag,
  };
  if (compressible) {
    headers.Vary = 'Accept-Encoding';
  }
  if (etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip';
  } else {
    headers['Content-Length'] = String(st.size);
  }
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(
    st.size === 0 ? new Uint8Array(0) : createFileReadableStream(filePath, useGzip),
    { status: 200, headers },
  );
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

export function mountProductionWeb(app: Hono, webRoot: string): void {
  const root = fs.realpathSync(webRoot);
  const indexHtmlPath = path.join(root, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`mountProductionWeb requires index.html inside ${root}`);
  }

  app.all('*', (c) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      return notFoundNoStore();
    }

    const rawPath = new URL(c.req.url, 'http://localhost').pathname;
    if (
      rawPath === '/api' ||
      rawPath.startsWith('/api/') ||
      rawPath === '/blobs' ||
      rawPath.startsWith('/blobs/') ||
      rawPath === '/mcp' ||
      rawPath.startsWith('/mcp/')
    ) {
      return notFoundNoStore();
    }

    let decodedUrl: string;
    try {
      decodedUrl = decodeURIComponent(rawPath);
    } catch {
      return notFoundNoStore();
    }
    if (decodedUrl.includes('\0') || decodedUrl.includes('\\')) {
      return notFoundNoStore();
    }

    const relTarget = decodedUrl.replace(/^\/+/, '');
    const candidate = relTarget ? path.resolve(root, relTarget) : indexHtmlPath;
    if (!isInsideRoot(root, candidate)) return notFoundNoStore();

    const ifNoneMatch = c.req.header('If-None-Match');
    const acceptEncoding = c.req.header('Accept-Encoding');

    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (!isInsideRoot(root, real)) return notFoundNoStore();
      const st = fs.statSync(real);
      if (st.isFile()) {
        const ext = path.extname(real).toLowerCase();
        const isImmutableHashed = decodedUrl.startsWith('/assets/') && ext !== '.html';
        const cacheControl = isImmutableHashed
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
        return serveFileResponse(
          real,
          st,
          ext,
          cacheControl,
          c.req.method,
          ifNoneMatch,
          acceptEncoding,
        );
      }
    }

    if (decodedUrl.startsWith('/assets/') || path.posix.extname(decodedUrl) !== '') {
      return notFoundNoStore();
    }

    const accept = c.req.header('accept') ?? '*/*';
    if (
      (c.req.method === 'GET' || c.req.method === 'HEAD') &&
      (accept.includes('text/html') || accept.includes('*/*'))
    ) {
      const indexStat = fs.statSync(indexHtmlPath);
      return serveFileResponse(
        indexHtmlPath,
        indexStat,
        '.html',
        'no-cache',
        c.req.method,
        ifNoneMatch,
        acceptEncoding,
      );
    }

    return notFoundNoStore();
  });
}
