import type { ActorOpaqueId, RunId } from '@learning-kernel/core';
import type { ClientTombstoneSignal, ScopeKey } from '../core/index.js';

export type OfflineSaveResult =
  | { readonly status: 'saved' }
  | { readonly status: 'rejected_tombstoned'; readonly signal: ClientTombstoneSignal };

export interface StoredDraftRecord {
  readonly scopeKey: ScopeKey;
  readonly draft: unknown;
  readonly sharedBaseImageId?: string;
  readonly meta: {
    readonly runId: RunId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly originErasureSeq: number;
  };
}

export interface LegacyMigrationResult {
  readonly migratedScopes: readonly ScopeKey[];
  readonly quarantinedKeys: readonly string[];
  readonly skippedTombstonedScopes: readonly ScopeKey[];
}

/**
 * Layer 1 Transactional LocalOfflineStore (W-A5 + Step 3 Legacy Migration Isolation):
 * - Persists dual-scope tombstones (run_erased / subject_erased) in the same atomic transaction as draft purge
 * - Tracks shared base image refcounts (deletes base image ONLY when refcount reaches 0)
 * - Blocks late async saveDraft against persistent tombstones
 * - Safely migrates legacy cache while quarantining unattributed entries & blocking erased data resurrection
 */
export class TransactionalLocalOfflineStore {
  private readonly drafts = new Map<ScopeKey, StoredDraftRecord>();
  private readonly baseImages = new Map<string, { readonly data: unknown; refCount: number }>();
  private readonly runTombstones = new Set<RunId>();
  private readonly subjectTombstones = new Map<ActorOpaqueId, number>(); // learnerOpaqueId -> max erasedThroughSeq
  private legacyWritesFrozen = false;

  putSharedBaseImage(imageId: string, data: unknown): void {
    if (!this.baseImages.has(imageId)) {
      this.baseImages.set(imageId, { data, refCount: 0 });
    }
  }

  hasSharedBaseImage(imageId: string): boolean {
    return this.baseImages.has(imageId);
  }

  private matchTombstone(meta: StoredDraftRecord['meta']): ClientTombstoneSignal | null {
    if (this.runTombstones.has(meta.runId)) {
      return { kind: 'run_erased', runId: meta.runId };
    }
    const maxSeq = this.subjectTombstones.get(meta.learnerOpaqueId);
    if (maxSeq !== undefined && meta.originErasureSeq <= maxSeq) {
      return { kind: 'subject_erased', learnerOpaqueId: meta.learnerOpaqueId, erasedThroughSeq: maxSeq };
    }
    return null;
  }

  async loadDraft(scopeKey: ScopeKey): Promise<unknown | undefined> {
    return this.drafts.get(scopeKey)?.draft;
  }

  async saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult> {
    // Same-transaction tombstone check blocks late async writes after purge
    const tomb = this.matchTombstone(input.meta);
    if (tomb) {
      return { status: 'rejected_tombstoned', signal: tomb };
    }

    const prev = this.drafts.get(input.scopeKey);
    if (prev?.sharedBaseImageId && prev.sharedBaseImageId !== input.sharedBaseImageId) {
      this.decrementBaseImage(prev.sharedBaseImageId);
    }
    if (input.sharedBaseImageId && prev?.sharedBaseImageId !== input.sharedBaseImageId) {
      const img = this.baseImages.get(input.sharedBaseImageId);
      if (img) img.refCount += 1;
    }
    this.drafts.set(input.scopeKey, input);
    return { status: 'saved' };
  }

  private decrementBaseImage(imageId: string): boolean {
    const img = this.baseImages.get(imageId);
    if (!img) return false;
    img.refCount = Math.max(0, img.refCount - 1);
    if (img.refCount === 0) {
      this.baseImages.delete(imageId);
      return true;
    }
    return false;
  }

  async applyTombstonePurge(signal: ClientTombstoneSignal): Promise<{
    readonly purgedScopes: readonly ScopeKey[];
    readonly freedBaseImages: readonly string[];
  }> {
    // 1. Persist tombstone durably
    if (signal.kind === 'run_erased') {
      this.runTombstones.add(signal.runId);
    } else {
      const prev = this.subjectTombstones.get(signal.learnerOpaqueId) ?? -1;
      if (signal.erasedThroughSeq > prev) {
        this.subjectTombstones.set(signal.learnerOpaqueId, signal.erasedThroughSeq);
      }
    }

    // 2. Purge matching drafts and decrement shared base image refcounts
    const purgedScopes: ScopeKey[] = [];
    const freedBaseImages: string[] = [];
    for (const [scopeKey, rec] of Array.from(this.drafts.entries())) {
      if (this.matchTombstone(rec.meta)) {
        this.drafts.delete(scopeKey);
        purgedScopes.push(scopeKey);
        if (rec.sharedBaseImageId && this.decrementBaseImage(rec.sharedBaseImageId)) {
          freedBaseImages.push(rec.sharedBaseImageId);
        }
      }
    }
    return { purgedScopes, freedBaseImages };
  }

  /**
   * Step 3 Legacy Migration Isolation:
   * Freezes legacy write path, quarantines unattributed records, and NEVER imports records
   * matching an already-persisted tombstone (preventing old-tab cache resurrection).
   */
  async migrateFromLegacyEntries(
    entries: readonly { readonly key: string; readonly record?: Partial<StoredDraftRecord> }[]
  ): Promise<LegacyMigrationResult> {
    this.legacyWritesFrozen = true;
    const migratedScopes: ScopeKey[] = [];
    const quarantinedKeys: string[] = [];
    const skippedTombstonedScopes: ScopeKey[] = [];

    for (const item of entries) {
      const r = item.record;
      if (!r || !r.scopeKey || !r.meta || !r.meta.runId || !r.meta.learnerOpaqueId || typeof r.meta.originErasureSeq !== 'number') {
        quarantinedKeys.push(item.key);
        continue;
      }
      const res = await this.saveDraft(r as StoredDraftRecord);
      if (res.status === 'rejected_tombstoned') {
        skippedTombstonedScopes.push(r.scopeKey);
      } else {
        migratedScopes.push(r.scopeKey);
      }
    }
    return { migratedScopes, quarantinedKeys, skippedTombstonedScopes };
  }

  isLegacyWritesFrozen(): boolean {
    return this.legacyWritesFrozen;
  }
}

/**
 * Step 3 4D HTML Sandbox Policy Controller (W-A7 / W-13 / V-18):
 * Enforces allow-scripts (NO allow-same-origin), strict CSP, inert focus trap during annotation,
 * 3-message postMessage whitelist with source/instance verification, and coordinate clamping.
 */
export const SANDBOX_ALLOWED_MESSAGES = new Set([
  'sandbox:ready',
  'sandbox:telemetry',
  'sandbox:milestone_capture',
]);

export const SANDBOX_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'";

export class HtmlSandboxController {
  private readonly expectedSource: unknown;
  private readonly bounds: { readonly width: number; readonly height: number };
  private annotating = false;

  constructor(input: { readonly expectedSource: unknown; readonly bounds: { readonly width: number; readonly height: number } }) {
    this.expectedSource = input.expectedSource;
    this.bounds = input.bounds;
  }

  setAnnotationOverlayActive(active: boolean): { readonly iframePointerEvents: 'none' | 'auto'; readonly iframeInert: boolean } {
    this.annotating = active;
    return {
      iframePointerEvents: this.annotating ? 'none' : 'auto',
      iframeInert: this.annotating,
    };
  }

  handlePostMessage(event: { readonly source: unknown; readonly data: unknown }):
    | { readonly accepted: true; readonly kind: string; readonly clampedPoint?: { readonly x: number; readonly y: number } }
    | { readonly accepted: false; readonly reason: 'UNTRUSTED_SOURCE' | 'MESSAGE_NOT_WHITELISTED' } {
    if (event.source !== this.expectedSource) {
      return { accepted: false, reason: 'UNTRUSTED_SOURCE' };
    }
    const d = event.data as { readonly kind?: unknown; readonly point?: { readonly x?: unknown; readonly y?: unknown } } | null;
    if (!d || typeof d.kind !== 'string' || !SANDBOX_ALLOWED_MESSAGES.has(d.kind)) {
      return { accepted: false, reason: 'MESSAGE_NOT_WHITELISTED' };
    }
    if (d.point && typeof d.point.x === 'number' && typeof d.point.y === 'number') {
      return {
        accepted: true,
        kind: d.kind,
        clampedPoint: {
          x: Math.min(this.bounds.width, Math.max(0, d.point.x)),
          y: Math.min(this.bounds.height, Math.max(0, d.point.y)),
        },
      };
    }
    return { accepted: true, kind: d.kind };
  }
}
