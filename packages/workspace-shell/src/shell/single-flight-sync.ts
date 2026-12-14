/**
 * Pure Plane 3 single-flight execution, coalesced debounce/max-wait scheduling,
 * and bounded exponential-backoff retry primitives.
 *
 * Zero DOM, zero React, zero contract/transport dependencies (`gate:purity` & `gate:deps` safe).
 */

export const DEFAULT_SINGLE_FLIGHT_RETRY_BASE_MS = 1_000;
export const DEFAULT_SINGLE_FLIGHT_RETRY_MAX_MS = 30_000;

export interface ExponentialBackoffOptions {
  readonly baseMs?: number | undefined;
  readonly maxMs?: number | undefined;
}

export function computeExponentialBackoffMs(
  attemptIndex: number,
  options?: ExponentialBackoffOptions,
): number {
  const rawBase = options?.baseMs ?? DEFAULT_SINGLE_FLIGHT_RETRY_BASE_MS;
  const rawMax = options?.maxMs ?? DEFAULT_SINGLE_FLIGHT_RETRY_MAX_MS;
  const baseMs = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : DEFAULT_SINGLE_FLIGHT_RETRY_BASE_MS;
  const maxMs = Number.isFinite(rawMax) && rawMax >= baseMs ? rawMax : Math.max(baseMs, DEFAULT_SINGLE_FLIGHT_RETRY_MAX_MS);
  const safeExponent = Math.min(30, Math.max(0, Math.trunc(attemptIndex)));
  return Math.min(maxMs, baseMs * 2 ** safeExponent);
}

/**
 * Per-key single-flight promise serializer:
 * guarantees at most one async operation runs concurrently for any given `key`,
 * chaining subsequent operations in FIFO order without failing downstream callers
 * when an earlier flight rejects.
 */
export class SingleFlightKeyedRunner {
  private readonly inFlightByKey = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.inFlightByKey.get(key);
    const current = previous ? previous.catch(() => undefined).then(task) : task();
    const tracked = current.finally(() => {
      if (this.inFlightByKey.get(key) === tracked) {
        this.inFlightByKey.delete(key);
      }
    });
    this.inFlightByKey.set(key, tracked);
    return current;
  }

  hasInFlight(key: string): boolean {
    return this.inFlightByKey.has(key);
  }

  async waitForInFlight(key: string): Promise<void> {
    while (this.inFlightByKey.has(key)) {
      await this.inFlightByKey.get(key)?.catch(() => undefined);
    }
  }

  clear(): void {
    this.inFlightByKey.clear();
  }
}

export interface CoalescingSingleFlightSlotOptions {
  readonly execute: () => Promise<void>;
  readonly baseRetryMs?: number | undefined;
  readonly maxRetryMs?: number | undefined;
}

export interface ScheduleSingleFlightOptions {
  readonly debounceMs?: number | undefined;
  readonly maxWaitMs?: number | undefined;
}

/**
 * Per-resource coalescing single-flight scheduler with debounce, max-wait ceiling,
 * and exponential backoff retry timer management.
 */
export class CoalescingSingleFlightSlot {
  private readonly executeFn: () => Promise<void>;
  private readonly baseRetryMs: number;
  private readonly maxRetryMs: number;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private activeFlight: Promise<void> | null = null;
  private rerunRequested = false;
  private retryAttempt = 0;
  private disposed = false;

  constructor(options: CoalescingSingleFlightSlotOptions) {
    this.executeFn = options.execute;
    this.baseRetryMs = options.baseRetryMs ?? DEFAULT_SINGLE_FLIGHT_RETRY_BASE_MS;
    this.maxRetryMs = options.maxRetryMs ?? DEFAULT_SINGLE_FLIGHT_RETRY_MAX_MS;
  }

  isRunning(): boolean {
    return this.activeFlight !== null;
  }

  getRetryAttempt(): number {
    return this.retryAttempt;
  }

  resetRetry(): void {
    this.retryAttempt = 0;
    this.clearRetryTimer();
  }

  clearDebounceTimers(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.maxWaitTimer !== undefined) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = undefined;
    }
  }

  clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  cancelTimers(): void {
    this.clearDebounceTimers();
    this.clearRetryTimer();
  }

  schedule(options?: ScheduleSingleFlightOptions): void {
    if (this.disposed) return;
    this.clearRetryTimer();
    const debounceMs = options?.debounceMs ?? 0;
    const maxWaitMs = options?.maxWaitMs;
    if (debounceMs <= 0) {
      void this.flushNow();
      return;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.clearDebounceTimers();
      void this.flushNow();
    }, debounceMs);
    if (maxWaitMs !== undefined && maxWaitMs > debounceMs && this.maxWaitTimer === undefined) {
      this.maxWaitTimer = setTimeout(() => {
        this.maxWaitTimer = undefined;
        this.clearDebounceTimers();
        void this.flushNow();
      }, maxWaitMs);
    }
  }

  scheduleRetry(onFire?: () => void): number {
    if (this.disposed) return 0;
    const delayMs = computeExponentialBackoffMs(this.retryAttempt, {
      baseMs: this.baseRetryMs,
      maxMs: this.maxRetryMs,
    });
    this.retryAttempt += 1;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.disposed) return;
      if (onFire) onFire();
      else void this.flushNow();
    }, delayMs);
    return delayMs;
  }

  flushNow(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.cancelTimers();
    if (this.activeFlight) {
      this.rerunRequested = true;
      return this.activeFlight;
    }
    const loop = (async () => {
      do {
        this.rerunRequested = false;
        await this.executeFn();
      } while (this.rerunRequested && !this.disposed);
    })().finally(() => {
      this.activeFlight = null;
    });
    this.activeFlight = loop;
    return loop;
  }

  dispose(): void {
    this.disposed = true;
    this.rerunRequested = false;
    this.cancelTimers();
  }
}
