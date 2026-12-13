import { z } from "zod";
import type { PortalRoutes } from "@/features/runtime/portal-runtime";
import { assignmentsReturnTarget } from "@/features/student/assignment-list-filters";
import {
  aiQueueReturnTarget,
  recordsReturnTarget,
} from "@/features/student/record-review-navigation";

const SIMPLE_SAFE_RETURN_QUERY_KEYS: ReadonlySet<string> = new Set([
  "aiTask",
  "aiQuestion",
  "aiCompose",
  "q",
  "question",
  "reviewScope",
  "reviewQuestion",
  "layout",
  "node",
  "nodeId",
  "tab",
  "unitId",
  "assignmentId",
  "attemptId",
]);

function hasControlChar(value: string): boolean {
  return Array.from(value).some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function getSafeBaseOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "https://student.invalid";
}

function parseSafeStudentLearningUrl(
  routes: PortalRoutes,
  source: string | null,
): URL | null {
  if (!source) return null;
  const learningPrefix = routes.learning("/");
  if (
    !source.startsWith(learningPrefix) ||
    source.startsWith("//") ||
    source.includes("\\") ||
    hasControlChar(source)
  ) {
    return null;
  }

  const rawPath = source.split(/[?#]/, 1)[0] ?? "";
  if (rawPath.includes("//") || /%2f|%5c/i.test(rawPath)) {
    return null;
  }

  try {
    const decodedPath = decodeURIComponent(rawPath);
    if (
      decodedPath.includes("//") ||
      decodedPath.includes("\\") ||
      hasControlChar(decodedPath) ||
      decodedPath.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      return null;
    }
  } catch {
    return null;
  }

  const baseOrigin = getSafeBaseOrigin();
  let url: URL;
  try {
    url = new URL(source, baseOrigin);
  } catch {
    return null;
  }

  if (
    url.origin !== baseOrigin ||
    url.pathname.includes("//") ||
    !url.pathname.startsWith(learningPrefix) ||
    routes
      .learningPattern("(?:settings|login|logout|register|setup)(?:\\/|$)", "i")
      .test(url.pathname)
  ) {
    return null;
  }
  return url;
}

function sanitizeLearningHash(rawHash: string): string {
  if (!rawHash || rawHash === "#") return "";
  if (rawHash.length > 256 || rawHash.includes("\\") || hasControlChar(rawHash)) {
    return "";
  }
  return rawHash;
}

/** 只返回本站支持助教与复盘的学生学习页面，过滤未知查询参数与外部地址，保留安全查询参数与锚点。 */
export function aiDisplayReturnTo(
  routes: PortalRoutes,
  source: string | null,
): string | null {
  const url = parseSafeStudentLearningUrl(routes, source);
  if (!url) return null;
  if (
    !routes
      .learningPattern(
        "(?:assignments\\/[^/]+|attempts\\/[^/]+|runs\\/[^/]+|lectures\\/[^/]+\\/lesson(?:\\/run)?|courses\\/[^/]+(?:\\/units\\/[^/]+(?:\\/run)?)?|wrong-practice(?:\\/[^/]+)?)$",
        "",
      )
      .test(url.pathname)
  ) {
    return null;
  }

  const allowed = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (SIMPLE_SAFE_RETURN_QUERY_KEYS.has(key)) {
      if (value && value.length <= 256 && !hasControlChar(value)) {
        allowed.set(key, value);
      }
      continue;
    }
    if (key === "courseId") {
      if (value && z.uuid().safeParse(value).success) {
        allowed.set("courseId", value);
      }
      continue;
    }
    if (key === "aiFrom") {
      const aiFrom = aiQueueReturnTarget(routes, value);
      if (aiFrom) allowed.set("aiFrom", aiFrom);
      continue;
    }
    if (key === "returnTo") {
      const listTarget =
        assignmentsReturnTarget(routes, value) ??
        recordsReturnTarget(routes, value);
      if (listTarget) allowed.set("returnTo", listTarget);
    }
  }

  const hash = sanitizeLearningHash(url.hash);
  return `${url.pathname}${allowed.size ? `?${allowed}` : ""}${hash}`;
}

/**
 * 严格校验学生端设置/AI 连接页 `?from=` 返回地址为同源安全学习路径：
 * - 拒绝任意多斜杠路径（`/s//...`、`//evil.com`）、外站协议、路径穿越（`..` / `\` / `%2f` / `%5c`）及指向设置/认证自身的循环跳转；
 * - 完整保留复盘筛选参数（`reviewScope`、`reviewQuestion`、`layout` 等）与题目定位 `#hash`。
 */
export function resolveSafeStudentReturnFrom(
  routes: PortalRoutes,
  source: string | null,
): string | null {
  const url = parseSafeStudentLearningUrl(routes, source);
  if (!url) return null;

  const strictKnown = aiDisplayReturnTo(routes, source);
  if (strictKnown !== null) {
    return strictKnown;
  }

  const hash = sanitizeLearningHash(url.hash);
  return `${url.pathname}${url.search}${hash}`;
}
