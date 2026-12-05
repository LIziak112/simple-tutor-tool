// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import {
  bindPracticePreferenceAccount,
  getPracticePreference,
  savePracticePreference,
  workflowStartOptions,
} from "./practice-preference-store";

beforeEach(() => {
  localStorage.clear();
  bindPracticePreferenceAccount(null);
  vi.restoreAllMocks();
});

it("未设置偏好：只发 workflowVersion=1，不含 feedbackMode 键", () => {
  bindPracticePreferenceAccount("a");
  const options = workflowStartOptions();
  expect(options).toEqual({ workflowVersion: 1 });
  expect("feedbackMode" in options).toBe(false);
});

it("已设置偏好（含存量 v1 全量形态）：feedbackMode 随请求携带", () => {
  localStorage.setItem(
    `ownclass:practice-pref:${JSON.stringify([location.origin, "student", "a"])}`,
    JSON.stringify({
      version: 1,
      layout: "list",
      feedback: "after_attempt",
      keyboardShortcuts: true,
    }),
  );
  bindPracticePreferenceAccount("a");
  expect(workflowStartOptions()).toEqual({
    workflowVersion: 1,
    feedbackMode: "after_attempt",
  });
});

it("显式保存为未设置（null）后：发送链保持不带 feedbackMode（推荐不被挡死）", () => {
  bindPracticePreferenceAccount("a");
  savePracticePreference({ feedback: "per_question" });
  savePracticePreference({ feedback: null });
  expect(getPracticePreference().feedback).toBeNull();
  expect(workflowStartOptions()).toEqual({ workflowVersion: 1 });
});
