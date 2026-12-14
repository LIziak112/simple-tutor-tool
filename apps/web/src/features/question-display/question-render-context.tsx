import { createContext, useContext } from "react";

export type QuestionDslVersion = 2 | 3 | 4 | null;

/** 仅题面与已结算复盘面内固定公开指令的几何，题外讲义与作答中渐进提示保留原交互。 */
export const QuestionDslContext = createContext<QuestionDslVersion>(null);

export function useQuestionDslContext(): QuestionDslVersion {
  return useContext(QuestionDslContext);
}

function extractExplicitDslVersion(payload: unknown): 2 | 3 | 4 | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  const raw = rec["renderVersion"] ?? rec["dslVersion"];
  return raw === 2 || raw === 3 || raw === 4 ? raw : null;
}

export interface ResolveQuestionDslVersionOptions {
  readonly surface?: "question" | "material" | "feedback" | "lecture" | undefined;
  readonly settled?: boolean | undefined;
  readonly answersReleased?: boolean | undefined;
}

/**
 * 解析各 Markdown 渲染面的 QuestionDslContext 版本：
 * - `lecture`：保持 `null`，讲义内的 `::::steps` 与 `:::fold` 维持学生可交互状态；
 * - `question` / `material`：默认 `4`（或载荷显式声明的 `2 | 3 | 4`），锁定题面公开折叠与步骤几何并确保 `:::answer` / `:::solution` 恒闭合；
 * - `feedback`：未结算作答期（渐进提示）返回 `null` 保留分步交互；已交卷未公布期（`after_due`）返回 `2` 禁用步骤按钮且绝不展开折叠内容；已公布结算期返回 `4`（或显式版本）。
 */
export function resolveQuestionDslVersion(
  payload?: unknown,
  options?: ResolveQuestionDslVersionOptions,
): QuestionDslVersion {
  const surface = options?.surface ?? "question";
  if (surface === "lecture") {
    return null;
  }
  const explicit = extractExplicitDslVersion(payload);
  if (surface === "feedback") {
    if (options?.settled === false) {
      return null;
    }
    if (options?.answersReleased === false) {
      return 2;
    }
    return explicit ?? 4;
  }
  return explicit ?? 4;
}
