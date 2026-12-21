import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const DEFAULT_WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));

const MIME_BY_EXT = Object.freeze({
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
});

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

function isInsideRoot(root, candidate) {
  if (process.platform === 'win32') {
    const r = root.toLowerCase();
    const c = candidate.toLowerCase();
    return c === r || c.startsWith(r + sep);
  }
  return candidate === root || candidate.startsWith(root + sep);
}

function acceptsGzip(headerVal) {
  if (typeof headerVal !== 'string' || !headerVal.includes('gzip')) return false;
  for (const part of headerVal.split(',')) {
    const tokens = part.trim().split(';').map((s) => s.trim());
    if (tokens[0]?.toLowerCase() !== 'gzip' && tokens[0] !== '*') continue;
    const qPart = tokens.slice(1).find((t) => /^q=/i.test(t));
    if (!qPart) return true;
    const q = Number(qPart.slice(2));
    if (Number.isFinite(q) && q > 0) return true;
  }
  return false;
}

function buildWeakEtag(st, gzipEncoded) {
  return `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}${gzipEncoded ? '-gz' : ''}"`;
}

function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch.trim()) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return ifNoneMatch.split(',').some((part) => part.trim().replace(/^W\//, '') === bare);
}

function sendNotFoundNoStore(req, res) {
  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : '404 Not Found');
  return true;
}

function streamStaticFile(req, res, filePath, st, ext, cacheControl) {
  const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const compressible = COMPRESSIBLE_EXTS.has(ext) && st.size >= GZIP_MIN_BYTES;
  const useGzip = compressible && acceptsGzip(req.headers['accept-encoding']);
  const etag = buildWeakEtag(st, useGzip);
  const headers = {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
    ETag: etag,
  };
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip';
  } else {
    headers['Content-Length'] = String(st.size);
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD' || st.size === 0) {
    res.end();
    return true;
  }
  const fsStream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  if (!useGzip) {
    fsStream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    fsStream.pipe(res);
    return true;
  }
  const gz = createGzip({ level: 6 });
  fsStream.on('error', () => gz.destroy());
  res.on('close', () => {
    if (!fsStream.destroyed) fsStream.destroy();
  });
  fsStream.pipe(gz).pipe(res);
  return true;
}

export function createV22WebStaticHandler({ webRoot, publicUrl = process.env.PUBLIC_URL ?? '' } = {}) {
  let resolvedRoot = null;
  let indexHtmlPath = null;
  if (webRoot !== null && webRoot !== false) {
    const candidateRoot = typeof webRoot === 'string' && webRoot.length > 0 ? resolve(webRoot) : DEFAULT_WEB_DIST;
    if (existsSync(join(candidateRoot, 'index.html'))) {
      resolvedRoot = realpathSync(candidateRoot);
      indexHtmlPath = join(resolvedRoot, 'index.html');
    } else if (typeof webRoot === 'string' && webRoot.length > 0) {
      throw new Error(`v2.2 webRoot requires index.html inside ${candidateRoot}`);
    }
  }

  return function handlePublicAndWebGet(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      return sendNotFoundNoStore(req, res);
    }

    if (pathname === '/api/health' || pathname === '/api/public/health') {
      const payload = JSON.stringify({
        ok: true,
        data: { status: 'ok', storageLayout: 'v2.2-dual-db-dual-pool', runtime: 'ownclass-v2.2' },
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return true;
    }

    if (pathname === '/api/public/config') {
      const configuredUrl = String(publicUrl || process.env.PUBLIC_URL || '').trim();
      const effectiveUrl = configuredUrl || `http://${req.headers.host || '127.0.0.1'}`;
      const payload = JSON.stringify({
        ok: true,
        data: {
          pwaEnabled: /^https:\/\//i.test(configuredUrl),
          publicUrl: effectiveUrl,
          storageLayout: 'v2.2-dual-db-dual-pool',
          runtime: 'ownclass-v2.2',
        },
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return true;
    }

    if (
      pathname === '/api' ||
      pathname.startsWith('/api/') ||
      pathname === '/blobs' ||
      pathname.startsWith('/blobs/') ||
      pathname === '/media_public' ||
      pathname.startsWith('/media_public/') ||
      pathname === '/mcp' ||
      pathname.startsWith('/mcp/') ||
      pathname === '/v22' ||
      pathname.startsWith('/v22/')
    ) {
      return sendNotFoundNoStore(req, res);
    }

    if (!resolvedRoot || !indexHtmlPath) {
      return sendNotFoundNoStore(req, res);
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return sendNotFoundNoStore(req, res);
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      return sendNotFoundNoStore(req, res);
    }

    const relTarget = decoded.replace(/^\/+/, '');
    const candidate = relTarget ? resolve(resolvedRoot, relTarget) : indexHtmlPath;
    if (!isInsideRoot(resolvedRoot, candidate)) {
      return sendNotFoundNoStore(req, res);
    }

    if (existsSync(candidate)) {
      const real = realpathSync(candidate);
      if (!isInsideRoot(resolvedRoot, real)) return sendNotFoundNoStore(req, res);
      const st = statSync(real);
      if (st.isFile()) {
        const ext = extname(real).toLowerCase();
        const cacheControl =
          decoded.startsWith('/assets/') && ext !== '.html' ? 'public, max-age=31536000, immutable' : 'no-cache';
        return streamStaticFile(req, res, real, st, ext, cacheControl);
      }
    }

    if (decoded.startsWith('/assets/') || posix.extname(decoded) !== '') {
      return sendNotFoundNoStore(req, res);
    }

    const accept = String(req.headers.accept ?? '*/*');
    if (accept.includes('text/html') || accept.includes('*/*')) {
      const indexStat = statSync(indexHtmlPath);
      return streamStaticFile(req, res, indexHtmlPath, indexStat, '.html', 'no-cache');
    }

    return sendNotFoundNoStore(req, res);
  };
}
