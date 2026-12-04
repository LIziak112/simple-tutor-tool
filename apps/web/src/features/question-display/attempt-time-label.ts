import type { AttemptTime, ResponseTime } from "@tutor/contract";

/** 秒 → 「X 分 Y 秒」/「Y 秒」/「X 分钟」（整分省秒；0 → 「0 秒」） */
export function formatActivitySec(sec: number): string {
  const whole = Math.max(0, Math.round(sec));
  if (whole < 60) return `${whole} 秒`;
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`;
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
