import {
  type PracticeFeedbackMode,
  studentPracticePreferenceSchema,
} from "@tutor/contract";
import { useSyncExternalStore } from "react";
import { createExternalPrefStore } from "@/lib/create-external-pref-store";

/**
 * 默认反馈节奏本设备偏好：
 * - feedback: null = 未设置 = localStorage 键缺省（不伪造默认值）——
 *   未设置时建卷请求不携带 feedbackMode，服务端按文档推荐或教师限制裁决；
 * - localStorage 落契约 strict v1 形态（内部补齐 keyboardShortcuts: true 以通过契约校验，
 *   读侧兼容含 layout/keyboardShortcuts 的历史存量条目），按部署来源、student 角色、账号隔离；
 * - 存储不可读/损坏回默认（未设置），不抛错、不阻断作答；写入失败抛错由设置区提示。
 */

const defaultPreference = {
  feedback: null as PracticeFeedbackMode | null,
};

export interface PracticePreferenceState {
  accountId: string | null;
  /** null = 未设置（storage 键缺省）；已设置 = 学生明确保存过的反馈节奏 */
  feedback: PracticeFeedbackMode | null;
}

const store = createExternalPrefStore({
  accountId: null as string | null,
  ...defaultPreference,
});
const storageKey = (id: string) =>
  `ownclass:practice-pref:${JSON.stringify([location.origin, "student", id])}`;

function read(raw: string | null): Omit<PracticePreferenceState, "accountId"> {
  if (!raw) return { ...defaultPreference };
  try {
    const parsed = studentPracticePreferenceSchema.parse(JSON.parse(raw));
    return {
      feedback: parsed.feedback ?? null,
    };
  } catch {
    return { ...defaultPreference };
  }
}

function publish(value: Omit<PracticePreferenceState, "accountId">) {
  const current = store.get();
  if (current.feedback === value.feedback) return;
  store.set({ ...current, ...value });
}

/** 登录/身份变化时绑定账号并读取该账号的持久化偏好（存储不可用回默认） */
export function bindPracticePreferenceAccount(accountId: string | null) {
  if (store.get().accountId === accountId) return;
  let value = { ...defaultPreference };
  try {
    if (accountId) {
      value = read(localStorage.getItem(storageKey(accountId)));
    }
  } catch {
    /* 存储不可读时沿用默认偏好，不阻断作答 */
  }
  store.set({ accountId, ...value });
}

export const getPracticePreference = store.get;
export const subscribePracticePreference = (cb: () => void) =>
  store.subscribe(cb);
export const usePracticePreference = () =>
  useSyncExternalStore(subscribePracticePreference, store.get, store.get);

/**
 * 保存默认反馈节奏：写入成功才发布；expectedAccountId 供设置草稿防迟到保存串号。
 * feedback 为 null = 未设置，storage 键缺省不补写（不伪造默认值）。
 */
export function savePracticePreference(
  input: {
    feedback: PracticeFeedbackMode | null;
  },
  expectedAccountId: string | null = store.get().accountId,
) {
  const { accountId } = store.get();
  if (accountId === null || expectedAccountId !== accountId)
    throw new Error("账号已变化，请重新打开设置");
  const value = studentPracticePreferenceSchema.parse({
    version: 1,
    keyboardShortcuts: true,
    ...(input.feedback !== null ? { feedback: input.feedback } : {}),
  });
  localStorage.setItem(storageKey(accountId), JSON.stringify(value));
  publish({
    feedback: value.feedback ?? null,
  });
}

window.addEventListener("storage", (event) => {
  const { accountId } = store.get();
  if (accountId === null || event.storageArea !== localStorage) return;
  if (event.key === storageKey(accountId)) {
    publish(read(event.newValue));
  } else if (event.key === null) {
    publish({ ...defaultPreference });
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
