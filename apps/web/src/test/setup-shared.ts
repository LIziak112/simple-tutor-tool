// 供 web-jsdom-shared (isolate: false) 池挂载的跨文件共享状态复位钩子。
// 注意：必须在 vitest.config.ts 的 setupFiles 中与 ./src/test/setup.ts 并列声明，
// 切勿在此处 import "./setup"，否则 isolate: false 下第 2 个文件起 ESM 缓存会跳过 setup.ts。
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import {
  installAnnotationBackend,
  memoryAnnotationBackend,
  resetAnnotationStoreForTest,
} from "@/features/annotation/annotation-store";
import { resetAnnotationSession } from "@/features/annotation/annotation-sync";
import { resetAttachmentUploadStoreForTest } from "@/features/attachments/attachment-upload-store";
import { bindInkProfileAccount } from "@/features/ink/ink-profile-store";
import { resetSessionInputPreference } from "@/features/ink/input-preference";
import { bindKeyboardBindingsAccount } from "@/features/keyboard/keyboard-binding-store";
import { resetKeyboardDeviceForTest } from "@/features/keyboard/keyboard-device";
import { learningContextStore } from "@/features/learning-context/learning-context-store";
import { clearMarkdownRenderCache } from "@/features/markdown/render-cache";
import { installMemoOutboxBackendForTest } from "@/features/memos/memo-outbox";
import { resetNoteImageQueueForTest } from "@/features/notes/image-sync";
import {
  installNoteBackend,
  memoryNoteBackend,
  resetNoteStoreForTest,
} from "@/features/notes/note-store";
import { resetNoteSession } from "@/features/notes/note-sync";
import { installAttemptSessionBackend } from "@/features/persistence/attempt-session-catalog";
import { installDraftBackend, memoryBackend } from "@/features/persistence/draft-store";
import { bindPracticePreferenceAccount } from "@/features/practice-prefs/practice-preference-store";
import { bindAiDisplayAccount } from "@/features/student-ai/ai-display-preference-store";
import { setGlobalTheme } from "@/features/theme/ThemeProvider";
import { DEFAULT_THEME_ID } from "@/features/theme/theme-registry";
import { installEventStore, memoryEventStore } from "@/lib/event-queue-core";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  document.head.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();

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
  window.history.replaceState(null, "", "/");
  document.body.removeAttribute("style");
  document.body.removeAttribute("data-scroll-locked");

  // 清空 pwa-update-safety 全局指针与输入法组合锁
  window.dispatchEvent(new Event("blur"));
  document.dispatchEvent(new Event("pointercancel", { bubbles: true }));
  document.dispatchEvent(new Event("compositionend", { bubbles: true }));

  // 复位前端模块级账号/会话单例 Store
  bindPracticePreferenceAccount(null);
  bindAiDisplayAccount(null);
  bindKeyboardBindingsAccount(null);
  resetKeyboardDeviceForTest();
  bindInkProfileAccount(null);
  resetSessionInputPreference();
  resetNoteSession();
  installNoteBackend(memoryNoteBackend());
  resetNoteStoreForTest();
  resetNoteImageQueueForTest();
  resetAnnotationSession();
  installAnnotationBackend(memoryAnnotationBackend());
  resetAnnotationStoreForTest();
  resetAttachmentUploadStoreForTest();
  installDraftBackend(memoryBackend());
  installAttemptSessionBackend(memoryBackend());
  installEventStore(memoryEventStore());
  installMemoOutboxBackendForTest(null);
  learningContextStore.bindPrincipal(null);
  learningContextStore.reset();
  learningContextStore.setVisible(true);
  clearMarkdownRenderCache();
});
