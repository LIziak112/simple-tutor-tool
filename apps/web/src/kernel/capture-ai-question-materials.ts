import type { RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  AI_MATERIAL_MAX_COUNT,
  AI_MATERIAL_PNG_MAX_BYTES,
  AI_MATERIAL_TOTAL_MAX_BYTES,
  aiMaterialUploadReceiptDataSchema,
  type AiMaterialBatchUploadItem,
  type AiMaterialKind,
  type AiMaterialUploadReceiptData,
} from '@tutor/contract';
import { callApiData } from '@/lib/api-response';
import {
  AiCaptureError,
  type AiCaptureErrorCode,
  computeStemHeaderBandHeight,
  extractVisibleQuestionStemContext,
  type MaterialPageSliceSpec,
  type QuestionStemContext,
  type RasterPoint,
  type RasterStroke,
  renderMaterialPageSliceToPng,
} from './ai-material-png-encoder.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';

export { AiCaptureError, type AiCaptureErrorCode };

export const MAX_MATERIAL_PAGE_HEIGHT_PX = 4096;
const MIN_RASTER_HEIGHT = 400;
const MIN_TRAILING_SLICE_HEIGHT = 180;
const DEFAULT_LOGICAL_WIDTH = 1000;
const STROKE_PADDING_Y = 48;

export interface AiMaterialSelection {
  readonly annotation: boolean;
  readonly draft: boolean;
  readonly formalInk: boolean;
}

export interface CaptureAiQuestionMaterialItemsInput {
  readonly runId: string;
  readonly questionId: string;
  readonly accountId?: string | null | undefined;
  readonly selection: AiMaterialSelection;
  readonly stemContextText?: string | undefined;
  readonly onBeforeCaptureFlush?: (() => Promise<void> | void) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CaptureAiQuestionMaterialsInput extends CaptureAiQuestionMaterialItemsInput {
  readonly taskId: string;
}

interface LayerVectorSnapshot {
  readonly kind: AiMaterialKind;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly strokes: readonly RasterStroke[];
}

interface RegisteredCaptureFlushHook {
  readonly runId: string;
  readonly questionId?: string | undefined;
  readonly flush: () => Promise<void> | void;
}

const captureFlushHooks = new Set<RegisteredCaptureFlushHook>();
let externalCaptureFlushBridgeBound = false;

function ensureExternalCaptureFlushBridge(): void {
  if (externalCaptureFlushBridgeBound || typeof window === 'undefined') return;
  externalCaptureFlushBridgeBound = true;
  window.addEventListener('ownclass:ai-capture-flush', (event: Event) => {
    const detail: unknown = 'detail' in event ? (event as CustomEvent<unknown>).detail : undefined;
    const targetRunId =
      typeof detail === 'object' && detail !== null && typeof (detail as Record<string, unknown>)['runId'] === 'string'
        ? ((detail as Record<string, unknown>)['runId'] as string)
        : undefined;
    const targetQuestionId =
      typeof detail === 'object' && detail !== null && typeof (detail as Record<string, unknown>)['questionId'] === 'string'
        ? ((detail as Record<string, unknown>)['questionId'] as string)
        : undefined;
    for (const hook of [...captureFlushHooks]) {
      if (targetRunId !== undefined && hook.runId !== targetRunId) continue;
      if (
        targetQuestionId !== undefined &&
        hook.questionId !== undefined &&
        hook.questionId !== targetQuestionId
      ) {
        continue;
      }
      void hook.flush();
    }
  });
}

/**
 * 注册题面圈画 / 演算草稿 / 正式手写活动画布在 AI 截图前的显式刷盘钩子。
 * 在采集任何笔迹层前通过单一钩子总线触发并等待落盘完成（零重复 CustomEvent 双发），防止刚落笔的最后一笔丢失。
 */
export function registerAiMaterialCaptureFlushHook(
  scope: { readonly runId: string; readonly questionId?: string | undefined },
  flush: () => Promise<void> | void,
): () => void {
  ensureExternalCaptureFlushBridge();
  const entry: RegisteredCaptureFlushHook = {
    runId: scope.runId,
    questionId: scope.questionId,
    flush,
  };
  captureFlushHooks.add(entry);
  return () => {
    captureFlushHooks.delete(entry);
  };
}

async function flushActiveInkBeforeCapture(
  runId: string,
  questionId: string,
  onBeforeCaptureFlush?: (() => Promise<void> | void) | undefined,
): Promise<void> {
  try {
    if (onBeforeCaptureFlush) {
      await onBeforeCaptureFlush();
    }
    for (const hook of [...captureFlushHooks]) {
      if (hook.runId !== runId) continue;
      if (hook.questionId !== undefined && hook.questionId !== questionId) continue;
      await hook.flush();
    }
    inkDraftVault.flushSyncOnTeardown();
    await inkDraftVault.drainVaultWrites();
    await inkDraftVault.ensureHydrated();
  } catch (err) {
    if (err instanceof AiCaptureError) throw err;
    throw new AiCaptureError(
      'FLUSH_FAILED',
      '同步最新手写笔迹失败，请稍后重试。',
      { cause: err },
    );
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isFiniteNum(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function parseStrokeEntry(raw: unknown): RasterStroke | null {
  if (!isPlainObject(raw)) return null;
  if (raw['deleted'] === true) return null;
  const rawPoints = raw['points'];
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return null;
  const points: RasterPoint[] = [];
  for (const pt of rawPoints) {
    if (isPlainObject(pt) && isFiniteNum(pt['x']) && isFiniteNum(pt['y'])) {
      points.push({ x: pt['x'], y: pt['y'] });
    }
  }
  if (points.length === 0) return null;
  const rawWeight = isFiniteNum(raw['weight'])
    ? raw['weight']
    : isFiniteNum(raw['width'])
      ? raw['width']
      : 3;
  return {
    tool: raw['tool'] === 'highlighter' ? 'highlighter' : 'pen',
    color: typeof raw['color'] === 'string' && raw['color'].length > 0 ? raw['color'] : '#1f2328',
    weight: Math.max(1, Math.min(80, rawWeight)),
    points,
  };
}

function parseStrokeList(raw: unknown): RasterStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: RasterStroke[] = [];
  for (const item of raw) {
    const parsed = parseStrokeEntry(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function computeUnclampedLogicalHeight(
  strokes: readonly RasterStroke[],
  explicitHeight?: number,
): number {
  let maxBottomY = 0;
  for (const s of strokes) {
    const halfWeight = s.weight / 2;
    for (const pt of s.points) {
      const bottom = pt.y + halfWeight;
      if (bottom > maxBottomY) maxBottomY = bottom;
    }
  }
  return Math.max(
    MIN_RASTER_HEIGHT,
    isFiniteNum(explicitHeight) && explicitHeight > 0 ? Math.ceil(explicitHeight) : 0,
    Math.ceil(maxBottomY + STROKE_PADDING_Y),
  );
}

/**
 * Strictly validates that a local vault/storage scope string belongs to `runId`
 * (and `accountId` when provided), preventing cross-account or cross-run stroke leakage.
 */
function scopeMatchesRun(
  scopeStr: string,
  runId: string,
  accountId?: string | null | undefined,
): boolean {
  if (!scopeStr || !runId) return false;
  const trimmed = scopeStr.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return false;
      const principalId = typeof parsed[1] === 'string' ? parsed[1] : null;
      const scopedRunId = typeof parsed[3] === 'string' ? parsed[3] : null;
      if (scopedRunId !== runId) return false;
      if (accountId && principalId && principalId !== accountId) return false;
      return true;
    } catch {
      return false;
    }
  }
  if (trimmed === runId || trimmed === `scope:${runId}`) return true;
  const segments = trimmed.split(':');
  if (!segments.includes(runId)) return false;
  if (accountId && segments.length >= 3 && segments[0] === 'acct' && segments[1] !== accountId) {
    return false;
  }
  return true;
}

function readVaultOrLegacyEntries(
  prefix: string,
): Array<{ readonly suffix: string; readonly rawValue: string }> {
  const bySuffix = new Map<string, string>();
  for (const entry of inkDraftVault.listEntriesByPrefix(prefix)) {
    bySuffix.set(entry.suffix, entry.rawValue);
  }
  if (typeof window !== 'undefined') {
    try {
      const storage = window.localStorage;
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k || !k.startsWith(prefix)) continue;
        const suffix = k.slice(prefix.length);
        if (bySuffix.has(suffix)) continue;
        const val = storage.getItem(k);
        if (val !== null) {
          bySuffix.set(suffix, val);
        }
      }
    } catch {
      // Ignore restricted localStorage
    }
  }
  return [...bySuffix.entries()].map(([suffix, rawValue]) => ({ suffix, rawValue }));
}

async function fetchJsonSafely(
  fetchFn: typeof fetch,
  url: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      credentials: 'include',
      headers: { 'x-portal': 'student' },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function collectAnnotationLayer(
  runId: string,
  questionId: string,
  accountId: string | null | undefined,
  client: OwnClassKernelClient,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  for (const entry of readVaultOrLegacyEntries('ownclass:question-ink:v1:')) {
    try {
      const keyTuple: unknown = JSON.parse(entry.suffix);
      if (!Array.isArray(keyTuple) || keyTuple[1] !== runId || keyTuple[2] !== questionId) continue;
      if (typeof keyTuple[0] === 'string' && keyTuple[0].trim().startsWith('[')) {
        if (!scopeMatchesRun(keyTuple[0], runId, accountId)) continue;
      }
      const stored: unknown = JSON.parse(entry.rawValue);
      if (!isPlainObject(stored)) continue;
      const pendingDraft =
        isPlainObject(stored['pending']) && isPlainObject(stored['pending']['draft'])
          ? stored['pending']['draft']
          : null;
      const confirmedDraft = isPlainObject(stored['confirmed']) ? stored['confirmed'] : null;
      const activeDraft = pendingDraft ?? confirmedDraft;
      const strokes = activeDraft ? parseStrokeList(activeDraft['strokes']) : [];
      if (strokes.length > 0) {
        return {
          kind: 'annotation',
          logicalWidth: DEFAULT_LOGICAL_WIDTH,
          logicalHeight: computeUnclampedLogicalHeight(strokes),
          strokes,
        };
      }
    } catch {
      continue;
    }
  }

  const remoteRes = await client.getNodeAnnotation(runId as RunId, questionId, signal);
  if (!remoteRes.ok || !isPlainObject(remoteRes.value.draft)) return null;
  const draft = remoteRes.value.draft;

  if (isPlainObject(draft['ink']) && Array.isArray(draft['ink']['strokes'])) {
    const strokes = parseStrokeList(draft['ink']['strokes']);
    if (strokes.length === 0) return null;
    const width =
      isFiniteNum(draft['baseWidth']) && draft['baseWidth'] > 0
        ? draft['baseWidth']
        : DEFAULT_LOGICAL_WIDTH;
    const height =
      isFiniteNum(draft['baseHeight']) && draft['baseHeight'] > 0
        ? draft['baseHeight']
        : undefined;
    return {
      kind: 'annotation',
      logicalWidth: width,
      logicalHeight: computeUnclampedLogicalHeight(strokes, height),
      strokes,
    };
  }

  const strokes = parseStrokeList(
    Array.isArray(draft['strokes']) ? draft['strokes'] : draft['marks'],
  );
  if (strokes.length === 0) return null;
  return {
    kind: 'annotation',
    logicalWidth: DEFAULT_LOGICAL_WIDTH,
    logicalHeight: computeUnclampedLogicalHeight(strokes),
    strokes,
  };
}

async function collectDraftScratchLayer(
  runId: string,
  questionId: string,
  accountId: string | null | undefined,
  client: OwnClassKernelClient,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  const candidates = readVaultOrLegacyEntries('ownclass:scratchpad:v1:');
  for (const entry of candidates) {
    try {
      const keyTuple: unknown = JSON.parse(entry.suffix);
      if (!Array.isArray(keyTuple) || keyTuple[1] !== questionId) continue;
      const scopeStr = typeof keyTuple[0] === 'string' ? keyTuple[0] : '';
      if (!scopeMatchesRun(scopeStr, runId, accountId)) continue;
      const stored: unknown = JSON.parse(entry.rawValue);
      if (!isPlainObject(stored) || !isPlainObject(stored['document'])) continue;
      const doc = stored['document'];
      const ink = isPlainObject(doc['ink']) ? doc['ink'] : null;
      const strokes = ink ? parseStrokeList(ink['strokes']) : [];
      if (strokes.length === 0) continue;
      const width =
        ink && isFiniteNum(ink['width']) && ink['width'] > 0 ? ink['width'] : DEFAULT_LOGICAL_WIDTH;
      const height = isFiniteNum(doc['paperHeightLogical']) ? doc['paperHeightLogical'] : undefined;
      return {
        kind: 'draft',
        logicalWidth: width,
        logicalHeight: computeUnclampedLogicalHeight(strokes, height),
        strokes,
      };
    } catch {
      continue;
    }
  }

  const remoteRes = await client.getScratchDraft(runId as RunId, questionId, { signal });
  if (remoteRes.ok) {
    const rawDoc = remoteRes.value.document ?? remoteRes.value.rawDocument;
    if (isPlainObject(rawDoc)) {
      const ink = isPlainObject(rawDoc['ink']) ? rawDoc['ink'] : null;
      const strokes = ink ? parseStrokeList(ink['strokes']) : [];
      if (strokes.length > 0) {
        const width =
          ink && isFiniteNum(ink['width']) && ink['width'] > 0 ? ink['width'] : DEFAULT_LOGICAL_WIDTH;
        const height = isFiniteNum(rawDoc['paperHeightLogical']) ? rawDoc['paperHeightLogical'] : undefined;
        return {
          kind: 'draft',
          logicalWidth: width,
          logicalHeight: computeUnclampedLogicalHeight(strokes, height),
          strokes,
        };
      }
    }
  }
  return null;
}

async function fetchStrokesFromInkDocumentUrl(
  documentUrl: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  const artifactJson = await fetchJsonSafely(fetchFn, documentUrl, signal);
  if (
    !isPlainObject(artifactJson) ||
    artifactJson['ok'] !== true ||
    !isPlainObject(artifactJson['value'])
  ) {
    return null;
  }
  const rep = artifactJson['value']['representation'];
  if (!isPlainObject(rep)) return null;
  const strokes = parseStrokeList(rep['strokes']);
  if (strokes.length === 0) return null;
  const width =
    isFiniteNum(rep['logicalWidth']) && rep['logicalWidth'] > 0
      ? rep['logicalWidth']
      : DEFAULT_LOGICAL_WIDTH;
  const pngSize = isPlainObject(rep['pngSize']) ? rep['pngSize'] : null;
  const height = pngSize && isFiniteNum(pngSize['height']) ? pngSize['height'] : undefined;
  return {
    kind: 'formal_ink',
    logicalWidth: width,
    logicalHeight: computeUnclampedLogicalHeight(strokes, height),
    strokes,
  };
}

async function collectFormalInkLayer(
  runId: string,
  questionId: string,
  accountId: string | null | undefined,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  let frozenArtifactUrl: string | null = null;

  for (const entry of readVaultOrLegacyEntries('ownclass:formal-answer:v1:')) {
    try {
      const keyTuple: unknown = JSON.parse(entry.suffix);
      if (!Array.isArray(keyTuple) || keyTuple[1] !== 'ink' || typeof keyTuple[2] !== 'string') {
        continue;
      }
      const slotKey = keyTuple[2];
      if (slotKey !== questionId && !slotKey.startsWith(`${questionId}:`)) continue;
      const scopeStr = typeof keyTuple[0] === 'string' ? keyTuple[0] : '';
      if (!scopeMatchesRun(scopeStr, runId, accountId)) continue;

      const stored: unknown = JSON.parse(entry.rawValue);
      if (!isPlainObject(stored)) continue;

      if (
        stored['driverId'] === 'ownclass.ink' &&
        typeof stored['artifactId'] === 'string' &&
        isFiniteNum(stored['revision'])
      ) {
        frozenArtifactUrl = `/api/kernel/artifacts/ownclass.ink/${encodeURIComponent(stored['artifactId'])}/${stored['revision']}?runId=${encodeURIComponent(runId)}&nodeId=${encodeURIComponent(questionId)}`;
        continue;
      }

      const strokes = parseStrokeList(stored['strokes']);
      if (strokes.length === 0) continue;
      const width =
        isFiniteNum(stored['logicalWidth']) && stored['logicalWidth'] > 0
          ? stored['logicalWidth']
          : DEFAULT_LOGICAL_WIDTH;
      return {
        kind: 'formal_ink',
        logicalWidth: width,
        logicalHeight: computeUnclampedLogicalHeight(strokes),
        strokes,
      };
    } catch {
      continue;
    }
  }

  if (frozenArtifactUrl) {
    const fromFrozen = await fetchStrokesFromInkDocumentUrl(frozenArtifactUrl, fetchFn, signal);
    if (fromFrozen) return fromFrozen;
  }

  const ctxJson = await fetchJsonSafely(
    fetchFn,
    `/api/student/attempts/${encodeURIComponent(runId)}/context`,
    signal,
  );
  if (
    isPlainObject(ctxJson) &&
    isPlainObject(ctxJson['data']) &&
    Array.isArray(ctxJson['data']['questionFacts'])
  ) {
    for (const fact of ctxJson['data']['questionFacts']) {
      if (!isPlainObject(fact) || fact['nodeId'] !== questionId) continue;
      if (isPlainObject(fact['ink']) && typeof fact['ink']['documentUrl'] === 'string') {
        const fromSubmitted = await fetchStrokesFromInkDocumentUrl(
          fact['ink']['documentUrl'],
          fetchFn,
          signal,
        );
        if (fromSubmitted) return fromSubmitted;
      }
    }
  }
  return null;
}

function sliceSnapshotIntoPages(
  snapshot: LayerVectorSnapshot,
  stemContext: QuestionStemContext | null,
): readonly MaterialPageSliceSpec[] {
  const headerBandHeight = computeStemHeaderBandHeight(snapshot.kind, stemContext);
  const strokeYOffset = headerBandHeight;
  const totalVirtualHeight = snapshot.logicalHeight + headerBandHeight;
  const totalPages = Math.max(1, Math.ceil(totalVirtualHeight / MAX_MATERIAL_PAGE_HEIGHT_PX));

  if (totalPages > AI_MATERIAL_MAX_COUNT) {
    throw new AiCaptureError(
      'PAGE_LIMIT_EXCEEDED',
      `手写长图分页超出 ${AI_MATERIAL_MAX_COUNT} 张上限，请精简勾选图层后重试。`,
      { kind: snapshot.kind },
    );
  }

  const specs: MaterialPageSliceSpec[] = [];
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
    const sliceStartY = pageIndex * MAX_MATERIAL_PAGE_HEIGHT_PX;
    const rawRemaining = totalVirtualHeight - sliceStartY;
    const sliceHeight = Math.min(
      MAX_MATERIAL_PAGE_HEIGHT_PX,
      Math.max(pageIndex === 0 ? MIN_RASTER_HEIGHT : MIN_TRAILING_SLICE_HEIGHT, rawRemaining),
    );
    const sliceEndY = sliceStartY + sliceHeight;

    const intersectingStrokes = snapshot.strokes.filter((stroke) => {
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const pt of stroke.points) {
        const vy = pt.y + strokeYOffset;
        if (vy < minY) minY = vy;
        if (vy > maxY) maxY = vy;
      }
      const pad = stroke.weight;
      return maxY + pad >= sliceStartY && minY - pad <= sliceEndY;
    });

    specs.push({
      kind: snapshot.kind,
      pageIndex,
      totalPages,
      logicalWidth: snapshot.logicalWidth,
      sliceStartY,
      sliceHeight,
      headerBandHeight,
      strokeYOffset,
      strokes: intersectingStrokes,
      stemContext,
    });
  }
  return specs;
}

/**
 * 本地采集并离线栅格化已勾选的单题手写图层（支持 >4096px 自动按 pageIndex 0,1... 纵向分页与题干头部合成）。
 * 画布异常或超出限额时直接抛出强类型 `AiCaptureError`，绝不静默伪造 1×1 空白 PNG。
 */
export async function captureAiQuestionMaterialItems({
  runId,
  questionId,
  accountId,
  selection,
  stemContextText,
  onBeforeCaptureFlush,
  fetchImpl,
  signal,
}: CaptureAiQuestionMaterialItemsInput): Promise<readonly AiMaterialBatchUploadItem[]> {
  const fetchFn: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const sdkClient = new OwnClassKernelClient({
    baseUrl: '',
    headers: { 'x-portal': 'student' },
    fetchImpl: fetchFn,
  });
  await flushActiveInkBeforeCapture(runId, questionId, onBeforeCaptureFlush);

  const snapshots: LayerVectorSnapshot[] = [];
  if (selection.annotation) {
    const snap = await collectAnnotationLayer(runId, questionId, accountId, sdkClient, signal);
    if (snap) snapshots.push(snap);
  }
  if (selection.draft) {
    const snap = await collectDraftScratchLayer(runId, questionId, accountId, sdkClient, signal);
    if (snap) snapshots.push(snap);
  }
  if (selection.formalInk) {
    const snap = await collectFormalInkLayer(runId, questionId, accountId, fetchFn, signal);
    if (snap) snapshots.push(snap);
  }

  if (snapshots.length === 0) {
    return [];
  }

  const stemContext = extractVisibleQuestionStemContext(questionId, stemContextText);
  const allSliceSpecs: MaterialPageSliceSpec[] = [];
  for (const snap of snapshots) {
    const pages = sliceSnapshotIntoPages(snap, stemContext);
    allSliceSpecs.push(...pages);
  }

  if (allSliceSpecs.length > AI_MATERIAL_MAX_COUNT) {
    throw new AiCaptureError(
      'PAGE_LIMIT_EXCEEDED',
      `已勾选的手写材料共生成 ${allSliceSpecs.length} 页，超过单次 ${AI_MATERIAL_MAX_COUNT} 张上限，请取消部分勾选图层后重试。`,
    );
  }

  const items: AiMaterialBatchUploadItem[] = [];
  let accumulatedBytes = 0;

  for (const sliceSpec of allSliceSpecs) {
    const remainingBudget = AI_MATERIAL_TOTAL_MAX_BYTES - accumulatedBytes;
    const rasterized = renderMaterialPageSliceToPng(
      sliceSpec,
      Math.min(AI_MATERIAL_PNG_MAX_BYTES, remainingBudget),
    );
    items.push({
      kind: sliceSpec.kind,
      pageIndex: sliceSpec.pageIndex,
      pixelWidth: rasterized.pixelWidth,
      pixelHeight: rasterized.pixelHeight,
      pngBase64: rasterized.pngBase64,
    });
    accumulatedBytes += rasterized.byteSize;
  }

  return items;
}

/**
 * 显式发送 `{ items: [], finalize: true }` 释放任务材料等待态（用于学生选择「仅按纯文字继续」降级）。
 */
export async function finalizeEmptyAiQuestionMaterials(
  taskId: string,
  options?: { readonly fetchImpl?: typeof fetch | undefined; readonly signal?: AbortSignal | undefined },
): Promise<AiMaterialUploadReceiptData> {
  const fetchFn: typeof fetch = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  return callApiData(aiMaterialUploadReceiptDataSchema, () =>
    fetchFn(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/materials`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-portal': 'student',
      },
      body: JSON.stringify({ items: [], finalize: true }),
      ...(options?.signal ? { signal: options.signal } : {}),
    }),
  );
}

/**
 * 收集勾选的三层单题笔迹并离线栅格化为分页高清纸底 PNG，发起单次原子上传：
 * `POST /api/student/ai/tasks/:taskId/materials`（`{ items, finalize: true }`）。
 */
export async function captureAndUploadAiQuestionMaterials({
  runId,
  questionId,
  accountId,
  taskId,
  selection,
  stemContextText,
  onBeforeCaptureFlush,
  fetchImpl,
  signal,
}: CaptureAiQuestionMaterialsInput): Promise<AiMaterialUploadReceiptData> {
  const fetchFn: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const items = await captureAiQuestionMaterialItems({
    runId,
    questionId,
    accountId,
    selection,
    stemContextText,
    onBeforeCaptureFlush,
    fetchImpl: fetchFn,
    signal,
  });

  return callApiData(aiMaterialUploadReceiptDataSchema, () =>
    fetchFn(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/materials`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-portal': 'student',
      },
      body: JSON.stringify({ items, finalize: true }),
      ...(signal ? { signal } : {}),
    }),
  );
}
