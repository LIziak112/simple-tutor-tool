import type { GzipJsonMessages } from "@/features/runtime/client-types";
import { isAbortReason, throwShellError } from "@/lib/api-response";
import { combineScopeSignal } from "../response-scope";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createInkClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { fetch } = http;
  async function fetchGzipJson(
    path: string,
    msg: GzipJsonMessages,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const current = combineScopeSignal(http.signal, signal ?? null);
    try {
      current.signal.throwIfAborted();
      let res: Response;
      try {
        res = await fetch(path, { signal: current.signal });
      } catch (error) {
        current.signal.throwIfAborted();
        if (isAbortReason(error)) throw error;
        throw new Error(msg.network);
      }
      if (!res.ok) await throwShellError(res);
      if (typeof DecompressionStream === "undefined") {
        throw new Error(msg.unsupported);
      }
      if (res.body === null) throw new Error(msg.network);
      let text: string;
      try {
        text = await new Response(
          res.body.pipeThrough(new DecompressionStream("gzip"), {
            signal: current.signal,
          }),
        ).text();
      } catch (err) {
        current.signal.throwIfAborted();
        if (isAbortReason(err)) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        if (/terminated|aborted|network|fetch failed/i.test(detail)) {
          throw new Error(msg.network);
        }
        throw new Error(msg.decompress);
      }
      current.signal.throwIfAborted();
      try {
        const result: unknown = JSON.parse(text);
        current.signal.throwIfAborted();
        return result;
      } catch {
        current.signal.throwIfAborted();
        throw new Error(msg.corrupt);
      }
    } finally {
      current.finish();
    }
  }
  return {
    fetchGzipJson,
  };
}
