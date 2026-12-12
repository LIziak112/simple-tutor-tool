import zlib from 'node:zlib';
import { promisify } from 'node:util';
import type { MiddlewareHandler } from 'hono';

const gzipAsync = promisify(zlib.gzip);
const MIN_COMPRESS_BYTES = 1024;
const MAX_COMPRESS_BYTES = 16 * 1024 * 1024;

function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  if (lower.includes('text/event-stream')) return false;
  return (
    lower.startsWith('application/json') ||
    lower.startsWith('text/plain') ||
    lower.startsWith('text/csv')
  );
}

export function acceptsGzipEncoding(acceptEncoding: string | undefined): boolean {
  if (!acceptEncoding) return false;
  return /(?:^|,)\s*gzip(?:\s*;\s*q=(?!0(?:\.0+)?(?:\s|,|$))[0-9.]+)?(?:\s*,|$)/i.test(
    acceptEncoding,
  );
}

type BoundedStreamReadResult =
  | { readonly kind: 'buffered'; readonly buffer: Buffer }
  | { readonly kind: 'passthrough'; readonly stream: ReadableStream<Uint8Array> };

function createReconstructedPassthroughStream(
  queuedChunks: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let idx = 0;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      reader.releaseLock();
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx < queuedChunks.length) {
        controller.enqueue(queuedChunks[idx++]!);
        return;
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

async function readStreamBoundedOrPassthrough(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<BoundedStreamReadResult> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let handedOffToPassthrough = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      chunks.push(value);
      if (total > maxBytes) {
        handedOffToPassthrough = true;
        return {
          kind: 'passthrough',
          stream: createReconstructedPassthroughStream(chunks, reader),
        };
      }
    }
    return { kind: 'buffered', buffer: Buffer.concat(chunks, total) };
  } finally {
    if (!handedOffToPassthrough) {
      reader.releaseLock();
    }
  }
}

/**
 * 面向 /api/* 的选择性 gzip 压缩中间件：
 * - 仅压缩 application/json、text/plain、text/csv 且体积在 [1 KiB, 16 MiB] 的 2xx 响应；
 * - 严格跳过 text/event-stream（SSE）、已压缩响应与非 2xx 响应；
 * - 当未声明 Content-Length 的流式响应超过 16 MiB 上限时，自动拼接已读前缀与剩余流无损透传，绝不截断或锁死响应流。
 */
export const selectiveApiGzip: MiddlewareHandler = async (c, next) => {
  await next();

  if (c.req.method === 'HEAD') return;
  if (!acceptsGzipEncoding(c.req.header('accept-encoding'))) return;

  const res = c.res;
  if (!res || res.status < 200 || res.status >= 300 || res.status === 204) return;
  if (res.headers.has('content-encoding')) return;
  if (!isCompressibleContentType(res.headers.get('content-type'))) return;

  const declaredLen = Number(res.headers.get('content-length') ?? 'NaN');
  if (
    Number.isFinite(declaredLen) &&
    (declaredLen < MIN_COMPRESS_BYTES || declaredLen > MAX_COMPRESS_BYTES)
  ) {
    return;
  }

  if (!res.body) return;
  const readResult = await readStreamBoundedOrPassthrough(res.body, MAX_COMPRESS_BYTES);
  if (readResult.kind === 'passthrough') {
    c.res = new Response(readResult.stream, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return;
  }

  const bodyBuf = readResult.buffer;
  if (bodyBuf.byteLength < MIN_COMPRESS_BYTES) {
    c.res = new Response(bodyBuf, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return;
  }

  const compressed = await gzipAsync(bodyBuf, { level: 6 });
  if (compressed.byteLength >= bodyBuf.byteLength) {
    c.res = new Response(bodyBuf, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return;
  }

  const headers = new Headers(res.headers);
  headers.set('content-encoding', 'gzip');
  headers.set('content-length', String(compressed.byteLength));
  const vary = headers.get('vary');
  if (!vary) {
    headers.set('vary', 'Accept-Encoding');
  } else if (!vary.toLowerCase().includes('accept-encoding')) {
    headers.set('vary', `${vary}, Accept-Encoding`);
  }

  c.res = new Response(compressed, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
};
