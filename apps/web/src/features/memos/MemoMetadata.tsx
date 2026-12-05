import { useMutation, useQuery } from "@tanstack/react-query";
import type { Memo, MemoSourceTarget } from "@tutor/contract";
import { useContext, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useDevices } from "@/features/devices/device-queries";
import { LearningPrincipalContext } from "@/features/learning-context/learning-principal";
import {
  type PortalRoutes,
  usePortalClients,
  usePortalRuntime,
} from "@/features/runtime/portal-runtime";
import { formatRelativeTime } from "@/lib/time";
import { MEMO_DEVICE_LABEL } from "./memo-format";

export function memoAbsoluteTime(
  iso: string,
  locale = "zh-CN",
  timeZone = "UTC",
): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "时间不详";
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "longOffset",
    }).format(date);
  } catch {
    return memoAbsoluteTime(iso, "zh-CN", "UTC");
  }
}

function memoSourceLabel(memo: Memo): string | null {
  const c = memo.context?.content;
  if (c == null) return memo.anchor.kind === "none" ? null : memo.anchor.label;
  const parts = [
    c.titles.course,
    c.titles.unit,
    c.titles.lecture,
    memo.context?.session
      ? `第${memo.context.session.questionNo}题`
      : c.questionId,
  ];
  return parts.filter(Boolean).join(" › ") || null;
}

export function memoSourceHref(
  routes: PortalRoutes,
  target: MemoSourceTarget,
): string | null {
  switch (target.kind) {
    case "attempt":
      return routes.learning(
        `attempts/${encodeURIComponent(target.attemptId)}?q=${encodeURIComponent(target.questionId)}`,
      );
    case "lecture":
      return routes.learning(
        `lectures/${encodeURIComponent(target.lectureId)}${target.sectionId === null ? "" : `#${encodeURIComponent(target.sectionId)}`}`,
      );
    case "unit":
      return routes.learning(
        `courses/${encodeURIComponent(target.courseId)}/units/${encodeURIComponent(target.unitId)}`,
      );
    case "course":
      return routes.learning(`courses/${encodeURIComponent(target.courseId)}`);
    default:
      return null;
  }
}

export function MemoTime({ recordedAt }: { recordedAt: string }) {
  if (!Number.isFinite(new Date(recordedAt).getTime()))
    return <span>时间不详</span>;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return (
    <>
      <time dateTime={recordedAt} title={`本设备时间：${zone}`}>
        {memoAbsoluteTime(recordedAt, navigator.language, zone)}
      </time>
      <span>（{formatRelativeTime(recordedAt)}）</span>
    </>
  );
}
export function MemoDeviceName({ memo }: { memo: Memo }) {
  const account = useContext(LearningPrincipalContext);
  // 同一列表所有卡片共用一次本人设备查询，失败保留旧设备类型。
  const query = useDevices({ type: "student", id: account ?? "unknown" });
  const device = query.data?.devices.find((d) => d.deviceId === memo.deviceId);
  return (
    <span>
      ·{" "}
      {device?.displayName ??
        (memo.source === "agent"
          ? "MCP Agent"
          : MEMO_DEVICE_LABEL[memo.device])}
    </span>
  );
}
export function MemoSource({ memo }: { memo: Memo }) {
  const { routes, portal, clients } = usePortalRuntime();
  const navigate = useNavigate();
  const usesDedicatedAttemptSource = portal === "student" || portal === "personal";
  const source = useMutation({
    mutationFn: () => clients.memoSourceTargetApi(memo.id),
    onSuccess: (target) => {
      if (usesDedicatedAttemptSource && target.kind === "attempt") {
        void navigate(routes.learning(`memos/${encodeURIComponent(memo.id)}/source`));
      }
    },
  });
  const label = memoSourceLabel(memo);
  if (memo.sourceUnavailable) return <p className="text-xs">来源当前不可用</p>;
  if (label === null) return null;
  const href = source.data && !(usesDedicatedAttemptSource && source.data.kind === "attempt")
    ? memoSourceHref(routes, source.data)
    : null;
  return (
    <div className="text-xs break-words">
      {href ? (
        <Link to={href} className="text-primary underline">
          {label}
        </Link>
      ) : (
        <button
          type="button"
          className="min-h-11 text-primary underline"
          onClick={() => source.mutate()}
          disabled={source.isPending}
        >
          {label} ·{" "}
          {source.isPending
            ? "确认来源…"
            : source.isError
              ? "来源待联网确认"
              : source.data?.kind === "unavailable"
                ? "来源当前不可用"
                : "查看来源"}
        </button>
      )}
      {source.data?.kind === "attempt" && source.data.replaced && (
        <span>（已定位到最近一次作答）</span>
      )}
    </div>
  );
}
export function MemoSharing({ memo }: { memo: Memo }) {
  const { memoShareStateApi, revokeMemoShareApi, shareMemoApi } =
    usePortalClients();

  const account = useContext(LearningPrincipalContext);
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["student", "memo-share", account, memo.id],
    queryFn: () => memoShareStateApi(memo.id),
    enabled: open,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: async () => {
      if (query.data?.teacherId) return revokeMemoShareApi(memo.id);
      if (query.data?.availableTeacherId)
        return shareMemoApi(memo.id, query.data.availableTeacherId);
      throw new Error("当前没有可分享的归属教师");
    },
    onSuccess: () => query.refetch(),
  });
  return (
    <div className="text-xs">
      <button
        type="button"
        className="min-h-11 underline"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        分享设置
      </button>
      {open && (
        <div className="flex flex-col gap-2">
          <p>
            默认仅本人可见。分享后，你的归属教师可查看这一条的正文、媒体、标签和来源说明；可随时撤回。
          </p>
          {query.data && (
            <button
              type="button"
              className="min-h-11 w-fit rounded border px-3"
              disabled={mutation.isPending || !query.data.availableTeacherId}
              onClick={() => mutation.mutate()}
            >
              {query.data.teacherId ? "撤回分享" : "确认分享给我的教师"}
            </button>
          )}
          {(query.isError || mutation.isError) && (
            <p role="alert">分享设置失败，请重试</p>
          )}
        </div>
      )}
    </div>
  );
}
