import type { ZodType } from "zod";

let callApiDataLoader: Promise<typeof import("./api-response").callApiData> | null =
  null;
function loadCallApiData() {
  return (callApiDataLoader ??= import("./api-response")
    .then((m) => m.callApiData)
    .catch((err) => {
      callApiDataLoader = null;
      throw err;
    }));
}

export type ApiQueryValue = string | number | boolean | undefined;
export type ApiQuery = Readonly<Record<string, ApiQueryValue>>;

export interface ApiRequestOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly query?: ApiQuery;
  readonly json?: unknown;
  readonly headers?: HeadersInit;
  readonly signal?: AbortSignal;
  readonly cache?: RequestCache;
}

function requestUrl(path: string, query?: ApiQuery): string {
  if (query === undefined) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded.length > 0 ? `${path}?${encoded}` : path;
}

function buildRequest(path: string, options: ApiRequestOptions = {}) {
  const headers = new Headers(options.headers);
  const hasJson = Object.prototype.hasOwnProperty.call(options, "json");
  if (hasJson && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    ...(hasJson ? { body: JSON.stringify(options.json) } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.cache !== undefined ? { cache: options.cache } : {}),
  };
  return { url: requestUrl(path, options.query), init };
}

/**
 * 同源 API 的显式强类型通道：请求形态由调用端口约束，响应 data 必须通过 Zod。
 * 不依赖服务端 Hono 路由泛型，适配命令式挂载的 v3 服务。
 */
export function createTypedApiClient(send: typeof fetch) {
  async function request<T>(
    schema: ZodType<T>,
    path: string,
    options: ApiRequestOptions = {},
  ): Promise<T> {
    const { url, init } = buildRequest(path, options);
    const responsePromise = send(url, init);
    responsePromise.catch(() => {});
    const callApiData = await loadCallApiData();
    return callApiData(schema, () => responsePromise);
  }

  async function requestLazy<T>(
    loadSchema: () => Promise<ZodType<T>>,
    path: string,
    options: ApiRequestOptions = {},
  ): Promise<T> {
    const { url, init } = buildRequest(path, options);
    const responsePromise = send(url, init);
    responsePromise.catch(() => {});
    const [callApiData, schema] = await Promise.all([
      loadCallApiData(),
      loadSchema(),
    ]);
    return callApiData(schema, () => responsePromise);
  }

  return Object.freeze({ request, requestLazy });
}

export type TypedApiClient = ReturnType<typeof createTypedApiClient>;
