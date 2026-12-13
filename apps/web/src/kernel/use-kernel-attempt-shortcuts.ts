import type { NodeId } from '@learning-kernel/core';
import {
  optionIndexToLetter,
  type PublicRunSpec,
  parseQuestionSlotMeta,
  type RunBootstrapData,
  toggleMultiChoiceValue,
} from '@ownclass/web-sdk';
import { useEffect, useRef } from 'react';
import { SINGLE_CHOICE_TYPES } from './kernel-attempt-formatters.js';
import type { KernelDraftJournalController } from './kernel-draft-journal.js';
import { isArrowInteractiveControlPath, isEditableEventPath } from './use-attempt-viewport-guards.js';

export { isArrowInteractiveControlPath };

/**
 * 专注作答舱键盘快捷键控制器（对齐 `ShortcutsCheatSheetDialog` `← / → / 1–9 / ↵` 与 `?`）：
 * - 严格尊重学生偏好 `keyboardShortcuts` 开关；
 * - 使用 `event.composedPath()` 穿透 Shadow DOM（MathLive `<math-field>` / `.ML__fieldcontainer` / `contenteditable`），
 *   确保公式或文本输入期间按 `1–9`、`Enter`、`ArrowLeft/Right`、`?` 零劫持；
 * - `ArrowLeft` / `ArrowRight`（兼容非编辑态 `Shift+Arrow`）：在非单选组/滑块/标签页焦点下切换上一题 / 下一题；
 * - 单题模式下：
 *   - `1–9`：对当前可写的单选/多选题选择或切换对应选项；
 *   - `Enter`（`↵`）：在非按钮/链接焦点下，逐题模式优先提交本题（已交且未改则推进下一题），整卷模式已答后推进下一题；
 * - 任意布局下按 `?` 打开 `ShortcutsCheatSheetDialog` 快捷键速查表。
 */

const MULTI_CHOICE_TYPES = new Set([
  'multi',
  'multi-choice',
  'multiple-choice',
]);

const ACTION_CONTROL_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'tab',
  'switch',
]);

function hasOpenDocumentOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"][data-state="open"]',
    ),
  );
}

function isInteractiveActionControlElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'button' || tag === 'summary') return true;
  if (tag === 'a' && el.hasAttribute('href')) return true;
  if (tag === 'input') {
    const type = ((el as HTMLInputElement).type || '').toLowerCase();
    if (type === 'button' || type === 'submit' || type === 'reset') return true;
  }
  const role = el.getAttribute('role');
  if (role && ACTION_CONTROL_ROLES.has(role)) return true;
  return Boolean(
    el.closest?.(
      'button, summary, a[href], [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"], [role="switch"]',
    ),
  );
}

/**
 * 判断 `Enter` 事件是否发生在显式聚焦的按钮/链接/菜单项上，若是则交还浏览器原生激活语义。
 */
export function isActionControlEventPath(
  event: Pick<KeyboardEvent, 'target'> & { readonly composedPath?: (() => EventTarget[]) | undefined },
): boolean {
  const pathTargets = typeof event.composedPath === 'function' ? event.composedPath() : [];
  for (const node of pathTargets) {
    if (node instanceof Element && isInteractiveActionControlElement(node)) {
      return true;
    }
  }
  if (event.target instanceof Element && isInteractiveActionControlElement(event.target)) {
    return true;
  }
  if (typeof document !== 'undefined' && document.activeElement instanceof Element) {
    if (isInteractiveActionControlElement(document.activeElement)) return true;
  }
  return false;
}

export interface UseKernelAttemptShortcutsParams {
  readonly enabled: boolean;
  readonly isLesson: boolean;
  readonly readOnly: boolean;
  readonly layoutMode: 'single' | 'list';
  readonly overlayOpen: boolean;
  readonly nodes: PublicRunSpec['nodes'];
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly focusedIdx: number;
  readonly focusedSpec: PublicRunSpec['nodes'][number] | undefined;
  readonly focusedWritable: boolean;
  readonly isFocusedSubmitting: boolean;
  readonly focusedHasEffectiveAnswer: boolean;
  readonly focusedDelivered: boolean;
  readonly focusedDirty: boolean;
  readonly isPerQuestionMode: boolean;
  readonly deliveredScalars: Readonly<Record<string, string>>;
  readonly drafts: KernelDraftJournalController;
  readonly onChangeScalarDraft: KernelDraftJournalController['changeScalarDraft'];
  readonly onSelectAndFocusNode: (nodeId: NodeId) => void;
  readonly onSubmitCurrentNode: () => void;
  readonly onOpenShortcutsDialog: () => void;
}

export function useKernelAttemptShortcuts(params: UseKernelAttemptShortcutsParams): void {
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    if (!params.enabled || params.isLesson || typeof window === 'undefined') {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const cur = latestRef.current;
      if (!cur.enabled || cur.isLesson || cur.overlayOpen) return;
      if (event.defaultPrevented || event.isComposing) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (isEditableEventPath(event) || hasOpenDocumentOverlay()) return;

      // 1. `?` 打开快捷键速查表（字符键自带 Shift，无需排除 shiftKey）
      if (event.key === '?') {
        event.preventDefault();
        cur.onOpenShortcutsDialog();
        return;
      }

      // 2. `ArrowLeft` / `ArrowRight`（兼容非编辑态下的 Shift+Arrow）切题；显式聚焦在 radio/slider/tab/menuitem 上时交还原生方向键语义
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (isArrowInteractiveControlPath(event)) {
          return;
        }
        const target =
          event.key === 'ArrowLeft'
            ? cur.nodes[cur.focusedIdx - 1]
            : cur.nodes[cur.focusedIdx + 1];
        if (target) {
          event.preventDefault();
          cur.onSelectAndFocusNode(target.nodeId);
        }
        return;
      }

      if (cur.layoutMode !== 'single') {
        return;
      }

      // 3. `1–9` 单题模式单选/多选快选（仅可写且非 Shift 修饰）
      if (!event.shiftKey && event.key.length === 1 && event.key >= '1' && event.key <= '9') {
        if (cur.readOnly || !cur.focusedWritable || cur.isFocusedSubmitting || !cur.focusedSpec) {
          return;
        }
        const scalarSlot = cur.focusedSpec.slots.find((s) => s.acceptKinds.includes('scalar'));
        if (!scalarSlot) return;
        const itemRef = scalarSlot.itemRef ?? cur.focusedSpec.slots[0]?.itemRef;
        const slotItem = itemRef
          ? cur.publicItems.get(`${itemRef.itemId}@${itemRef.version}`)
          : undefined;
        const meta = parseQuestionSlotMeta(slotItem);
        const optionIndex = Number(event.key) - 1;
        if (optionIndex < 0 || optionIndex >= meta.options.length) {
          return;
        }
        const letter = optionIndexToLetter(optionIndex);
        if (SINGLE_CHOICE_TYPES.has(meta.questionType)) {
          event.preventDefault();
          cur.onChangeScalarDraft(cur.focusedSpec.nodeId, scalarSlot, letter);
          return;
        }
        if (MULTI_CHOICE_TYPES.has(meta.questionType)) {
          event.preventDefault();
          const draftKey = `${cur.focusedSpec.nodeId}:${scalarSlot.slotId}`;
          const latestScalars =
            cur.drafts.latestScalarDraftsRef?.current ?? cur.drafts.scalarDrafts;
          const currentVal =
            latestScalars[draftKey] ?? cur.deliveredScalars[draftKey] ?? '';
          const nextVal = toggleMultiChoiceValue(currentVal, letter);
          cur.onChangeScalarDraft(cur.focusedSpec.nodeId, scalarSlot, nextVal);
          return;
        }
        return;
      }

      // 4. `Enter`（`↵`）单题模式安全提交本题或推进下一题（不劫持显式聚焦按钮，绝不误触整卷交卷）
      if (event.key === 'Enter' && !event.shiftKey && !event.repeat) {
        if (cur.readOnly || !cur.focusedSpec || isActionControlEventPath(event)) {
          return;
        }
        if (cur.isPerQuestionMode) {
          const needsNodeSubmit =
            cur.focusedWritable &&
            !cur.isFocusedSubmitting &&
            cur.focusedHasEffectiveAnswer &&
            (!cur.focusedDelivered || cur.focusedDirty);
          if (needsNodeSubmit) {
            event.preventDefault();
            cur.onSubmitCurrentNode();
            return;
          }
          if (cur.focusedDelivered || !cur.focusedWritable) {
            const nextNode = cur.nodes[cur.focusedIdx + 1];
            if (nextNode) {
              event.preventDefault();
              cur.onSelectAndFocusNode(nextNode.nodeId);
            }
          }
          return;
        }
        if (cur.focusedHasEffectiveAnswer) {
          const nextNode = cur.nodes[cur.focusedIdx + 1];
          if (nextNode) {
            event.preventDefault();
            cur.onSelectAndFocusNode(nextNode.nodeId);
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [params.enabled, params.isLesson]);
}
