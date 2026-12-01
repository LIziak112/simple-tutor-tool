/**
 * Migrated Plane 3A Question Annotation Panel (Backed by Independent `annotation.db` CAS)
 *
 * - Physically isolated from Plane 1 grading deliveries (no longer calls `freezeArtifact`).
 * - Uses `/api/v3/annotations/:runId/:nodeId` via `OwnClassKernelClient.getNodeAnnotation` / `saveNodeAnnotation`.
 * - Enforces bounded idempotency window (`mutationId`) + optimistic concurrency (`expectedRevision`).
 */
import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { useEffect, useState } from 'react';

export interface AnnotationMark {
  readonly id: string;
  readonly kind: 'highlight' | 'callout' | 'underline';
  readonly range: readonly [number, number];
  readonly note?: string;
}

export interface KernelAnnotationPanelProps {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly client: OwnClassKernelClient;
  readonly readOnly: boolean;
  readonly onClose: () => void;
}

const MARK_KIND_LABELS: Readonly<Record<AnnotationMark['kind'], string>> = {
  highlight: '荧光标记',
  callout: '重点批注',
  underline: '下划线',
};

function isValidMark(raw: unknown): raw is AnnotationMark {
  if (typeof raw !== 'object' || raw === null) return false;
  const m = raw as Record<string, unknown>;
  const range = m['range'];
  return (
    typeof m['id'] === 'string' &&
    (m['kind'] === 'highlight' ||
      m['kind'] === 'callout' ||
      m['kind'] === 'underline') &&
    Array.isArray(range) &&
    range.length === 2 &&
    typeof range[0] === 'number' &&
    typeof range[1] === 'number' &&
    (m['note'] === undefined || typeof m['note'] === 'string')
  );
}

function isAnnotationDraft(
  raw: unknown
): raw is { readonly marks: readonly AnnotationMark[] } {
  if (typeof raw !== 'object' || raw === null) return false;
  const marks = (raw as { marks?: unknown }).marks;
  return Array.isArray(marks) && marks.every(isValidMark);
}

function makeMutationId(nodeId: string): string {
  const suffix =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return `ann_${nodeId}_${suffix}`;
}

export function KernelAnnotationPanel({
  runId,
  nodeId,
  client,
  readOnly,
  onClose,
}: KernelAnnotationPanelProps) {
  const [marks, setMarks] = useState<readonly AnnotationMark[]>([]);
  const [noteText, setNoteText] = useState('');
  const [revision, setRevision] = useState<number>(0);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Hydrate latest revision from independent `annotation.db`
  useEffect(() => {
    setMarks([]);
    setRevision(0);
    setStatusMsg(null);
    const ac = new AbortController();
    void (async () => {
      const res = await client.getNodeAnnotation(runId, nodeId, ac.signal);
      if (ac.signal.aborted) return;
      if (res.ok) {
        setRevision(res.value.revision);
        if (isAnnotationDraft(res.value.draft)) {
          setMarks(res.value.draft.marks);
        }
      }
    })();
    return () => ac.abort();
  }, [client, nodeId, runId]);

  const handleAddMark = async () => {
    const trimmed = noteText.trim();
    if (!trimmed || saving || readOnly) return;
    setSaving(true);
    setStatusMsg(null);
    const nextMarks: readonly AnnotationMark[] = [
      ...marks,
      {
        id: `m_${marks.length + 1}_${Date.now()}`,
        kind: 'callout',
        range: [0, trimmed.length],
        note: trimmed,
      },
    ];
    try {
      const res = await client.saveNodeAnnotation({
        runId,
        nodeId,
        expectedRevision: revision,
        mutationId: makeMutationId(nodeId),
        payloadSchemaVersion: 1,
        draft: { anchorTargetId: nodeId, marks: nextMarks },
      });
      if (res.ok && res.value.status === 'saved') {
        setMarks(nextMarks);
        setRevision(res.value.newRevision);
        setNoteText('');
        setStatusMsg('题干批注已保存');
      } else if (res.ok && res.value.status === 'revision_conflict') {
        setStatusMsg('批注已在其他窗口更新，请刷新后重试。');
      } else if (res.ok && res.value.status === 'idempotency_conflict') {
        setStatusMsg('批注正在同步，请稍后重试。');
      } else if (!res.ok) {
        setStatusMsg(`保存失败：${res.error.message}`);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-2 space-y-2.5 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--status-warning-fg)]">
          题干批注记录{marks.length > 0 ? `（${marks.length}）` : ''}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="min-h-8 max-md:min-h-11 rounded-md px-2 text-xs text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
        >
          收起
        </button>
      </div>

      {marks.length > 0 ? (
        <ul className="space-y-1.5">
          {marks.map((m) => (
            <li
              key={m.id}
              className="rounded-lg border border-[var(--border-hairline)] bg-card px-2.5 py-1.5 text-foreground"
            >
              <span className="mr-1.5 font-medium text-[var(--status-warning-fg)]">
                [{MARK_KIND_LABELS[m.kind] ?? m.kind}]
              </span>
              {m.note ?? ''}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">
          记录本题关键已知条件或易错陷阱，仅自己可见。
        </p>
      )}

      {!readOnly ? (
        <div className="flex gap-2">
          <input
            type="text"
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            placeholder="记下题干关键条件或审题提醒…"
            className="min-h-9 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
          />
          <button
            type="button"
            disabled={saving || noteText.trim().length === 0}
            onClick={() => void handleAddMark()}
            className="min-h-9 shrink-0 rounded-lg bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-2xs disabled:opacity-50"
          >
            {saving ? '保存中…' : '保存批注'}
          </button>
        </div>
      ) : null}

      {statusMsg ? (
        <div className="text-[11px] text-[var(--status-warning-fg)]">
          {statusMsg}
        </div>
      ) : null}
    </div>
  );
}
