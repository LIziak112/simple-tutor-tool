import type { AttemptResultCounts, AttemptTime, ResponseTime } from "@tutor/contract";

function formatDurationSec(sec: number, exactMinuteUnit: "分" | "分钟"): string {
  const whole = Math.max(0, Math.round(sec));
  if (whole < 60) return `${whole} 秒`;
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return rest === 0 ? `${minutes} ${exactMinuteUnit}` : `${minutes} 分 ${rest} 秒`;
}

/** 秒 → 「X 分 Y 秒」/「Y 秒」/「X 分钟」（整分省秒；0 → 「0 秒」） */
export function formatActivitySec(sec: number): string {
  return formatDurationSec(sec, "分钟");
}

/** 有效用时（秒）→ 紧凑展示文本（"2 分 30 秒" / "2 分"；null → "—"） */
export function formatActiveSec(sec: number | null): string {
  return sec === null ? "—" : formatDurationSec(sec, "分");
}

/** 所有最终出口使用服务端封存值；历史和缺证必须可辨。 */
export function attemptTimeLabel(time: AttemptTime | undefined): string {
  if (!time) return "用时无可用记录";
  if (time.metric === "legacy_focus")
    return `历史焦点用时 ${time.activeSec === null ? "无可用记录" : formatActivitySec(time.activeSec)}`;
  return time.activeSec === null
    ? `活动用时未完整记录（${time.knownCount}/${time.memberCount} 题；已知 ${formatActivitySec(time.knownActiveSec)}）`
    : `活动用时 ${formatActivitySec(time.activeSec)}`;
}

export function responseTimeLabel(time: ResponseTime | undefined): string {
  if (!time) return "用时无可用记录";
  if (time.metric === "legacy_focus")
    return `历史焦点用时 ${time.activeSec === null ? "无可用记录" : formatActivitySec(time.activeSec)}`;
  return time.value.state === "unknown"
    ? "活动用时未记录"
    : `活动用时 ${formatActivitySec(time.value.activeSec)}`;
}

/** 缺少新计数的旧响应不从百分比分数猜测题数。 */
export function formatResultCounts(
  counts: AttemptResultCounts | null | undefined,
  includePending = true,
): string {
  if (!counts) return "—";
  const parts = [`做对 ${counts.correctCount} / ${counts.totalCount} 题`];
  if (includePending && counts.pendingCount > 0)
    parts.push(`待批 ${counts.pendingCount} 题`);
  if (includePending && counts.pendingSelfReviewCount > 0)
    parts.push(`待自评 ${counts.pendingSelfReviewCount} 题`);
  return parts.join(" · ");
}
