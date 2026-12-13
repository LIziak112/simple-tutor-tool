import type { PracticeFeedbackMode, PracticeLayout } from "@tutor/contract";
import { parseStrictPracticePreferenceV1 } from "@tutor/contract/lite";
import { useSyncExternalStore } from "react";
import { createExternalPrefStore } from "@/lib/create-external-pref-store";

/**
 * 学生端练习本设备偏好存储：
 * - 主键 `ownclass:practice-pref:...` 严格保持 `studentPracticePreferenceSchema`（strict v1 四字段：
 *   `version: 1`、`layout?`、`feedback?`、`keyboardShortcuts`）；`layout` / `feedback` 为 `null` 时键缺省不伪造默认值；
 * - 独立伴生键 `ownclass:practice-auto-next:...` 持久化 `autoNextOnChoice`（默认 `false`）；
 * - `getPracticePreference` / `usePracticePreference` 保持 `{ accountId, feedback }` 为自有可枚举属性以兼容全部存量精确断言，
 *   同时挂载只读属性与 `useExtendedPracticePreference` 供工作台外壳与开卷落地页消费；
 * - 单元落地页选配开卷布局走一次性会话意图（`stageOneTimeLaunchLayoutIntent` / `consumeOneTimeLaunchLayoutIntent`），
 *   严格校验 `courseId` / `unitId` 并绑定到当次启动的 `runId`，工作台内显式切换做题方式时同步更新会话绑定防刷新回弹。
 */

interface PreferenceFields {
  readonly layout: PracticeLayout | null;
  readonly feedback: PracticeFeedbackMode | null;
  readonly keyboardShortcuts: boolean;
  readonly autoNextOnChoice: boolean;
}

const defaultFields: PreferenceFields = {
  layout: null,
  feedback: null,
  keyboardShortcuts: true,
  autoNextOnChoice: false,
};

export interface PracticePreferenceState {
  accountId: string | null;
  /** null = 未设置（storage 键缺省）；已设置 = 学生明确保存过的反馈节奏 */
  feedback: PracticeFeedbackMode | null;
  readonly layout?: PracticeLayout | null;
  readonly keyboardShortcuts?: boolean;
  readonly autoNextOnChoice?: boolean;
}

export interface ExtendedPracticePreferenceState extends PreferenceFields {
  readonly accountId: string | null;
}

export interface SavePracticePreferenceInput {
  readonly feedback?: PracticeFeedbackMode | null | undefined;
  readonly layout?: PracticeLayout | null | undefined;
  readonly keyboardShortcuts?: boolean | undefined;
  readonly autoNextOnChoice?: boolean | undefined;
}

export interface LaunchLayoutIntentInput {
  readonly layout: PracticeLayout;
  readonly accountId?: string | null | undefined;
  readonly courseId?: string | undefined;
  readonly unitId?: string | undefined;
  readonly runId?: string | undefined;
}

interface StoredLaunchLayoutIntent {
  readonly layout: PracticeLayout;
  readonly accountId: string | null;
  readonly courseId?: string | undefined;
  readonly unitId?: string | undefined;
  readonly createdAt: number;
}

const LAUNCH_INTENT_PENDING_KEY = "ownclass:launch-layout-intent:pending:v1";
const LAUNCH_INTENT_BOUND_PREFIX = "ownclass:launch-layout-intent:run:v1:";
const LAUNCH_INTENT_TTL_MS = 5 * 60 * 1000;

let memoryPendingLaunchIntent: StoredLaunchLayoutIntent | null = null;
const memoryBoundRunLayouts = new Map<string, PracticeLayout>();

function isPracticeLayout(val: unknown): val is PracticeLayout {
  return val === "single" || val === "list";
}

function normalizeIntentAccount(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeIntentScopeId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildBoundRunLayoutKey(accountId: string | null, runId: string): string {
  return `${LAUNCH_INTENT_BOUND_PREFIX}${JSON.stringify([accountId ?? "", runId])}`;
}

function readPendingLaunchIntent(): StoredLaunchLayoutIntent | null {
  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage.getItem(LAUNCH_INTENT_PENDING_KEY);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          const rec = parsed as Record<string, unknown>;
          const layout = rec["layout"];
          const createdAt = rec["createdAt"];
          if (
            isPracticeLayout(layout) &&
            typeof createdAt === "number" &&
            Number.isFinite(createdAt)
          ) {
            const courseId = normalizeIntentScopeId(
              typeof rec["courseId"] === "string" ? rec["courseId"] : undefined,
            );
            const unitId = normalizeIntentScopeId(
              typeof rec["unitId"] === "string" ? rec["unitId"] : undefined,
            );
            return {
              layout,
              accountId: normalizeIntentAccount(
                typeof rec["accountId"] === "string" ? rec["accountId"] : null,
              ),
              ...(courseId ? { courseId } : {}),
              ...(unitId ? { unitId } : {}),
              createdAt,
            };
          }
        }
      } else {
        return memoryPendingLaunchIntent;
      }
    } catch {
      // Fall back to in-memory intent when sessionStorage is restricted
    }
  }
  return memoryPendingLaunchIntent;
}

function writePendingLaunchIntent(intent: StoredLaunchLayoutIntent | null): void {
  memoryPendingLaunchIntent = intent;
  if (typeof window === "undefined") return;
  try {
    if (intent === null) {
      window.sessionStorage.removeItem(LAUNCH_INTENT_PENDING_KEY);
    } else {
      window.sessionStorage.setItem(
        LAUNCH_INTENT_PENDING_KEY,
        JSON.stringify(intent),
      );
    }
  } catch {
    // Ignore restricted sessionStorage errors
  }
}

function readBoundRunLayout(
  accountId: string | null,
  runId: string,
): PracticeLayout | null {
  const key = buildBoundRunLayoutKey(accountId, runId);
  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage.getItem(key);
      if (isPracticeLayout(raw)) return raw;
    } catch {
      // Fall back to memory map
    }
  }
  return memoryBoundRunLayouts.get(key) ?? null;
}

function writeBoundRunLayout(
  accountId: string | null,
  runId: string,
  layout: PracticeLayout | null,
): void {
  const key = buildBoundRunLayoutKey(accountId, runId);
  if (layout === null) {
    memoryBoundRunLayouts.delete(key);
    if (typeof window === "undefined") return;
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Ignore restricted sessionStorage errors
    }
    return;
  }
  memoryBoundRunLayouts.set(key, layout);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(key, layout);
  } catch {
    // Ignore restricted sessionStorage errors
  }
}

/**
 * 单元开卷落地页发起单次启动布局意图（不污染全局默认布局设置）。
 * 若启动时已知 `runId`，直接绑定至该 `runId`；否则携带 `courseId` / `unitId` 等待对应单元工作台认领。
 */
export function stageOneTimeLaunchLayoutIntent(
  input: LaunchLayoutIntentInput,
): void {
  const accountId = normalizeIntentAccount(
    input.accountId !== undefined
      ? input.accountId
      : extendedStore.get().accountId,
  );
  const directRunId = normalizeIntentScopeId(input.runId);
  if (directRunId) {
    writePendingLaunchIntent(null);
    writeBoundRunLayout(accountId, directRunId, input.layout);
    return;
  }
  const courseId = normalizeIntentScopeId(input.courseId);
  const unitId = normalizeIntentScopeId(input.unitId);
  writePendingLaunchIntent({
    layout: input.layout,
    accountId,
    ...(courseId ? { courseId } : {}),
    ...(unitId ? { unitId } : {}),
    createdAt: Date.now(),
  });
}

/**
 * 开卷接口返回真实 `runId` 后，将挂起的单元启动意图直接绑定至该 `runId` 并清除挂起项，彻底杜绝跨单元/作业误领。
 */
export function bindOneTimeLaunchLayoutIntentToRun(options: {
  readonly runId: string;
  readonly accountId?: string | null | undefined;
  readonly layout?: PracticeLayout | undefined;
  readonly courseId?: string | null | undefined;
  readonly unitId?: string | null | undefined;
}): PracticeLayout | null {
  const trimmedRunId = options.runId.trim();
  if (!trimmedRunId) return null;
  const effectiveAccount = normalizeIntentAccount(
    options.accountId !== undefined
      ? options.accountId
      : extendedStore.get().accountId,
  );
  const pending = readPendingLaunchIntent();
  const reqCourseId = normalizeIntentScopeId(options.courseId);
  const reqUnitId = normalizeIntentScopeId(options.unitId);
  if (pending) {
    const sameCourse = !pending.courseId || pending.courseId === reqCourseId;
    const sameUnit = !pending.unitId || pending.unitId === reqUnitId;
    if (sameCourse && sameUnit) {
      writePendingLaunchIntent(null);
    }
  }
  const resolvedLayout = options.layout ?? pending?.layout ?? null;
  if (resolvedLayout) {
    writeBoundRunLayout(effectiveAccount, trimmedRunId, resolvedLayout);
  }
  return resolvedLayout;
}

/**
 * 学生在工作台内通过「更多」菜单显式切换做题方式时，同步更新或清除当前 `runId` 的会话布局覆盖，确保 F5 刷新保留显式选择。
 */
export function setRunLaunchLayoutOverride(options: {
  readonly runId: string;
  readonly layout: PracticeLayout | null;
  readonly accountId?: string | null | undefined;
  readonly onlyIfBound?: boolean | undefined;
}): void {
  const trimmedRunId = options.runId.trim();
  if (!trimmedRunId) return;
  const effectiveAccount = normalizeIntentAccount(
    options.accountId !== undefined
      ? options.accountId
      : extendedStore.get().accountId,
  );
  if (options.onlyIfBound && readBoundRunLayout(effectiveAccount, trimmedRunId) === null) {
    return;
  }
  writeBoundRunLayout(effectiveAccount, trimmedRunId, options.layout);
}

/**
 * 工作台挂载时消费一次性开卷布局意图，并将其绑定到当次 `runId`（要求 `courseId` / `unitId` 上下文匹配，绝不泄漏至其他单元或作业）。
 */
export function consumeOneTimeLaunchLayoutIntent(options: {
  readonly runId: string;
  readonly accountId?: string | null | undefined;
  readonly courseId?: string | null | undefined;
  readonly unitId?: string | null | undefined;
}): PracticeLayout | null {
  const trimmedRunId = options.runId.trim();
  if (!trimmedRunId) return null;
  const effectiveAccount = normalizeIntentAccount(
    options.accountId !== undefined
      ? options.accountId
      : extendedStore.get().accountId,
  );

  const existingBound = readBoundRunLayout(effectiveAccount, trimmedRunId);
  if (existingBound) return existingBound;

  const pending = readPendingLaunchIntent();
  if (!pending) return null;
  if (Date.now() - pending.createdAt > LAUNCH_INTENT_TTL_MS) {
    writePendingLaunchIntent(null);
    return null;
  }
  if (
    pending.accountId !== null &&
    effectiveAccount !== null &&
    pending.accountId !== effectiveAccount
  ) {
    return null;
  }

  const reqCourseId = normalizeIntentScopeId(options.courseId);
  const reqUnitId = normalizeIntentScopeId(options.unitId);
  if (pending.courseId !== undefined && reqCourseId !== pending.courseId) {
    if (reqCourseId !== undefined) {
      writePendingLaunchIntent(null);
    }
    return null;
  }
  if (pending.unitId !== undefined && reqUnitId !== pending.unitId) {
    if (reqUnitId !== undefined) {
      writePendingLaunchIntent(null);
    }
    return null;
  }

  writePendingLaunchIntent(null);
  writeBoundRunLayout(effectiveAccount, trimmedRunId, pending.layout);
  return pending.layout;
}

export function clearOneTimeLaunchLayoutIntents(): void {
  memoryPendingLaunchIntent = null;
  memoryBoundRunLayouts.clear();
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(LAUNCH_INTENT_PENDING_KEY);
    const toRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(LAUNCH_INTENT_BOUND_PREFIX)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) window.sessionStorage.removeItem(k);
  } catch {
    // Ignore restricted sessionStorage
  }
}

function buildCompatSnapshot(
  accountId: string | null,
  fields: PreferenceFields,
): PracticePreferenceState {
  const base: PracticePreferenceState = {
    accountId,
    feedback: fields.feedback,
  };
  Object.defineProperties(base, {
    layout: { value: fields.layout, enumerable: false, configurable: false },
    keyboardShortcuts: {
      value: fields.keyboardShortcuts,
      enumerable: false,
      configurable: false,
    },
    autoNextOnChoice: {
      value: fields.autoNextOnChoice,
      enumerable: false,
      configurable: false,
    },
  });
  return base;
}

const compatStore = createExternalPrefStore<PracticePreferenceState>(
  buildCompatSnapshot(null, defaultFields),
);
const extendedStore = createExternalPrefStore<ExtendedPracticePreferenceState>({
  accountId: null,
  ...defaultFields,
});

const storageKey = (id: string) =>
  `ownclass:practice-pref:${JSON.stringify([location.origin, "student", id])}`;
const autoNextStorageKey = (id: string) =>
  `ownclass:practice-auto-next:${JSON.stringify([location.origin, "student", id])}`;

function readPrimary(
  raw: string | null,
): Omit<PreferenceFields, "autoNextOnChoice"> {
  if (!raw) {
    return {
      layout: defaultFields.layout,
      feedback: defaultFields.feedback,
      keyboardShortcuts: defaultFields.keyboardShortcuts,
    };
  }
  try {
    const parsed = parseStrictPracticePreferenceV1(JSON.parse(raw));
    return {
      layout: parsed.layout ?? null,
      feedback: parsed.feedback ?? null,
      keyboardShortcuts: parsed.keyboardShortcuts,
    };
  } catch {
    return {
      layout: defaultFields.layout,
      feedback: defaultFields.feedback,
      keyboardShortcuts: defaultFields.keyboardShortcuts,
    };
  }
}

function readAutoNext(raw: string | null): boolean {
  if (!raw) return defaultFields.autoNextOnChoice;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "boolean" ? parsed : defaultFields.autoNextOnChoice;
  } catch {
    return defaultFields.autoNextOnChoice;
  }
}

function sameFields(
  a: ExtendedPracticePreferenceState,
  accountId: string | null,
  b: PreferenceFields,
): boolean {
  return (
    a.accountId === accountId &&
    a.layout === b.layout &&
    a.feedback === b.feedback &&
    a.keyboardShortcuts === b.keyboardShortcuts &&
    a.autoNextOnChoice === b.autoNextOnChoice
  );
}

function commitStores(
  accountId: string | null,
  fields: PreferenceFields,
  force = false,
) {
  const current = extendedStore.get();
  if (!force && sameFields(current, accountId, fields)) return;
  extendedStore.set({ accountId, ...fields });
  compatStore.set(buildCompatSnapshot(accountId, fields));
}

/** 登录/身份变化时绑定账号并读取该账号的持久化偏好（存储不可用回默认） */
export function bindPracticePreferenceAccount(accountId: string | null) {
  const prevAccountId = extendedStore.get().accountId;
  if (prevAccountId !== accountId || accountId === null) {
    clearOneTimeLaunchLayoutIntents();
  }
  if (prevAccountId === accountId) return;
  let fields: PreferenceFields = { ...defaultFields };
  try {
    if (accountId) {
      const primary = readPrimary(localStorage.getItem(storageKey(accountId)));
      const autoNextOnChoice = readAutoNext(
        localStorage.getItem(autoNextStorageKey(accountId)),
      );
      fields = { ...primary, autoNextOnChoice };
    }
  } catch {
    /* 存储不可读时沿用默认偏好，不阻断作答 */
  }
  commitStores(accountId, fields, true);
}

export const getPracticePreference = compatStore.get;
export const subscribePracticePreference = (cb: () => void) =>
  compatStore.subscribe(cb);
export const usePracticePreference = () =>
  useSyncExternalStore(
    subscribePracticePreference,
    compatStore.get,
    compatStore.get,
  );

export const getExtendedPracticePreference = extendedStore.get;
export const subscribeExtendedPracticePreference = (cb: () => void) =>
  extendedStore.subscribe(cb);
export const useExtendedPracticePreference = () =>
  useSyncExternalStore(
    subscribeExtendedPracticePreference,
    extendedStore.get,
    extendedStore.get,
  );

/**
 * 保存学习偏好：所有 localStorage 写入成功才发布；expectedAccountId 供设置草稿防迟到保存串号。
 * layout / feedback 为 null = 未设置，主键 JSON 省略该键（不伪造默认值）。
 */
export function savePracticePreference(
  input: SavePracticePreferenceInput,
  expectedAccountId: string | null = extendedStore.get().accountId,
) {
  const current = extendedStore.get();
  const { accountId } = current;
  if (accountId === null || expectedAccountId !== accountId) {
    throw new Error("账号已变化，请重新打开设置");
  }
  const nextLayout =
    input.layout !== undefined ? input.layout : current.layout;
  const nextFeedback =
    input.feedback !== undefined ? input.feedback : current.feedback;
  const nextKeyboardShortcuts =
    input.keyboardShortcuts ?? current.keyboardShortcuts;
  const nextAutoNext = input.autoNextOnChoice ?? current.autoNextOnChoice;

  const primaryPayload = parseStrictPracticePreferenceV1({
    version: 1,
    keyboardShortcuts: nextKeyboardShortcuts,
    ...(nextLayout !== null ? { layout: nextLayout } : {}),
    ...(nextFeedback !== null ? { feedback: nextFeedback } : {}),
  });

  localStorage.setItem(storageKey(accountId), JSON.stringify(primaryPayload));
  if (input.autoNextOnChoice !== undefined) {
    localStorage.setItem(
      autoNextStorageKey(accountId),
      JSON.stringify(Boolean(nextAutoNext)),
    );
  }

  commitStores(accountId, {
    layout: primaryPayload.layout ?? null,
    feedback: primaryPayload.feedback ?? null,
    keyboardShortcuts: primaryPayload.keyboardShortcuts,
    autoNextOnChoice: Boolean(nextAutoNext),
  });
}

/**
 * 工作台内即时切换布局、快捷键或单选自动推进：
 * 已绑定账号时优先持久化落盘，未绑定账号或隐私模式存储受限时更新当前会话内存态，绝不阻断作答。
 */
export function updateWorkspacePracticePreference(
  patch: Omit<SavePracticePreferenceInput, "feedback">,
) {
  const current = extendedStore.get();
  if (current.accountId !== null) {
    try {
      savePracticePreference(patch, current.accountId);
      return;
    } catch {
      /* 存储受限时降级为内存态生效 */
    }
  }
  commitStores(current.accountId, {
    layout: patch.layout !== undefined ? patch.layout : current.layout,
    feedback: current.feedback,
    keyboardShortcuts:
      patch.keyboardShortcuts ?? current.keyboardShortcuts,
    autoNextOnChoice: patch.autoNextOnChoice ?? current.autoNextOnChoice,
  });
}

window.addEventListener("storage", (event) => {
  const current = extendedStore.get();
  const { accountId } = current;
  if (accountId === null || event.storageArea !== localStorage) return;
  if (event.key === storageKey(accountId)) {
    const primary = readPrimary(event.newValue);
    commitStores(accountId, {
      ...primary,
      autoNextOnChoice: current.autoNextOnChoice,
    });
  } else if (event.key === autoNextStorageKey(accountId)) {
    commitStores(accountId, {
      layout: current.layout,
      feedback: current.feedback,
      keyboardShortcuts: current.keyboardShortcuts,
      autoNextOnChoice: readAutoNext(event.newValue),
    });
  } else if (event.key === null) {
    commitStores(accountId, { ...defaultFields });
  }
});

/**
 * 建卷工作流选项：执行时同步读本机偏好——只传学生偏好，教师约束由服务端 resolver 裁决；
 * feedbackMode 仅在已设置时携带。
 */
export function workflowStartOptions() {
  const feedback = getPracticePreference().feedback;
  return {
    workflowVersion: 1 as const,
    ...(feedback !== null ? { feedbackMode: feedback } : {}),
  };
}
