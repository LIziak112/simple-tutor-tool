import {
  notifyManager,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import type { AttemptSummary } from "@tutor/contract";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { readLocalAttemptAttachments } from "./attempt-local-attachments";
import {
  assertDraftEpoch,
  draftSnapshotConflict,
  hasLocalMaterialWork,
} from "./attempt-local-session";
import {
  readLocalAttemptSessions,
  saveLocalAttemptSession,
} from "./attempt-session-catalog";
import {
  draftStore,
  getDraftSessionEpoch,
  subscribeDraftPersistence,
} from "./draft-store";

/** 下载只读原仓，不清除、不重排笔迹、不把原稿挂到新版题。 */
export async function localAttemptArchive(
  attemptId: string,
  epoch: number,
): Promise<Blob> {
  assertDraftEpoch(epoch);
  const manifest = (await readLocalAttemptSessions())[attemptId];
  assertDraftEpoch(epoch);
  if (!manifest)
    throw new Error("当前账号无法读取这份本机原稿，请重新打开练习");
  const draft = await draftStore.loadDraft(attemptId, { strictRead: true });
  const attachments = await readLocalAttemptAttachments(attemptId);
  assertDraftEpoch(epoch);
  const annotations = [];
  for (const [questionId, record] of attachments.annotations) {
    const bytes = record.localBase
      ? new Uint8Array(await record.localBase.png.arrayBuffer())
      : null;
    assertDraftEpoch(epoch);
    let binary = "";
    if (bytes)
      for (let offset = 0; offset < bytes.length; offset += 8192)
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    annotations.push({
      questionId,
      doc: record.doc,
      pending: record.pending,
      layout: record.localBase?.layout,
      png: bytes ? `data:image/png;base64,${btoa(binary)}` : null,
    });
  }
  return new Blob(
    [
      JSON.stringify({
        format: "ownclass-local-attempt-v1",
        exportedAt: new Date().toISOString(),
        manifest,
        draft,
        notes: [...attachments.notes].map(([questionId, record]) => ({
          questionId,
          doc: record.doc,
          pending: record.pending,
        })),
        annotations,
      }),
    ],
    { type: "application/json" },
  );
}

export function DownloadLocalAttempt({ attemptId }: { attemptId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [epoch] = useState(getDraftSessionEpoch);
  const currentEpoch = getDraftSessionEpoch();
  const urls = useRef(new Set<string>());
  useEffect(() => {
    const ownedUrls = urls.current;
    const revoke = () => {
      for (const url of ownedUrls) URL.revokeObjectURL(url);
      ownedUrls.clear();
    };
    if (currentEpoch !== epoch) revoke();
    return revoke;
  }, [currentEpoch, epoch]);
  const download = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const blob = await localAttemptArchive(attemptId, epoch);
      assertDraftEpoch(epoch);
      const url = URL.createObjectURL(blob);
      urls.current.add(url);
      const link = document.createElement("a");
      link.href = url;
      link.download = `练习本机原稿-${attemptId}.json`;
      link.click();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        urls.current.delete(url);
      }, 60_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "原稿下载失败，请重试");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="outline"
        className="min-h-11"
        disabled={busy || epoch !== currentEpoch}
        onClick={() => void download()}
      >
        {busy ? "正在准备原稿…" : "下载本机原稿"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** 本机内容就是持久待激活凭据，重载及重连都会重试；绝不由浏览事件激活。 */
export function useLocalAttemptActivation(
  attempt: AttemptSummary | undefined,
): void {
  const { activateAttemptApi } = usePortalClients();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (attempt?.phase !== "opened") return;
    const epoch = getDraftSessionEpoch();
    let stopped = false;
    let busy = false;
    let complete = false;
    const current = () => !stopped && epoch === getDraftSessionEpoch();
    const retry = async () => {
      if (!current() || busy || complete || !navigator.onLine) return;
      busy = true;
      try {
        const record = await draftStore.loadDraft(attempt.id, {
          strictRead: true,
        });
        if (
          !current() ||
          !hasLocalMaterialWork(record) ||
          draftSnapshotConflict(record, attempt)
        )
          return;
        await draftStore.flush(attempt.id);
        if (!current()) return;
        const activated = await activateAttemptApi(attempt.id, {
          expectedFrozenAt: attempt.frozenAt ?? null,
        });
        if (!current()) return;
        complete = true;
        const local = (await readLocalAttemptSessions())[attempt.id];
        if (current() && local)
          await saveLocalAttemptSession({
            ...local,
            attempt: {
              ...local.attempt,
              activatedAt: activated.activatedAt,
              phase: activated.phase,
            },
          });
        if (current())
          void queryClient.invalidateQueries({ queryKey: ["student"] });
      } catch {
        /* 本机正文保留，联网、聚焦和定时继续重试。 */
      } finally {
        busy = false;
      }
    };
    const refresh = () => {
      void retry();
    };
    refresh();
    const unsubscribe = subscribeDraftPersistence(refresh);
    const timer = setInterval(refresh, 10_000);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      stopped = true;
      unsubscribe();
      clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [attempt, activateAttemptApi, queryClient]);
}

export function useOpenedAttemptListRefresh(
  attempt: AttemptSummary | undefined,
): void {
  const queryClient = useQueryClient();
  const attemptId = attempt?.id;
  const opened = attempt?.phase === "opened";
  useEffect(() => {
    if (attemptId === undefined || !opened) return;
    return () => {
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === "student" &&
          queryKey[1] !== "attempt" &&
          queryKey[1] !== "lesson",
      });
    };
  }, [attemptId, opened, queryClient]);
}

export function useCachedAttempt(
  queryKey: QueryKey,
): AttemptSummary | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (notify: () => void) =>
      queryClient.getQueryCache().subscribe(notifyManager.batchCalls(notify)),
    [queryClient],
  );
  const read = () =>
    queryClient.getQueryData<{ attempt?: AttemptSummary }>(queryKey)?.attempt;
  return useSyncExternalStore(subscribe, read, read);
}

/** 伴随作答详情 / 讲练开卷跑的两件事：本机材料笔迹补激活、动笔后让列表缓存过期。 */
export function useAttemptSessionEffects(queryKey: QueryKey): void {
  const attempt = useCachedAttempt(queryKey);
  useLocalAttemptActivation(attempt);
  useOpenedAttemptListRefresh(attempt);
}
