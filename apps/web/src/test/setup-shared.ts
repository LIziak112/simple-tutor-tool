// 供 web-jsdom-shared (isolate: false) 池挂载的跨文件共享状态复位钩子。
// 注意：必须在 vitest.config.ts 的 setupFiles 中与 ./src/test/setup.ts 并列声明，
// 切勿在此处 import "./setup"，否则 isolate: false 下第 2 个文件起 ESM 缓存会跳过 setup.ts。
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { resetAttachmentUploadStoreForTest } from "@/features/attachments/attachment-upload-store";
import { resetSharedDryCanvasForTest } from "@/features/ink/engine/canvas-stroke";
import { bindInkProfileAccount } from "@/features/ink/ink-profile-store";
import { resetSessionInputPreference } from "@/features/ink/input-preference";
import { learningContextStore } from "@/features/learning-context/learning-context-store";
import { clearMarkdownRenderCache } from "@/features/markdown/render-cache";
import { installMemoOutboxBackendForTest } from "@/features/memos/memo-outbox";
import { bindPracticePreferenceAccount } from "@/features/practice-prefs/practice-preference-store";
import { setGlobalTheme } from "@/features/theme/ThemeProvider";
import { DEFAULT_THEME_ID } from "@/features/theme/theme-registry";
import { resetInkDraftVaultForTest } from "@/kernel/ink-vault/ink-draft-vault";
import { kernelEvidenceSyncLedger } from "@/kernel/kernel-evidence-sync-ledger";
import { installEventStore, memoryEventStore } from "@/lib/event-queue-core";
import { bindLearnerSession } from "@/lib/learner-session-epoch";
import { resetAllScopedWebStorageForTest } from "@/lib/scoped-web-storage";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  document.head.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();

  resetAllScopedWebStorageForTest();
  setGlobalTheme(DEFAULT_THEME_ID);
  try {
    localStorage.clear();
  } catch {
    // 存储被打桩异常时忽略
  }
  try {
    sessionStorage.clear();
  } catch {
    // 存储被打桩异常时忽略
  }
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true, writable: true });
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true, writable: true });
  window.history.replaceState(null, "", "/");
  document.body.removeAttribute("style");
  document.body.removeAttribute("data-scroll-locked");

  // 清空 pwa-update-safety 全局指针与输入法组合锁
  window.dispatchEvent(new Event("blur"));
  document.dispatchEvent(new Event("pointercancel", { bubbles: true }));
  document.dispatchEvent(new Event("compositionend", { bubbles: true }));

  // 复位前端模块级账号/会话单例 Store
  bindLearnerSession(null);
  bindPracticePreferenceAccount(null);
  bindInkProfileAccount(null);
  resetSharedDryCanvasForTest();
  resetSessionInputPreference();
  resetAttachmentUploadStoreForTest();
  kernelEvidenceSyncLedger.resetForTest();
  resetInkDraftVaultForTest();
  installEventStore(memoryEventStore());
  installMemoOutboxBackendForTest(null);
  learningContextStore.bindPrincipal(null);
  learningContextStore.reset();
  learningContextStore.setVisible(true);
  clearMarkdownRenderCache();
});
