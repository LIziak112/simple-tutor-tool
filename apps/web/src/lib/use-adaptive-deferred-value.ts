import { useDeferredValue } from "react";

/**
 * React 19 自适应并发延迟钩子（遵循 Vercel React Best Practices `rerender-transitions`）：
 * - 始终顶层无条件调用 `useDeferredValue(value)` 满足 Hooks 不变量；
 * - 当列表规模达到阈值（默认 80 条）时启用并发低优先级过滤，消除大班/大题库打字掉帧；
 * - 小规模列表（< 80 条）直返最新值，保证零延迟即时响应与同步测试确定性。
 */
export function useAdaptiveDeferredValue<T>(
  value: T,
  itemCount: number,
  threshold = 80,
): T {
  const deferred = useDeferredValue(value);
  return itemCount >= threshold ? deferred : value;
}
