/**
 * Module-level single `requestAnimationFrame` viewport scheduler for `<BlockHost>`.
 *
 * Consolidates N mounted `BlockHost` instances onto a single global `window` `scroll` / `resize`
 * / `visualViewport` listener set and a single rAF flush pass per frame, automatically detaching
 * all global listeners when subscriber count reaches zero.
 */

export type BlockHostFlushCallback = () => void;

interface SchedulerSubscriber {
  readonly flush: BlockHostFlushCallback;
  dirty: boolean;
}

class BlockHostViewportScheduler {
  private readonly subscribers = new Set<SchedulerSubscriber>();
  private rafId: number | null = null;
  private globalsBound = false;

  private readonly handleGlobalViewportEvent = (): void => {
    for (const sub of this.subscribers) {
      sub.dirty = true;
    }
    this.scheduleFrame();
  };

  private readonly flushFrame = (): void => {
    this.rafId = null;
    for (const sub of [...this.subscribers]) {
      if (!this.subscribers.has(sub) || !sub.dirty) continue;
      sub.dirty = false;
      sub.flush();
    }
  };

  private scheduleFrame(): void {
    if (this.rafId !== null || this.subscribers.size === 0 || typeof window === 'undefined') {
      return;
    }
    this.rafId = window.requestAnimationFrame(this.flushFrame);
  }

  private bindGlobals(): void {
    if (this.globalsBound || typeof window === 'undefined') return;
    this.globalsBound = true;
    window.addEventListener('scroll', this.handleGlobalViewportEvent, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', this.handleGlobalViewportEvent, {
      passive: true,
    });
    window.visualViewport?.addEventListener('resize', this.handleGlobalViewportEvent);
    window.visualViewport?.addEventListener('scroll', this.handleGlobalViewportEvent);
  }

  private unbindGlobals(): void {
    if (!this.globalsBound || typeof window === 'undefined') return;
    this.globalsBound = false;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    window.removeEventListener('scroll', this.handleGlobalViewportEvent, {
      capture: true,
    });
    window.removeEventListener('resize', this.handleGlobalViewportEvent);
    window.visualViewport?.removeEventListener('resize', this.handleGlobalViewportEvent);
    window.visualViewport?.removeEventListener('scroll', this.handleGlobalViewportEvent);
  }

  subscribe(flush: BlockHostFlushCallback): {
    readonly markDirty: () => void;
    readonly unsubscribe: () => void;
  } {
    const entry: SchedulerSubscriber = {
      flush,
      dirty: false,
    };
    this.subscribers.add(entry);
    this.bindGlobals();

    return {
      markDirty: () => {
        if (!this.subscribers.has(entry)) return;
        entry.dirty = true;
        this.scheduleFrame();
      },
      unsubscribe: () => {
        if (!this.subscribers.delete(entry)) return;
        if (this.subscribers.size === 0) {
          this.unbindGlobals();
        }
      },
    };
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  isGlobalListenerBound(): boolean {
    return this.globalsBound;
  }
}

export const blockHostViewportScheduler = new BlockHostViewportScheduler();
