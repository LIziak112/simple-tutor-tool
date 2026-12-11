import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  usePortalClients,
  usePortalRuntime,
} from "@/features/runtime/portal-runtime";
import { captureAccountIdentity } from "./account-identity";
import type { AuthOperation } from "./auth-operation";
import { publicSessionKey } from "./public-session";
import { studentMeKey, useApplyStudentAuthed } from "./student-auth";

type EntryResult = {
  readonly token: string;
  readonly attempt: number;
} & (
  | { readonly status: "pending" }
  | { readonly status: "success"; readonly operation: AuthOperation }
  | { readonly status: "error"; readonly error: unknown }
);

/** 一次页面入口拥有兑换和身份应用；结果不跨卸载缓存，也不以设备id提供认证。 */
export function useStudentLinkEntry(token: string) {
  const { loginStudentByLinkApi } = usePortalClients();
  const applyAuthed = useApplyStudentAuthed();
  const { signal } = usePortalRuntime();
  // 每次入口setup只捕获当时的操作；自身写入me导致Host换租约不重做兑换。
  // ref只供下一次token/重试setup取快照，在途exchange不读取后来的端口。
  const operations = useRef({ loginStudentByLinkApi, applyAuthed, signal });
  operations.current = { loginStudentByLinkApi, applyAuthed, signal };
  const queryClient = useQueryClient();
  const generation = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<EntryResult>({
    token,
    attempt: 0,
    status: "pending",
  });
  useEffect(() => {
    if (token.length === 0) return;
    const { loginStudentByLinkApi, applyAuthed, signal } = operations.current;
    const identity = captureAccountIdentity(queryClient, "student");
    const hadInFlightMe =
      queryClient.isFetching({ queryKey: studentMeKey, exact: true }) > 0;
    const hadInFlightPublicSession =
      queryClient.isFetching({ queryKey: publicSessionKey, exact: true }) > 0;
    const id = ++generation.current;
    const controller = new AbortController();
    const ownsEntry = () =>
      generation.current === id && !controller.signal.aborted;
    const isCurrent = () =>
      ownsEntry() && !signal.aborted && identity.isCurrent();
    setResult({ token, attempt, status: "pending" });
    async function exchange() {
      if (!ownsEntry()) return;
      try {
        if (hadInFlightMe || hadInFlightPublicSession) {
          await Promise.all([
            ...(hadInFlightMe
              ? [queryClient.cancelQueries({ queryKey: studentMeKey, exact: true })]
              : []),
            ...(hadInFlightPublicSession
              ? [queryClient.cancelQueries({ queryKey: publicSessionKey, exact: true })]
              : []),
          ]);
          if (!ownsEntry()) return;
        }
        if (!isCurrent())
          throw signal.reason ?? new Error("账号状态已更新，请重试");
        const student = await loginStudentByLinkApi(token, controller.signal);
        if (!ownsEntry()) return;
        if (!isCurrent())
          throw signal.reason ?? new Error("账号状态已更新，请重试");
        const applied = await applyAuthed(student, isCurrent);
        // 身份已由本入口成功提交后，自己的Host换租约不应重新兑换；
        // 提交前外部换主体仍由捕获的旧signal阻止clear和写缓存。
        if (!ownsEntry()) return;
        applied.assertCurrent();
        setResult({ token, attempt, status: "success", operation: applied });
      } catch (error) {
        if (ownsEntry()) setResult({ token, attempt, status: "error", error });
      }
    }
    // 已cleanup的setup不获取网络资源；StrictMode的新setup照常兑换并接收完成。
    queueMicrotask(() => {
      void exchange();
    });
    return () => {
      generation.current++;
      controller.abort();
      identity.finish();
    };
  }, [token, attempt, queryClient]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const current = result.token === token && result.attempt === attempt;
  const stale = result.status === "success" && !result.operation.isCurrent();
  return {
    isPending: !current || result.status === "pending",
    isError: current && (result.status === "error" || stale),
    error:
      result.status === "error"
        ? result.error
        : stale
          ? new Error("账号状态已变化，请重试")
          : null,
    retry,
  };
}
