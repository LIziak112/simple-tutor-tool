/**
 * 零 Zod 轻量契约入口（`@tutor/contract/lite`）：
 * 作为前端首屏（登录页、设备请求头注入、本机学习偏好存储、XHR 同步上传、PWA 配置探测）与完整 Zod 契约
 * 共享的单一真相源，消除前端手抄副本漂移，同时确保冷启动首包不拉入整套 `zod` 与业务 schema。
 */

/** 本机随机 UUID 设备请求头（不采集硬件标识或浏览器指纹） */
export const DEVICE_ID_HEADER = "x-tutor-device-id";
export const DEVICE_INFO_HEADER = "x-tutor-device-info";

/** 浏览器随笔离线补传声明的队列归属头，必须与请求实际会话匹配 */
export const MEMO_OUTBOX_ACCOUNT_HEADER = "x-tutor-memo-account";

/** 教师登录名长度（D2：2–32 个字符）与字符集 */
export const TEACHER_LOGIN_NAME_MIN = 2;
export const TEACHER_LOGIN_NAME_MAX = 32;
export const TEACHER_LOGIN_NAME_RE = /^[\p{Script=Han}A-Za-z0-9_-]+$/u;
export const TEACHER_LOGIN_NAME_MIN_MSG = `登录名至少需要 ${TEACHER_LOGIN_NAME_MIN} 个字符`;
export const TEACHER_LOGIN_NAME_MAX_MSG = `登录名最多 ${TEACHER_LOGIN_NAME_MAX} 个字符`;
export const TEACHER_LOGIN_NAME_RE_MSG =
  "登录名只能包含中文、字母、数字、下划线或连字符";

/**
 * 与 `teacherLoginNameSchema` 严格等价的零 Zod 登录名校验：
 * 按 Unicode 码点计数（对齐 Zod v4 `.min()`/`.max()` 在非 BMP 汉字上的长度语义），
 * 合法返回 `null`，非法返回首条中文错误提示。
 */
export function validateTeacherLoginName(loginName: string): string | null {
  let codePointCount = 0;
  for (const _ch of loginName) {
    codePointCount += 1;
    if (codePointCount > TEACHER_LOGIN_NAME_MAX) {
      return TEACHER_LOGIN_NAME_MAX_MSG;
    }
  }
  if (codePointCount < TEACHER_LOGIN_NAME_MIN) {
    return TEACHER_LOGIN_NAME_MIN_MSG;
  }
  if (!TEACHER_LOGIN_NAME_RE.test(loginName)) {
    return TEACHER_LOGIN_NAME_RE_MSG;
  }
  return null;
}

export interface LitePublicConfigData {
  pwaEnabled: boolean;
  publicUrl: string;
}

/**
 * 与 `publicConfigDataSchema` 严格等价的零 Zod 公开配置校验（`publicUrl` 必须非空字符串）。
 */
export function parsePublicConfigData(
  input: unknown,
): LitePublicConfigData | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const pwaEnabled: unknown = Reflect.get(input, "pwaEnabled");
  const publicUrl: unknown = Reflect.get(input, "publicUrl");
  if (
    typeof pwaEnabled !== "boolean" ||
    typeof publicUrl !== "string" ||
    publicUrl.length === 0
  ) {
    return null;
  }
  return { pwaEnabled, publicUrl };
}

export type LitePracticeLayout = "list" | "single";
export type LitePracticeFeedbackMode = "per_question" | "after_attempt";

export interface StrictPracticePreferenceV1 {
  version: 1;
  layout?: LitePracticeLayout;
  feedback?: LitePracticeFeedbackMode;
  keyboardShortcuts: boolean;
}

const ALLOWED_PRACTICE_PREF_KEYS = new Set([
  "version",
  "layout",
  "feedback",
  "keyboardShortcuts",
]);

/**
 * 与 `studentPracticePreferenceSchema`（strict v1）严格等价的零 Zod 校验解析器：
 * 拒绝任何未知键（含原型链可枚举键，对齐 Zod v4 `.strict()`）、非布尔 `keyboardShortcuts`、
 * 非 `1` 版本号或非法枚举值。
 */
export function parseStrictPracticePreferenceV1(
  input: unknown,
): StrictPracticePreferenceV1 {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Invalid practice preference payload");
  }
  const rec = input as Record<string, unknown>;
  for (const key in rec) {
    if (!ALLOWED_PRACTICE_PREF_KEYS.has(key)) {
      throw new Error(`Unknown preference key: ${key}`);
    }
  }
  if (rec.version !== 1 || typeof rec.keyboardShortcuts !== "boolean") {
    throw new Error("Invalid practice preference version or keyboardShortcuts");
  }
  const layout = rec.layout;
  if (layout !== undefined && layout !== "list" && layout !== "single") {
    throw new Error("Invalid practice layout");
  }
  const feedback = rec.feedback;
  if (
    feedback !== undefined &&
    feedback !== "per_question" &&
    feedback !== "after_attempt"
  ) {
    throw new Error("Invalid practice feedback mode");
  }
  return {
    version: 1,
    ...(layout !== undefined ? { layout } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
    keyboardShortcuts: rec.keyboardShortcuts,
  };
}

/**
 * 服务端与前端共享的零 Zod CSV 单元格转义单一真源：
 * - 对以 `\t` / `\r` / `\n` 或含前置空白的 `=` / `+` / `-` / `@` 开头的值前置单引号 `'` 防表格公式注入；
 * - 含逗号、双引号或换行时按 RFC 4180 双引号包裹并将内部 `"` 翻倍为 `""`。
 */
export function escapeCsvCell(raw: string | number): string {
  const s = String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (
    safe.includes(",") ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r")
  ) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
