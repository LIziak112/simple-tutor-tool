// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import {
  bindPracticePreferenceAccount,
  getPracticePreference,
  savePracticePreference,
  subscribePracticePreference,
} from "./practice-preference-store";

const storageKeyOf = (id: string) =>
  `ownclass:practice-pref:${JSON.stringify([location.origin, "student", id])}`;

beforeEach(() => {
  localStorage.clear();
  bindPracticePreferenceAccount(null);
  vi.restoreAllMocks();
});

it("默认反馈节奏未设置（null）", () => {
  bindPracticePreferenceAccount("a");
  expect(getPracticePreference()).toEqual({
    accountId: "a",
    feedback: null,
  });
});

it("保存与清除反馈节奏：null 时 storage 无 feedback 键，重登仍未设置", () => {
  bindPracticePreferenceAccount("a");
  savePracticePreference({ feedback: "per_question" });
  const raw1 = JSON.parse(localStorage.getItem(storageKeyOf("a")) ?? "{}");
  expect(raw1.feedback).toBe("per_question");
  expect(getPracticePreference().feedback).toBe("per_question");

  savePracticePreference({ feedback: null });
  const raw2 = JSON.parse(localStorage.getItem(storageKeyOf("a")) ?? "{}");
  expect("feedback" in raw2).toBe(false);
  expect(getPracticePreference().feedback).toBeNull();

  bindPracticePreferenceAccount(null);
  expect(() => savePracticePreference({ feedback: "after_attempt" })).toThrow(
    /账号/,
  );
  bindPracticePreferenceAccount("a");
  expect(getPracticePreference().feedback).toBeNull();
});

it("兼容读取含历史 layout/keyboardShortcuts 的存量 v1 全量形态", () => {
  localStorage.setItem(
    storageKeyOf("a"),
    JSON.stringify({
      version: 1,
      layout: "single",
      feedback: "after_attempt",
      keyboardShortcuts: false,
    }),
  );
  bindPracticePreferenceAccount("a");
  expect(getPracticePreference()).toEqual({
    accountId: "a",
    feedback: "after_attempt",
  });
});

it("账号隔离：换账号读默认，旧账号的迟到保存被拒绝", () => {
  bindPracticePreferenceAccount("a");
  savePracticePreference({ feedback: "per_question" });
  bindPracticePreferenceAccount("b");
  expect(getPracticePreference().feedback).toBeNull();
  expect(() => savePracticePreference({ feedback: "after_attempt" }, "a")).toThrow(
    /账号/,
  );
});

it("损坏 JSON 与存储不可读时回默认，不抛错", () => {
  localStorage.setItem(storageKeyOf("a"), "{broken json");
  bindPracticePreferenceAccount("a");
  expect(getPracticePreference().feedback).toBeNull();
  bindPracticePreferenceAccount(null);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("存储被禁用");
  });
  expect(() => bindPracticePreferenceAccount("a")).not.toThrow();
  expect(getPracticePreference().feedback).toBeNull();
});

it("存储写入失败抛错且不发布，跨标签事件同步当前账号", () => {
  bindPracticePreferenceAccount("a");
  savePracticePreference({ feedback: null });
  const key = localStorage.key(0);
  expect(key).toContain(JSON.stringify([location.origin, "student", "a"]));
  const notify = vi.fn();
  const unsubscribe = subscribePracticePreference(notify);
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue:
        '{"version":1,"layout":"list","feedback":"after_attempt","keyboardShortcuts":false}',
      storageArea: localStorage,
    }),
  );
  expect(getPracticePreference().feedback).toBe("after_attempt");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "other",
      newValue: "broken",
      storageArea: localStorage,
    }),
  );
  expect(getPracticePreference().feedback).toBe("after_attempt");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue: "broken",
      storageArea: localStorage,
    }),
  );
  expect(getPracticePreference().feedback).toBeNull();
  expect(notify).toHaveBeenCalled();
  unsubscribe();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("空间不足");
  });
  expect(() => savePracticePreference({ feedback: "per_question" }, "a")).toThrow(
    /空间不足|存储/,
  );
  expect(getPracticePreference().feedback).toBeNull();
});

it("跨标签事件缺 feedback 键或存储清空事件（key null）→ 回默认未设置", () => {
  bindPracticePreferenceAccount("a");
  savePracticePreference({ feedback: "per_question" });
  const key = storageKeyOf("a");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key,
      newValue: '{"version":1,"layout":"single","keyboardShortcuts":false}',
      storageArea: localStorage,
    }),
  );
  expect(getPracticePreference().feedback).toBeNull();

  savePracticePreference({ feedback: "after_attempt" });
  window.dispatchEvent(
    new StorageEvent("storage", { key: null, storageArea: localStorage }),
  );
  expect(getPracticePreference()).toEqual({
    accountId: "a",
    feedback: null,
  });
});
