import { useEffect, useState } from "react";
import {
  createV22ScopedInkPreferences,
  exportLocalOnlyRescuedItem,
  probeLegacyOfflineInkStoresReadOnly,
} from "@/kernel/v22-offline-rescue-probe";
import { isV22Runtime } from "@/portals/runtime-mode";

type RescueReport = Awaited<
  ReturnType<typeof probeLegacyOfflineInkStoresReadOnly>
>;

interface V22CurrentSessionActor {
  readonly id?: string;
  readonly space?: string;
}

async function fetchAuthoritativeV22Actor(
  signal: AbortSignal,
): Promise<V22CurrentSessionActor | null> {
  try {
    const res = await globalThis.fetch("/session/current", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      actor?: V22CurrentSessionActor | null;
      data?: { actor?: V22CurrentSessionActor | null };
    };
    return json.actor ?? json.data?.actor ?? null;
  } catch {
    return null;
  }
}

export function V22OfflineRescueBanner({
  principalId,
  spaceId,
}: {
  readonly principalId: string;
  readonly spaceId: string;
}) {
  const [report, setReport] = useState<RescueReport | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);

  useEffect(() => {
    if (!isV22Runtime() || !principalId || !spaceId) {
      setReport(null);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();

    void (async () => {
      const actor = await fetchAuthoritativeV22Actor(controller.signal);
      if (cancelled) return;
      const effectivePrincipalId =
        typeof actor?.id === "string" && actor.id.length > 0
          ? actor.id
          : principalId;
      const effectiveSpaceId =
        typeof actor?.space === "string" && actor.space.length > 0
          ? actor.space
          : spaceId;
      const candidateIds = [
        ...new Set([effectivePrincipalId, principalId].filter(Boolean)),
      ];
      const allowedNamespaces = [
        ...new Set(
          [
            effectiveSpaceId,
            effectiveSpaceId.replace(/^personal_/, ""),
            spaceId,
          ].filter(Boolean),
        ),
      ];
      try {
        createV22ScopedInkPreferences({
          principalId: effectivePrincipalId,
          legacyAccountIds: candidateIds,
          legacyNamespaceIds: allowedNamespaces,
        });
      } catch {
        // 忽略旧偏好读取失败，不阻塞学习界面
      }
      try {
        const res = await probeLegacyOfflineInkStoresReadOnly({
          activePrincipal: {
            principalId: effectivePrincipalId,
            spaceId: effectiveSpaceId,
            legacyAccountIds: candidateIds,
            legacyOpaqueIds: candidateIds,
            allowedNamespaceIds: allowedNamespaces,
          },
        });
        if (!cancelled) setReport(res);
      } catch {
        if (!cancelled) setReport(null);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [principalId, spaceId]);

  if (!isV22Runtime() || dismissed || !report || !report.legacyDbFound) {
    return null;
  }
  const syncCount = report.syncableItems.length;
  const localOnlyCount = report.localOnlyItems.length;
  if (syncCount === 0 && localOnlyCount === 0) {
    return null;
  }

  const handleExport = async () => {
    const first = report.localOnlyItems[0];
    if (!first) return;
    try {
      const blob = await exportLocalOnlyRescuedItem({
        report,
        itemId: first.itemId,
        confirmedByPrincipalId: report.principalId,
        userConfirmedExport: true,
        format: "json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `rescued-red-pen-${first.itemId}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setExportNote("已导出本机红笔订正记录");
    } catch {
      setExportNote("导出失败，请稍后重试");
    }
  };

  return (
    <div
      role="status"
      data-slot="v22-offline-rescue-banner"
      data-testid="v22-offline-rescue-banner"
      className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 md:mx-7"
    >
      <span>
        检测到本机存有旧版离线手写草稿 {syncCount} 项、本机红笔订正{" "}
        {localOnlyCount} 项（已删除历史项已自动过滤跳过）
        {exportNote ? ` · ${exportNote}` : ""}
      </span>
      <span className="flex items-center gap-2">
        {localOnlyCount > 0 ? (
          <button
            type="button"
            onClick={() => void handleExport()}
            className="rounded-md border border-amber-600/40 bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            导出本机红笔订正记录
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          稍后再看
        </button>
      </span>
    </div>
  );
}
