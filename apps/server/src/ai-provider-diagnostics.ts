import { lookup } from 'node:dns';
import { lookup as lookupAll } from 'node:dns/promises';
import { request } from 'node:https';
import net from 'node:net';
import { z } from 'zod';
import {
  AI_CONNECTION_TEST_TIMEOUT_MS,
  AI_CONNECTION_MODEL_MAX_CHARS,
  AI_PROVIDER_MODELS_MAX_COUNT,
} from '@tutor/contract';

export interface AiProviderPromptImage {
  readonly mimeType: 'image/png';
  readonly base64: string;
}

const VISION_FALLBACK_HEADER =
  '[提示：当前所连 AI 模型不支持读取手写图片，以下仅依据题干与文字作答分析]';

class ProviderHttpStatusError extends Error {
  constructor(public readonly statusCode: number) {
    super('AI provider rejected diagnostic');
    this.name = 'ProviderHttpStatusError';
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true; // Includes TEST-NET-1.
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6(raw: string): number[] | null {
  let ip = raw.toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4 = ip.slice(lastColon + 1);
    const octets = ipv4.split('.').map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function isPrivateIpv6(ip: string): boolean {
  const g = expandIpv6(ip);
  if (!g) return true;
  const isAllZero = g.every((x) => x === 0);
  if (isAllZero) return true; // ::/128
  const isLoopback = g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
  if (isLoopback) return true; // ::1/128
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true; // NAT64
  // IPv4-mapped ::ffff:0:0/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const a = (g[6]! >> 8) & 0xff;
    const b = g[6]! & 0xff;
    const c = (g[7]! >> 8) & 0xff;
    const d = g[7]! & 0xff;
    return isPrivateIpv4(`${a}.${b}.${c}.${d}`);
  }
  if (g[0] === 0x2001 && g[1]! < 0x0200) return true; // IETF protocol assignments, including benchmarking and ORCHID.
  if (g[4] === 0x0000 || g[4] === 0x0200) {
    if (g[5] === 0x5efe) {
      const high = g[6]!;
      const low = g[7]!;
      if (isPrivateIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`)) return true;
    }
  }
  // Only globally routed unicast blocks, excluding transition mechanisms.
  return (g[0]! & 0xe000) !== 0x2000 || g[0] === 0x2002;
}

export function isAllowedHttpsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password || u.search || u.hash) return false;
  let host = u.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  host = host.replace(/\.+$/, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  const ipKind = net.isIP(host);
  return ipKind === 0 || isAllowedAddress(host);
}

function isAllowedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return !isPrivateIpv4(ip);
  if (family === 6) return !isPrivateIpv6(ip);
  return false;
}

const guardedLookup: net.LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const first = addresses[0];
    if (!first || addresses.some(({ address }) => !isAllowedAddress(address))) {
      return callback(new Error('Blocked AI provider address'), '', 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

export async function resolvesToPublicAddresses(raw: string): Promise<boolean> {
  if (!isAllowedHttpsUrl(raw)) return false;
  const hostname = new URL(raw).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), AI_CONNECTION_TEST_TIMEOUT_MS); });
    return await Promise.race([deadline, lookupAll(hostname, { all: true }).then(addresses =>
      addresses.length > 0 && addresses.every(({ address }) => isAllowedAddress(address)))]);
  } catch { return false; }
  finally { clearTimeout(timer); }
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function requestProviderJson(
  baseUrl: string,
  apiKey: string,
  completion?: {
    model: string;
    prompt: string;
    maxTokens: number;
    signal?: AbortSignal;
    images?: readonly AiProviderPromptImage[];
  },
): Promise<unknown> {
  if (!isAllowedHttpsUrl(baseUrl)) return Promise.reject(new Error('Invalid AI provider address'));
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, '') + (completion === undefined ? '/models' : '/chat/completions');
  const messageContent =
    completion === undefined
      ? undefined
      : completion.images !== undefined && completion.images.length > 0
        ? [
            { type: 'text', text: completion.prompt },
            ...completion.images.map((img) => ({
              type: 'image_url',
              image_url: { url: 'data:' + img.mimeType + ';base64,' + img.base64 },
            })),
          ]
        : completion.prompt;
  const payload = completion === undefined ? undefined : JSON.stringify({
    model: completion.model,
    messages: [{ role: 'user', content: messageContent }],
    max_tokens: completion.maxTokens,
    stream: false,
  });
  const signal = completion?.signal === undefined ? AbortSignal.timeout(AI_CONNECTION_TEST_TIMEOUT_MS)
    : AbortSignal.any([completion.signal, AbortSignal.timeout(45_000)]);
  return new Promise((resolve, reject) => {
    // The addresses checked by guardedLookup are the ones passed to the socket.
    const outgoing = request(url, {
      method: payload === undefined ? 'GET' : 'POST',
      agent: false,
      lookup: guardedLookup,
      signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
    }, async (response) => {
      try {
        if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
          const code = response.statusCode;
          response.destroy();
          if (code !== undefined) throw new ProviderHttpStatusError(code);
          throw new Error('AI provider rejected diagnostic');
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const value of response) {
          if (!Buffer.isBuffer(value)) throw new Error('Invalid AI provider response');
          bytes += value.length;
          if (bytes > MAX_RESPONSE_BYTES) throw new Error('AI provider response too large');
          chunks.push(value);
        }
        const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    outgoing.on('error', reject);
    outgoing.end(payload);
  });
}

const providerReplySchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().trim().min(1) }) })).min(1),
});
const providerModelsSchema = z.object({ data: z.array(z.unknown()) });
const providerModelSchema = z.object({ id: z.string().trim().min(1).max(AI_CONNECTION_MODEL_MAX_CHARS) });

export async function fetchDiagnosticModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const response = providerModelsSchema.parse(await requestProviderJson(baseUrl, apiKey));
  const models = new Set<string>();
  for (const item of response.data) {
    const model = providerModelSchema.safeParse(item);
    if (!model.success) continue;
    const { id } = model.data;
    if (!id.includes(apiKey)) models.add(id);
    if (models.size === AI_PROVIDER_MODELS_MAX_COUNT) break;
  }
  return [...models];
}

export async function testDiagnosticModel(baseUrl: string, apiKey: string, model: string): Promise<boolean> {
  try {
    return providerReplySchema.safeParse(await requestProviderJson(baseUrl, apiKey, { model, prompt: 'Reply with OK.', maxTokens: 16 })).success;
  } catch {
    return false;
  }
}

export async function completeProviderPrompt(
  baseUrl: string,
  apiKey: string,
  model: string,
  prompt: string,
  signal: AbortSignal,
  images?: readonly AiProviderPromptImage[],
): Promise<string> {
  const hasImages = images !== undefined && images.length > 0;
  try {
    const reply = providerReplySchema.parse(
      await requestProviderJson(baseUrl, apiKey, {
        model,
        prompt,
        maxTokens: 2048,
        signal,
        ...(hasImages ? { images } : {}),
      }),
    );
    return reply.choices[0]!.message.content;
  } catch (error) {
    if (
      hasImages &&
      !signal.aborted &&
      error instanceof ProviderHttpStatusError &&
      (error.statusCode === 400 || error.statusCode === 422)
    ) {
      const fallbackReply = providerReplySchema.parse(
        await requestProviderJson(baseUrl, apiKey, {
          model,
          prompt,
          maxTokens: 2048,
          signal,
        }),
      );
      return `${VISION_FALLBACK_HEADER}\n\n${fallbackReply.choices[0]!.message.content}`;
    }
    throw error;
  }
}
