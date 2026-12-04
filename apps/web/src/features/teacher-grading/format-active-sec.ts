/** 有效用时（秒）→ 展示文本（"2 分 30 秒"；null → "—"） */
export function formatActiveSec(sec: number | null): string {
  if (sec === null) return "—";
  const minutes = Math.floor(sec / 60);
  const seconds = sec % 60;
  if (minutes === 0) return `${seconds} 秒`;
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
}
