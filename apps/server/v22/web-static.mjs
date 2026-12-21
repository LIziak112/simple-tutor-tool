import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));
const RUNTIME_META_TAG = '<meta name="ownclass-runtime" content="v2.2">';
const FALLBACK_INDEX_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${RUNTIME_META_TAG}<title>OwnClass</title></head><body><div id="root"></div></body></html>`;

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

const RESERVED_PREFIXES = ['/api', '/blobs', '/media_public', '/mcp', '/v22'];

function isInsideRoot(root, candidate) {
  const r = process.platform === 'win32' ? root.toLowerCase() : root;
  const c = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  return c === r || c.startsWith(r + sep);
}

function injectRuntimeMeta(html) {
  if (html.includes('name="ownclass-runtime"')) return Buffer.from(html, 'utf8');
  const idx = html.indexOf('</head>');
  const tagged = idx >= 0 ? `${html.slice(0, idx)}${RUNTIME_META_TAG}${html.slice(idx)}` : `${RUNTIME_META_TAG}${html}`;
  return Buffer.from(tagged, 'utf8');
}

function sendBytes(req, res, status, contentType, cacheControl, body) {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(buf.length),
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : buf);
  return true;
}

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SPEC_FILES = Object.freeze({
  'rules.md': { rel: 'docs/dsl/规范.md', contentType: 'text/markdown; charset=utf-8' },
  'example.md': { rel: 'docs/dsl/完整样例.md', contentType: 'text/markdown; charset=utf-8' },
  'prompt.md': { rel: 'docs/dsl/提示词模板.md', contentType: 'text/markdown; charset=utf-8' },
  'schema.json': { rel: 'docs/dsl/schema/content.json', contentType: 'application/json; charset=utf-8' },
  'capabilities.json': { rel: 'docs/dsl/schema/capabilities.json', contentType: 'application/json; charset=utf-8' },
});

export function createV22WebStaticHandler({ webRoot, publicUrl = process.env.PUBLIC_URL ?? '' } = {}) {
  let resolvedRoot = null;
  let indexHtmlBytes = null;
  if (webRoot !== null && webRoot !== false) {
    const explicitRoot = typeof webRoot === 'string' && webRoot.length > 0;
    const candidateRoot = explicitRoot ? resolve(webRoot) : DEFAULT_WEB_DIST;
    if (existsSync(join(candidateRoot, 'index.html'))) {
      resolvedRoot = realpathSync(candidateRoot);
      indexHtmlBytes = injectRuntimeMeta(readFileSync(join(resolvedRoot, 'index.html'), 'utf8'));
    } else if (explicitRoot) {
      throw new Error(`v2.2 webRoot requires index.html inside ${candidateRoot}`);
    } else {
      indexHtmlBytes = Buffer.from(FALLBACK_INDEX_HTML, 'utf8');
    }
  }

  return function handlePublicAndWebGet(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
    }

    if (pathname === '/api/health' || pathname === '/api/public/health') {
      return sendBytes(
        req,
        res,
        200,
        'application/json; charset=utf-8',
        'no-store',
        JSON.stringify({
          ok: true,
          data: {
            status: 'ok',
            time: new Date().toISOString(),
            storageLayout: 'v2.2-dual-db-dual-pool',
            runtime: 'ownclass-v2.2',
          },
        }),
      );
    }

    if (pathname === '/api/public/config') {
      const configuredUrl = String(publicUrl || process.env.PUBLIC_URL || '').trim();
      return sendBytes(
        req,
        res,
        200,
        'application/json; charset=utf-8',
        'no-store',
        JSON.stringify({
          ok: true,
          data: {
            pwaEnabled: /^https:\/\//i.test(configuredUrl),
            publicUrl: configuredUrl || `http://${req.headers.host || '127.0.0.1'}`,
            storageLayout: 'v2.2-dual-db-dual-pool',
            runtime: 'ownclass-v2.2',
          },
        }),
      );
    }

    if (pathname.startsWith('/api/public/spec/')) {
      const fileKey = pathname.slice('/api/public/spec/'.length);
      const spec = SPEC_FILES[fileKey];
      if (!spec) {
        return sendBytes(req, res, 404, 'application/json; charset=utf-8', 'no-store', JSON.stringify({ ok: false, error: 'NOT_FOUND', message: '规范文件不存在' }));
      }
      const absPath = join(REPO_ROOT, spec.rel);
      if (!existsSync(absPath)) {
        return sendBytes(req, res, 404, 'application/json; charset=utf-8', 'no-store', JSON.stringify({ ok: false, error: 'NOT_FOUND', message: '规范文件未找到' }));
      }
      return sendBytes(req, res, 200, spec.contentType, 'no-cache', readFileSync(absPath));
    }

    if (!indexHtmlBytes || RESERVED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
      return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
    }

    if (resolvedRoot) {
      const relTarget = decoded.replace(/^\/+/, '');
      if (!relTarget) {
        return sendBytes(req, res, 200, MIME_BY_EXT['.html'], 'no-cache', indexHtmlBytes);
      }
      const candidate = resolve(resolvedRoot, relTarget);
      if (!isInsideRoot(resolvedRoot, candidate)) {
        return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
      }
      if (existsSync(candidate)) {
        const real = realpathSync(candidate);
        if (!isInsideRoot(resolvedRoot, real)) {
          return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
        }
        const st = statSync(real);
        if (st.isFile()) {
          const ext = extname(real).toLowerCase();
          if (real === join(resolvedRoot, 'index.html')) {
            return sendBytes(req, res, 200, MIME_BY_EXT['.html'], 'no-cache', indexHtmlBytes);
          }
          const cacheControl = decoded.startsWith('/assets/') && ext !== '.html' ? 'public, max-age=31536000, immutable' : 'no-cache';
          res.writeHead(200, {
            'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
            'Content-Length': String(st.size),
            'Cache-Control': cacheControl,
            'X-Content-Type-Options': 'nosniff',
          });
          if (req.method === 'HEAD' || st.size === 0) {
            res.end();
            return true;
          }
          const stream = createReadStream(real);
          stream.on('error', () => {
            if (!res.headersSent) res.writeHead(500);
            res.destroy();
          });
          stream.pipe(res);
          return true;
        }
      }
    }

    if (decoded.startsWith('/assets/') || posix.extname(decoded) !== '') {
      return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
    }

    const accept = String(req.headers.accept ?? '*/*');
    if (accept.includes('text/html') || accept.includes('*/*')) {
      return sendBytes(req, res, 200, MIME_BY_EXT['.html'], 'no-cache', indexHtmlBytes);
    }
    return sendBytes(req, res, 404, 'text/plain; charset=utf-8', 'no-store', '404 Not Found');
  };
}
