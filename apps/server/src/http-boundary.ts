/**
 * Root HTTP Gateway Boundary (`apps/server/src/http-boundary.ts`)
 *
 * Centralizes:
 * 1. Streaming request-body byte caps (`readStreamBoundedBytes`, `readJsonBounded`, `parseJsonBody`)
 *    that cancel oversized streams immediately instead of buffering unbounded payloads in memory.
 * 2. W3C Fetch-Metadata + multi-origin `PUBLIC_URL` CSRF protection (`checkCsrfRequest`).
 * 3. Per-request `x-request-id` correlation, unified baseline security headers, and single-line
 *    redacted JSON error logging (`writeStructuredServerErrorLog`).
 */
import crypto from 'node:crypto';
import { STUDENT_SESSION_COOKIE, TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import type { z } from 'zod';
import { readCookieValue } from './host-crypto-primitives.js';

export const MAX_BODY_BYTES = 4 * 1024 * 1024;

const REQUEST_ID_ACCEPT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_HOST_AUTHORITY_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/;

const SIMPLE_FORM_CONTENT_TYPES = new Set([
  'application/x-www-form-urlencoded',
  'text/plain',
  'multipart/form-data',
]);

/**
 * Headers that a browser or reverse proxy can attach automatically on a cross-site HTML `<form>`
 * submission without triggering a CORS preflight. Any header NOT matching these (nor `sec-*`)
 * proves a programmatic non-form caller (e.g. `x-portal`, `x-device-id`, `authorization`).
 */
const NON_CUSTOM_FORM_HEADERS = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'cdn-loop',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'date',
  'dnt',
  'early-data',
  'expect',
  'forwarded',
  'from',
  'host',
  'keep-alive',
  'max-forwards',
  'origin',
  'pragma',
  'priority',
  'purpose',
  'range',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'true-client-ip',
  'upgrade',
  'upgrade-insecure-requests',
  'user-agent',
  'via',
  'warning',
  'x-amzn-trace-id',
  'x-cloud-trace-context',
  'x-correlation-id',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-prefix',
  'x-forwarded-proto',
  'x-forwarded-scheme',
  'x-forwarded-server',
  'x-forwarded-ssl',
  'x-real-ip',
  'x-request-id',
  'x-scheme',
]);

export type BoundedBytesResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly status: 400 | 413; readonly message: string };

export type BoundedJsonResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string };

export type ParsedJsonBodyResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string };

export type BoundedStreamOptions = {
  readonly tooLargeMessage?: string;
  readonly invalidLengthMessage?: string;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function defaultPayloadLimitMessage(maxBytes: number): string {
  const mib = maxBytes / (1024 * 1024);
  if (Number.isInteger(mib) && mib > 0) {
    return `Payload exceeds ${mib}MB limit.`;
  }
  return `Payload exceeds ${maxBytes} bytes limit.`;
}

export async function readStreamBoundedBytes(
  req: Request,
  maxBytes: number,
  options?: BoundedStreamOptions,
): Promise<BoundedBytesResult> {
  const tooLargeMsg = options?.tooLargeMessage ?? defaultPayloadLimitMessage(maxBytes);
  const declared = req.headers.get('content-length');
  if (declared !== null && declared.trim() !== '') {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
      await req.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: 400,
        message: options?.invalidLengthMessage ?? 'Invalid Content-Length header.',
      };
    }
    if (Number(trimmed) > maxBytes) {
      await req.body?.cancel().catch(() => undefined);
      return { ok: false, status: 413, message: tooLargeMsg };
    }
  }

  if (!req.body) {
    return { ok: true, bytes: Buffer.alloc(0) };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = req.body.getReader();
  } catch {
    return { ok: false, status: 400, message: 'Request body stream is unavailable.' };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, message: tooLargeMsg };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false, status: 400, message: 'Failed to read request body stream.' };
  } finally {
    reader.releaseLock();
  }

  return {
    ok: true,
    bytes: totalBytes === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes),
  };
}

export async function readJsonBounded(
  req: Request,
  maxBytes = MAX_BODY_BYTES,
  options?: BoundedStreamOptions,
): Promise<BoundedJsonResult> {
  const ct = req.headers.get('content-type') ?? '';
  if (!ct.toLowerCase().includes('application/json')) {
    await req.body?.cancel().catch(() => undefined);
    return { ok: false, status: 415, message: 'Content-Type must be application/json.' };
  }
  const raw = await readStreamBoundedBytes(req, maxBytes, options);
  if (!raw.ok) return raw;
  if (raw.bytes.byteLength === 0) return { ok: true, data: {} };
  try {
    const parsed: unknown = JSON.parse(raw.bytes.toString('utf8'));
    if (!isPlainObject(parsed)) {
      return { ok: false, status: 400, message: 'Request body must be a JSON object.' };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, status: 400, message: 'Invalid JSON body.' };
  }
}

export async function parseJsonBody<T>(
  req: Request,
  schema: z.ZodType<T>,
  options?: {
    readonly maxBytes?: number;
    readonly tooLargeMessage?: string;
    readonly invalidMessage?: string;
  },
): Promise<ParsedJsonBodyResult<T>> {
  const body = await readJsonBounded(
    req,
    options?.maxBytes ?? MAX_BODY_BYTES,
    options?.tooLargeMessage ? { tooLargeMessage: options.tooLargeMessage } : undefined,
  );
  if (!body.ok) return body;
  const parsed = schema.safeParse(body.data);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      message: options?.invalidMessage ?? parsed.error.issues[0]?.message ?? 'Invalid request parameters.',
    };
  }
  return { ok: true, data: parsed.data };
}

export async function parseMultipartBytes(
  bodyBytes: Uint8Array | Buffer,
  contentType: string,
): Promise<FormData> {
  return new Response(new Uint8Array(bodyBytes), {
    headers: { 'Content-Type': contentType },
  }).formData();
}

export async function readMultipartFileBytes(file: Blob): Promise<Buffer> {
  return Buffer.from(await file.arrayBuffer());
}

export const CSRF_EXEMPT_PATHS = Object.freeze([
  '/mcp',
  '/mcp/student',
  '/mcp/personal',
  '/api/teacher/backup/ops-snapshot',
] as const);

function normalizeHttpOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseAllowedPublicOrigins(rawPublicUrl = process.env['PUBLIC_URL']): string[] {
  if (!rawPublicUrl) return [];
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const part of rawPublicUrl.split(',')) {
    const origin = normalizeHttpOrigin(part);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      origins.push(origin);
    }
  }
  return origins;
}

function resolveForwardedOrigin(req: Request, reqUrl: URL): string | null {
  const rawProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const proto =
    rawProto === 'https' || rawProto === 'http'
      ? rawProto
      : reqUrl.protocol === 'https:'
        ? 'https'
        : 'http';
  const rawHost = (req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? '')
    .split(',')[0]
    ?.trim();
  if (!rawHost || !SAFE_HOST_AUTHORITY_PATTERN.test(rawHost)) return null;
  return normalizeHttpOrigin(`${proto}://${rawHost}`);
}

export function resolveAllowedOrigins(
  req: Request,
  trustedProxyPeer: boolean,
  rawPublicUrl = process.env['PUBLIC_URL'],
): Set<string> {
  const configured = parseAllowedPublicOrigins(rawPublicUrl);
  if (configured.length > 0) {
    return new Set(configured);
  }
  const reqUrl = new URL(req.url);
  const allowed = new Set<string>([reqUrl.origin]);
  const hostHeader = req.headers.get('host')?.split(',')[0]?.trim();
  if (hostHeader && SAFE_HOST_AUTHORITY_PATTERN.test(hostHeader)) {
    const hostOrigin = normalizeHttpOrigin(`${reqUrl.protocol}//${hostHeader}`);
    if (hostOrigin) allowed.add(hostOrigin);
  }
  if (trustedProxyPeer) {
    const forwarded = resolveForwardedOrigin(req, reqUrl);
    if (forwarded) allowed.add(forwarded);
  }
  return allowed;
}

export function resolveEffectivePublicOrigin(
  req: Request,
  trustedProxyPeer: boolean,
  rawPublicUrl = process.env['PUBLIC_URL'],
): string {
  const reqUrl = new URL(req.url);
  const configured = parseAllowedPublicOrigins(rawPublicUrl);
  if (configured.length > 0) {
    const reqOriginHeader = req.headers.get('origin');
    const normalizedHeader = reqOriginHeader ? normalizeHttpOrigin(reqOriginHeader) : null;
    if (normalizedHeader && configured.includes(normalizedHeader)) {
      return normalizedHeader;
    }
    const targetCandidate =
      (trustedProxyPeer ? resolveForwardedOrigin(req, reqUrl) : null) ?? reqUrl.origin;
    if (configured.includes(targetCandidate)) {
      return targetCandidate;
    }
    return configured[0] ?? reqUrl.origin;
  }
  if (trustedProxyPeer) {
    const forwarded = resolveForwardedOrigin(req, reqUrl);
    if (forwarded) return forwarded;
  }
  return reqUrl.origin;
}

function isMcpBearerPath(pathname: string): boolean {
  return pathname === '/mcp' || pathname === '/mcp/student' || pathname === '/mcp/personal';
}

function requiresCsrfCheck(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') {
    return upper === 'GET' && pathname === '/api/teacher/backup/download';
  }
  return true;
}

function hasSessionCookie(cookieHeader: string | null): boolean {
  if (!cookieHeader) return false;
  return Boolean(
    readCookieValue(cookieHeader, TEACHER_SESSION_COOKIE) ||
      readCookieValue(cookieHeader, STUDENT_SESSION_COOKIE),
  );
}

function isSimpleOrMissingContentType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) return true;
  const essence = contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '';
  return essence.length === 0 || SIMPLE_FORM_CONTENT_TYPES.has(essence);
}

function hasCustomClientHeader(headers: Headers): boolean {
  for (const [rawName] of headers) {
    const name = rawName.toLowerCase();
    if (NON_CUSTOM_FORM_HEADERS.has(name)) continue;
    if (name.startsWith('sec-')) continue;
    return true;
  }
  return false;
}

export type CsrfCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly status: 403;
      readonly kind: 'mcp' | 'portal';
      readonly message: string;
    };

export function checkCsrfRequest(
  req: Request,
  options?: { readonly trustedProxyPeer?: boolean; readonly rawPublicUrl?: string },
): CsrfCheckResult {
  const reqUrl = new URL(req.url);
  const pathname = reqUrl.pathname;

  if (!requiresCsrfCheck(req.method, pathname)) {
    return { allowed: true };
  }

  // Exemption 2: HMAC challenge-signed local ops backup snapshot endpoint.
  if (pathname === '/api/teacher/backup/ops-snapshot') {
    return { allowed: true };
  }

  const trustedProxyPeer = options?.trustedProxyPeer === true;
  const allowedOrigins = resolveAllowedOrigins(req, trustedProxyPeer, options?.rawPublicUrl);
  const rawOrigin = req.headers.get('origin');

  // Exemption 1: Pure Bearer MCP endpoints (`/mcp`, `/mcp/student`, `/mcp/personal`).
  // Still enforce `Origin` when sent so browser cross-site requests cannot probe MCP endpoints.
  if (isMcpBearerPath(pathname)) {
    if (rawOrigin !== null) {
      const normalized = normalizeHttpOrigin(rawOrigin);
      if (!normalized || !allowedOrigins.has(normalized)) {
        return {
          allowed: false,
          status: 403,
          kind: 'mcp',
          message: 'Invalid request origin or host.',
        };
      }
    }
    return { allowed: true };
  }

  const rawSecFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (rawSecFetchSite === 'cross-site') {
    return {
      allowed: false,
      status: 403,
      kind: 'portal',
      message: '不允许跨站请求。',
    };
  }

  // Layer 1: `Origin` present -> must match allowed origins set.
  if (rawOrigin !== null) {
    const normalized = normalizeHttpOrigin(rawOrigin);
    if (!normalized || !allowedOrigins.has(normalized)) {
      return {
        allowed: false,
        status: 403,
        kind: 'portal',
        message: '不允许跨站请求。',
      };
    }
    return { allowed: true };
  }

  // Layer 2: `Origin` absent, `Sec-Fetch-Site` present -> only `same-origin` or `none` allowed (`cross-site` and `same-site` blocked).
  if (rawSecFetchSite !== undefined && rawSecFetchSite !== '') {
    if (rawSecFetchSite === 'same-origin' || rawSecFetchSite === 'none') {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      kind: 'portal',
      message: '不允许跨站请求。',
    };
  }

  // Layer 3: Both `Origin` and `Sec-Fetch-Site` absent -> block cookie-authenticated bodyless/missing-Content-Type and simple/multipart payloads lacking custom headers.
  if (
    hasSessionCookie(req.headers.get('cookie')) &&
    isSimpleOrMissingContentType(req.headers.get('content-type')) &&
    !hasCustomClientHeader(req.headers)
  ) {
    return {
      allowed: false,
      status: 403,
      kind: 'portal',
      message: '不允许跨站表单请求。',
    };
  }

  return { allowed: true };
}

export type RequestTrace = {
  readonly requestId: string;
  readonly startMs: number;
};

const requestTraceStore = new WeakMap<Request, RequestTrace>();

export function resolveRequestIdHeader(incomingHeader: string | null | undefined): string {
  const trimmed = incomingHeader?.trim() ?? '';
  if (trimmed.length > 0 && REQUEST_ID_ACCEPT_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return crypto.randomUUID();
}

export function getOrInitRequestTrace(req: Request, monotonicMs: () => number): RequestTrace {
  const existing = requestTraceStore.get(req);
  if (existing) return existing;
  const trace: RequestTrace = {
    requestId: resolveRequestIdHeader(req.headers.get('x-request-id')),
    startMs: monotonicMs(),
  };
  requestTraceStore.set(req, trace);
  return trace;
}

export function isHttpsRequest(
  req: Request,
  trustedProxyPeer: boolean,
  rawPublicUrl = process.env['PUBLIC_URL'],
): boolean {
  if (req.url.startsWith('https://')) return true;
  if (parseAllowedPublicOrigins(rawPublicUrl).some((origin) => origin.startsWith('https://'))) {
    return true;
  }
  if (trustedProxyPeer) {
    const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}

export function buildGatewayHeaderPairs(options: {
  readonly requestId: string;
  readonly isHttps: boolean;
  readonly existingHeaders?: Headers;
}): ReadonlyArray<readonly [string, string]> {
  const existing = options.existingHeaders;
  const pairs: Array<readonly [string, string]> = [['x-request-id', options.requestId]];
  if (!existing?.has('x-content-type-options')) {
    pairs.push(['X-Content-Type-Options', 'nosniff']);
  }
  if (!existing?.has('x-frame-options')) {
    pairs.push(['X-Frame-Options', 'DENY']);
  }
  if (!existing?.has('referrer-policy')) {
    pairs.push(['Referrer-Policy', 'strict-origin-when-cross-origin']);
  }
  if (!existing?.has('content-security-policy')) {
    pairs.push(['Content-Security-Policy', "frame-ancestors 'none'"]);
  }
  if (options.isHttps && !existing?.has('strict-transport-security')) {
    pairs.push(['Strict-Transport-Security', 'max-age=31536000; includeSubDomains']);
  }
  return pairs;
}

export function applyGatewayResponseHeaders(
  res: Response,
  options: { readonly requestId: string; readonly isHttps: boolean },
): Response {
  const pairs = buildGatewayHeaderPairs({
    requestId: options.requestId,
    isHttps: options.isHttps,
    existingHeaders: res.headers,
  });
  try {
    for (const [name, value] of pairs) {
      res.headers.set(name, value);
    }
    return res;
  } catch {
    const clonedHeaders = new Headers(res.headers);
    for (const [name, value] of pairs) {
      clonedHeaders.set(name, value);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: clonedHeaders,
    });
  }
}

export function sanitizeLoggedPath(rawUrl: string): string {
  let pathname = rawUrl;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    pathname = rawUrl.split('?')[0] ?? rawUrl;
  }
  return pathname
    .replace(/^(\/api\/public\/s\/)[^/]+/, '$1[REDACTED]')
    .replace(/^(\/api\/public\/ai\/share\/)[^/]+/, '$1[REDACTED]')
    .replace(/^(\/s\/)(?!login$|home$|settings$|courses$|lectures$|reports$|records$|wrong$|memos$|cognitive$|assignments$|runs$|attempts$|notebook$)[^/]+/, '$1[REDACTED]');
}

export function redactSensitiveLogText(raw: string): string {
  let text = raw;
  const masterSecret = process.env['OWNCLASS_SECRET_KEY']?.trim();
  if (masterSecret && masterSecret.length >= 8) {
    text = text.replaceAll(masterSecret, '[REDACTED_SECRET]');
  }
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(tutor_session|tutor_student_session)=[^;\s"'&]+/gi, '$1=[REDACTED]')
    .replace(/\b(octok|stulnk)_[A-Za-z0-9._~-]+/g, '$1_[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._~-]{8,}/g, 'sk-[REDACTED]')
    .replace(/\b(authorization|cookie|set-cookie|x-api-key|ownclass_secret_key)\s*([:=])\s*([^\r\n"']+)/gi, '$1$2 [REDACTED]')
    .replace(/(\/api\/public\/(?:s|ai\/share)\/)[^\s/?#"']+/g, '$1[REDACTED]');
}

export function writeStructuredServerErrorLog(input: {
  readonly ts: string;
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly durationMs: number;
  readonly error: unknown;
}): void {
  const errText =
    input.error instanceof Error
      ? `${input.error.name}: ${input.error.message}`
      : String(input.error);
  const stackText =
    input.error instanceof Error && typeof input.error.stack === 'string'
      ? redactSensitiveLogText(input.error.stack)
      : null;
  const payload = {
    level: 'error',
    ts: input.ts,
    requestId: input.requestId,
    method: input.method,
    path: sanitizeLoggedPath(input.url),
    status: input.status,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    error: redactSensitiveLogText(errText),
    stack: stackText,
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}
