import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ItemId, ItemVersion, NamespaceId, NodeId, RunId, SlotId } from '@learning-kernel/core';
import { parseQuestionSlotMeta, type PublicItemDto } from '@ownclass/web-sdk';
import { DEFAULT_INK_PROFILE_CONFIG } from '@tutor/contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindInkProfileAccount,
  clearInkProfileSelection,
  getInkProfileSelection,
  selectInkProfile,
} from '@/features/ink/ink-profile-store';
import {
  buildAttemptReadingStorageKey,
  loadAttemptReadingPosition,
  writeAttemptReadingPosition,
} from '@/features/practice-prefs/attempt-reading-position-store';
import {
  buildLessonReadingStorageKey,
  loadLessonReadingPosition,
  writeLessonReadingPosition,
} from '@/features/student/lesson-reading-position-store';
import {
  createScopedWebStorageKV,
  resetAllScopedWebStorageForTest,
} from '@/lib/scoped-web-storage';
import {
  KernelAiCompanionDock,
  readAiCompanionDisplayMode,
  setAiCompanionDisplayMode,
  useAiCompanionDisplayMode,
} from '../KernelAiCompanionDock.js';
import { buildOrderingLayoutKey, OrderingSlotInput } from '../OrderingSlotInput.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const KERNEL_DIR = path.resolve(THIS_DIR, '..');
const WEB_SRC_DIR = path.resolve(KERNEL_DIR, '..');

function walkProductionSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'test' || entry.name === 'node_modules') {
        continue;
      }
      walkProductionSourceFiles(full, acc);
    } else if (
      /\.(?:ts|tsx)$/.test(entry.name) &&
      !/\.(?:test|spec)\.(?:ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      acc.push(full);
    }
  }
  return acc;
}

function makeOrderingItem(itemIdStr = 'item_ord_pr5'): PublicItemDto {
  return {
    schemaVersion: 1,
    namespaceId: 'ns_pr5' as NamespaceId,
    itemId: itemIdStr as ItemId,
    version: '1.0.0' as ItemVersion,
    kind: 'ownclass.question.ordering',
    visibility: 'public',
    createdAt: '2026-12-14T00:00:00.000Z',
    publicPayload: {
      id: 'q_ord_pr5',
      type: 'ordering',
      stemMd: '将三个步骤按顺序排列',
      orderingItems: [
        { id: 'm1', text: '步骤甲', fixedPosition: null },
        { id: 'm2', text: '步骤乙', fixedPosition: null },
        { id: 'm3', text: '步骤丙', fixedPosition: null },
      ],
    },
  };
}

describe('PR-5: Scoped Web Storage, OrderingSlotInput Isolation, Scroll Throttle & Zero Reflect.get', () => {
  beforeEach(() => {
    resetAllScopedWebStorageForTest();
    window.localStorage.clear();
    window.sessionStorage.clear();
    bindInkProfileAccount(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetAllScopedWebStorageForTest();
    window.localStorage.clear();
    window.sessionStorage.clear();
    bindInkProfileAccount(null);
  });

  it('1. OrderingSlotInput isolates ephemeral slot hole & cursor state across (accountA, run1) vs (accountB, run1) vs (accountA, run2) in the same tab', () => {
    const item = makeOrderingItem();
    const meta = parseQuestionSlotMeta(item);
    const nodeId = 'node_ord_1' as NodeId;
    const slot = { slotId: 'response' as SlotId, acceptKinds: ['scalar'] as const };

    const keyA1 = buildOrderingLayoutKey(nodeId, slot.slotId, item.itemId, {
      accountId: 'stu_A',
      runId: 'run_1',
    });
    const keyB1 = buildOrderingLayoutKey(nodeId, slot.slotId, item.itemId, {
      accountId: 'stu_B',
      runId: 'run_1',
    });
    const keyA2 = buildOrderingLayoutKey(nodeId, slot.slotId, item.itemId, {
      accountId: 'stu_A',
      runId: 'run_2',
    });
    expect(new Set([keyA1, keyB1, keyA2]).size).toBe(3);

    const fullSeq = JSON.stringify({ kind: 'ordering', sequence: ['m1', 'm2', 'm3'] });
    let valA1 = fullSeq;

    // Mount (accountA, run1), remove position 1 -> leaves [待选择(current pos 1), 步骤乙, 步骤丙]
    // Serialized sequence becomes ['m2', 'm3'], which without ephemeral layout would parse as [步骤乙, 步骤丙, 待选择]
    const mountA1 = render(
      <OrderingSlotInput
        nodeId={nodeId}
        slot={slot}
        item={item}
        meta={meta}
        value={valA1}
        disabled={false}
        accountId="stu_A"
        runId="run_1"
        onChange={(next) => {
          valA1 = next;
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '移除第 1 项' }));
    expect(JSON.parse(valA1)).toEqual({ kind: 'ordering', sequence: ['m2', 'm3'] });
    mountA1.unmount();

    const readOrderedSlotTexts = () =>
      Array.from(document.querySelectorAll('section[aria-label="目标排序序列"] ol > li')).map(
        (li) => li.textContent ?? '',
      );

    // Same tab switch to (accountB, run1) with identical partial scalar ['m2', 'm3']:
    // MUST NOT inherit accountA's position-1 hole! Default left-packed slots must be [步骤乙, 步骤丙, 待选择].
    const mountB1 = render(
      <OrderingSlotInput
        nodeId={nodeId}
        slot={slot}
        item={item}
        meta={meta}
        value={valA1}
        disabled={false}
        accountId="stu_B"
        runId="run_1"
        onChange={() => {}}
      />,
    );
    const b1Slots = readOrderedSlotTexts();
    expect(b1Slots[0]).toContain('步骤乙');
    expect(b1Slots[1]).toContain('步骤丙');
    expect(b1Slots[2]).toContain('待选择');

    // In-place Fiber prop switch on the exact same mounted component to (accountA, run2):
    // MUST ALSO isolate cleanly without leaking (accountA, run1) or (accountB, run1).
    mountB1.rerender(
      <OrderingSlotInput
        nodeId={nodeId}
        slot={slot}
        item={item}
        meta={meta}
        value={valA1}
        disabled={false}
        accountId="stu_A"
        runId="run_2"
        onChange={() => {}}
      />,
    );
    const a2Slots = readOrderedSlotTexts();
    expect(a2Slots[0]).toContain('步骤乙');
    expect(a2Slots[1]).toContain('步骤丙');
    expect(a2Slots[2]).toContain('待选择');

    // Switching back in-place to (accountA, run1) restores accountA's exact position-1 hole!
    mountB1.rerender(
      <OrderingSlotInput
        nodeId={nodeId}
        slot={slot}
        item={item}
        meta={meta}
        value={valA1}
        disabled={false}
        accountId="stu_A"
        runId="run_1"
        onChange={() => {}}
      />,
    );
    const a1RestoredSlots = readOrderedSlotTexts();
    expect(a1RestoredSlots[0]).toContain('待选择');
    expect(a1RestoredSlots[1]).toContain('步骤乙');
    expect(a1RestoredSlots[2]).toContain('步骤丙');
    mountB1.unmount();
  });

  it('2. KernelAiCompanionDock and ink-profile-store continue functioning via bounded LRU memory fallback when Storage.prototype.setItem throws QuotaExceededError / SecurityError', () => {
    const quotaErr = new DOMException('Quota exceeded', 'QuotaExceededError');
    const securityErr = new DOMException('Blocked in private mode', 'SecurityError');

    let throwMode: 'quota' | 'security' = 'quota';
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw throwMode === 'quota' ? quotaErr : securityErr;
    });

    // (a) KernelAiCompanionDock live toggle + account isolation under blocked localStorage
    function DockToggleProbe({ accountId }: { readonly accountId: string }) {
      const [mode, setMode] = useAiCompanionDisplayMode(accountId);
      return (
        <KernelAiCompanionDock
          accountId={accountId}
          open
          companion={
            <button
              type="button"
              onClick={() => setMode(mode === 'floating' ? 'docked' : 'floating')}
            >
              切换伴学停靠
            </button>
          }
        >
          <div>主作答区</div>
        </KernelAiCompanionDock>
      );
    }

    const view = render(<DockToggleProbe accountId="stu_blocked_a" />);
    const dockEl = () => view.container.querySelector('[data-slot="ai-companion-dock"]');
    expect(dockEl()).toHaveAttribute('data-dock-mode', 'floating');

    fireEvent.click(within(view.container).getByRole('button', { name: '切换伴学停靠' }));
    expect(dockEl()).toHaveAttribute('data-dock-mode', 'docked');
    expect(readAiCompanionDisplayMode('stu_blocked_a')).toBe('docked');
    expect(readAiCompanionDisplayMode('stu_blocked_b')).toBe('floating');

    throwMode = 'security';
    setAiCompanionDisplayMode('docked', 'stu_blocked_b');
    setAiCompanionDisplayMode('floating', 'stu_blocked_a');
    expect(readAiCompanionDisplayMode('stu_blocked_a')).toBe('floating');
    expect(readAiCompanionDisplayMode('stu_blocked_b')).toBe('docked');
    view.unmount();

    // (b) ink-profile-store never throws on selectInkProfile / clearInkProfileSelection when setItem throws, and preserves per-account memory fallback
    const customProfile = {
      id: 'prof_ipad_pro',
      name: 'iPad 类纸膜手感',
      revision: 1,
      updatedAt: '2026-12-14T00:00:00.000Z',
      config: { ...DEFAULT_INK_PROFILE_CONFIG, smoothing: 0.35 },
    };
    bindInkProfileAccount({ role: 'student', id: 'ink_stu_a' });
    expect(() => selectInkProfile(customProfile)).not.toThrow();
    expect(getInkProfileSelection().profileId).toBe('prof_ipad_pro');
    expect(getInkProfileSelection().config.smoothing).toBe(0.35);

    bindInkProfileAccount({ role: 'student', id: 'ink_stu_b' });
    expect(getInkProfileSelection().profileId).toBeNull();

    bindInkProfileAccount({ role: 'student', id: 'ink_stu_a' });
    expect(getInkProfileSelection().profileId).toBe('prof_ipad_pro');
    expect(() => clearInkProfileSelection()).not.toThrow();
    expect(getInkProfileSelection().profileId).toBeNull();

    // (c) Bounded LRU memory cap eviction proof
    const boundedKV = createScopedWebStorageKV<number>({
      area: 'local',
      maxMemoryEntries: 4,
    });
    for (let i = 1; i <= 6; i += 1) {
      boundedKV.set(`cap_k_${i}`, i);
    }
    expect(boundedKV.get('cap_k_1')).toBeNull();
    expect(boundedKV.get('cap_k_2')).toBeNull();
    expect(boundedKV.get('cap_k_3')).toBe(3);
    expect(boundedKV.get('cap_k_6')).toBe(6);
  });

  it('3. Rapid 20-frame simulated scroll updates memory state at 0ms while calling localStorage.setItem at most once per 250ms throttle window and flushing synchronously on pagehide', () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    const attemptKey = buildAttemptReadingStorageKey({
      runId: 'run_scroll_20f' as RunId,
      accountId: 'stu_scroll',
      namespaceId: 'ns_scroll',
    })!;
    const lessonKey = buildLessonReadingStorageKey({
      accountId: 'stu_scroll',
      unitId: 'unit_scroll_20f',
    });

    // Simulate 20 rapid 10ms scroll frames (0..190ms < 250ms throttle window)
    for (let frame = 1; frame <= 20; frame += 1) {
      const scrollTop = frame * 48;
      writeAttemptReadingPosition(attemptKey, {
        nodeId: `node_q${Math.min(5, Math.ceil(frame / 4))}`,
        questionIndex: Math.min(4, Math.floor((frame - 1) / 4)),
        offsetPx: -frame * 3,
        scrollTop,
        updatedAt: 1000 + frame * 10,
      });
      writeLessonReadingPosition(lessonKey, {
        anchorId: `sec-${frame}`,
        questionId: null,
        offsetPx: -frame * 2,
        scrollTop,
        updatedAt: 1000 + frame * 10,
      });

      // Instant 0ms read consistency on every frame!
      expect(loadAttemptReadingPosition(attemptKey)?.scrollTop).toBe(scrollTop);
      expect(loadLessonReadingPosition(lessonKey)?.scrollTop).toBe(scrollTop);
      if (frame < 20) {
        act(() => {
          vi.advanceTimersByTime(10);
        });
      }
    }

    // Within the 190ms window (< 250ms), zero synchronous setItem calls occurred during rAF frames
    expect(setItemSpy).toHaveBeenCalledTimes(0);

    // Advance past the 250ms trailing edge -> exactly 1 setItem per key (2 keys total)
    act(() => {
      vi.advanceTimersByTime(70);
    });
    expect(setItemSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(window.localStorage.getItem(attemptKey) ?? '{}')).toMatchObject({
      nodeId: 'node_q5',
      scrollTop: 20 * 48,
    });
    expect(JSON.parse(window.localStorage.getItem(lessonKey) ?? '{}')).toMatchObject({
      anchorId: 'sec-20',
      scrollTop: 20 * 48,
    });

    // Second burst followed immediately by pagehide before 250ms elapses -> flushes synchronously!
    setItemSpy.mockClear();
    writeAttemptReadingPosition(attemptKey, {
      nodeId: 'node_q5',
      questionIndex: 4,
      offsetPx: -12,
      scrollTop: 1440,
      updatedAt: 3000,
    });
    expect(loadAttemptReadingPosition(attemptKey)?.scrollTop).toBe(1440);
    expect(setItemSpy).toHaveBeenCalledTimes(0);

    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(window.localStorage.getItem(attemptKey) ?? '{}')).toMatchObject({
      scrollTop: 1440,
    });
  });

  it('4. Zero Reflect.get( calls remain across apps/web/src and zero localStorage/sessionStorage .setItem( calls remain in apps/web/src/kernel/', () => {
    const allWebFiles = walkProductionSourceFiles(WEB_SRC_DIR);
    const reflectOffenders: string[] = [];
    for (const file of allWebFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('Reflect.get(')) {
        reflectOffenders.push(path.relative(WEB_SRC_DIR, file));
      }
    }
    expect(reflectOffenders).toEqual([]);

    const kernelFiles = walkProductionSourceFiles(KERNEL_DIR);
    const storageWriteOffenders: string[] = [];
    for (const file of kernelFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (/(?:localStorage|sessionStorage)(?:\?\.|\.)setItem\s*\(|(?:localStorage|sessionStorage)\s*\[\s*['"`]setItem['"`]\s*\]/.test(content)) {
        storageWriteOffenders.push(path.relative(KERNEL_DIR, file));
      }
    }
    expect(storageWriteOffenders).toEqual([]);
  });
});
