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
 *   同时挂载只读属性与 `useExtendedPracticePreference` 供工作台外壳与开卷落地页消费。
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
  if (extendedStore.get().accountId === accountId) return;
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
