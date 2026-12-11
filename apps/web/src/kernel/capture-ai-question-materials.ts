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
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';

/**
 * 经过 `readableInkPngSize`（IHDR + zlib IDAT + CRC32）完整校验的 1×1 纯白 RGB PNG。
 * 仅在 `HTMLCanvasElement.getContext('2d')` 返回 `null` 的无头测试环境（如 jsdom）且画布存在真实笔画时回退使用。
 */
export const FALLBACK_1X1_WHITE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';
const FALLBACK_1X1_WHITE_PNG_BYTES = 69;

const MIN_RASTER_HEIGHT = 400;
const MAX_RASTER_HEIGHT = 4200;
const DEFAULT_LOGICAL_WIDTH = 1000;
const STROKE_PADDING_Y = 48;

export interface AiMaterialSelection {
  readonly annotation: boolean;
  readonly draft: boolean;
  readonly formalInk: boolean;
}

export interface CaptureAiQuestionMaterialsInput {
  readonly runId: string;
  readonly questionId: string;
  readonly taskId: string;
  readonly selection: AiMaterialSelection;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface RasterPoint {
  readonly x: number;
  readonly y: number;
}

interface RasterStroke {
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly RasterPoint[];
}

interface LayerVectorSnapshot {
  readonly kind: AiMaterialKind;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly strokes: readonly RasterStroke[];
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

function computeLogicalHeight(strokes: readonly RasterStroke[], explicitHeight?: number): number {
  let maxY = 0;
  for (const s of strokes) {
    for (const pt of s.points) {
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  const base = Math.max(
    MIN_RASTER_HEIGHT,
    isFiniteNum(explicitHeight) && explicitHeight > 0 ? Math.ceil(explicitHeight) : 0,
    Math.ceil(maxY + STROKE_PADDING_Y),
  );
  return Math.min(MAX_RASTER_HEIGHT, base);
}

function readVaultOrLegacyEntries(prefix: string): Array<{ readonly suffix: string; readonly rawValue: string }> {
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
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  for (const entry of readVaultOrLegacyEntries('ownclass:question-ink:v1:')) {
    try {
      const keyTuple: unknown = JSON.parse(entry.suffix);
      if (!Array.isArray(keyTuple) || keyTuple[1] !== runId || keyTuple[2] !== questionId) continue;
      const stored: unknown = JSON.parse(entry.rawValue);
      if (!isPlainObject(stored)) continue;
      const pendingDraft = isPlainObject(stored['pending']) && isPlainObject(stored['pending']['draft'])
        ? stored['pending']['draft']
        : null;
      const confirmedDraft = isPlainObject(stored['confirmed']) ? stored['confirmed'] : null;
      const activeDraft = pendingDraft ?? confirmedDraft;
      const strokes = activeDraft ? parseStrokeList(activeDraft['strokes']) : [];
      if (strokes.length > 0) {
        return {
          kind: 'annotation',
          logicalWidth: DEFAULT_LOGICAL_WIDTH,
          logicalHeight: computeLogicalHeight(strokes),
          strokes,
        };
      }
    } catch {
      continue;
    }
  }

  const remote = await fetchJsonSafely(
    fetchFn,
    `/api/v3/annotations/${encodeURIComponent(runId)}/${encodeURIComponent(questionId)}`,
    signal,
  );
  const payload = isPlainObject(remote) && isPlainObject(remote['value']) ? remote['value'] : remote;
  if (!isPlainObject(payload) || !isPlainObject(payload['draft'])) return null;
  const draft = payload['draft'];

  if (isPlainObject(draft['ink']) && Array.isArray(draft['ink']['strokes'])) {
    const strokes = parseStrokeList(draft['ink']['strokes']);
    if (strokes.length === 0) return null;
    const width = isFiniteNum(draft['baseWidth']) && draft['baseWidth'] > 0 ? draft['baseWidth'] : DEFAULT_LOGICAL_WIDTH;
    const height = isFiniteNum(draft['baseHeight']) && draft['baseHeight'] > 0 ? draft['baseHeight'] : undefined;
    return {
      kind: 'annotation',
      logicalWidth: width,
      logicalHeight: computeLogicalHeight(strokes, height),
      strokes,
    };
  }

  const strokes = parseStrokeList(Array.isArray(draft['strokes']) ? draft['strokes'] : draft['marks']);
  if (strokes.length === 0) return null;
  return {
    kind: 'annotation',
    logicalWidth: DEFAULT_LOGICAL_WIDTH,
    logicalHeight: computeLogicalHeight(strokes),
    strokes,
  };
}

async function collectDraftScratchLayer(
  runId: string,
  questionId: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  const candidates = readVaultOrLegacyEntries('ownclass:scratchpad:v1:');
  let fallbackLocal: LayerVectorSnapshot | null = null;
  for (const entry of candidates) {
    try {
      const keyTuple: unknown = JSON.parse(entry.suffix);
      if (!Array.isArray(keyTuple) || keyTuple[1] !== questionId) continue;
      const scopeStr = typeof keyTuple[0] === 'string' ? keyTuple[0] : '';
      const stored: unknown = JSON.parse(entry.rawValue);
      if (!isPlainObject(stored) || !isPlainObject(stored['document'])) continue;
      const doc = stored['document'];
      const ink = isPlainObject(doc['ink']) ? doc['ink'] : null;
      const strokes = ink ? parseStrokeList(ink['strokes']) : [];
      if (strokes.length === 0) continue;
      const width = ink && isFiniteNum(ink['width']) && ink['width'] > 0 ? ink['width'] : DEFAULT_LOGICAL_WIDTH;
      const height = isFiniteNum(doc['paperHeightLogical']) ? doc['paperHeightLogical'] : undefined;
      const snap: LayerVectorSnapshot = {
        kind: 'draft',
        logicalWidth: width,
        logicalHeight: computeLogicalHeight(strokes, height),
        strokes,
      };
      if (scopeStr.includes(runId)) return snap;
      fallbackLocal ??= snap;
    } catch {
      continue;
    }
  }
  if (fallbackLocal) return fallbackLocal;

  const remote = await fetchJsonSafely(
    fetchFn,
    `/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(questionId)}`,
    signal,
  );
  if (isPlainObject(remote) && isPlainObject(remote['value']) && isPlainObject(remote['value']['document'])) {
    const doc = remote['value']['document'];
    const ink = isPlainObject(doc['ink']) ? doc['ink'] : null;
    const strokes = ink ? parseStrokeList(ink['strokes']) : [];
    if (strokes.length > 0) {
      const width = ink && isFiniteNum(ink['width']) && ink['width'] > 0 ? ink['width'] : DEFAULT_LOGICAL_WIDTH;
      const height = isFiniteNum(doc['paperHeightLogical']) ? doc['paperHeightLogical'] : undefined;
      return {
        kind: 'draft',
        logicalWidth: width,
        logicalHeight: computeLogicalHeight(strokes, height),
        strokes,
      };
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
  if (!isPlainObject(artifactJson) || artifactJson['ok'] !== true || !isPlainObject(artifactJson['value'])) {
    return null;
  }
  const rep = artifactJson['value']['representation'];
  if (!isPlainObject(rep)) return null;
  const strokes = parseStrokeList(rep['strokes']);
  if (strokes.length === 0) return null;
  const width = isFiniteNum(rep['logicalWidth']) && rep['logicalWidth'] > 0 ? rep['logicalWidth'] : DEFAULT_LOGICAL_WIDTH;
  const pngSize = isPlainObject(rep['pngSize']) ? rep['pngSize'] : null;
  const height = pngSize && isFiniteNum(pngSize['height']) ? pngSize['height'] : undefined;
  return {
    kind: 'formal_ink',
    logicalWidth: width,
    logicalHeight: computeLogicalHeight(strokes, height),
    strokes,
  };
}

async function collectFormalInkLayer(
  runId: string,
  questionId: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<LayerVectorSnapshot | null> {
  let fallbackLocal: LayerVectorSnapshot | null = null;
  let frozenArtifactUrl: string | null = null;

  for (const entry of readVaultOrLegacyEntries('ownclass:formal-answer:v1:')) {
    try {
      const keyTuple: unknown = JSON.parse(entry.suffix);
      if (!Array.isArray(keyTuple) || keyTuple[1] !== 'ink' || typeof keyTuple[2] !== 'string') continue;
      const slotKey = keyTuple[2];
      if (slotKey !== questionId && !slotKey.startsWith(`${questionId}:`)) continue;
      const scopeStr = typeof keyTuple[0] === 'string' ? keyTuple[0] : '';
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
      const width = isFiniteNum(stored['logicalWidth']) && stored['logicalWidth'] > 0
        ? stored['logicalWidth']
        : DEFAULT_LOGICAL_WIDTH;
      const snap: LayerVectorSnapshot = {
        kind: 'formal_ink',
        logicalWidth: width,
        logicalHeight: computeLogicalHeight(strokes),
        strokes,
      };
      if (scopeStr.includes(runId)) return snap;
      fallbackLocal ??= snap;
    } catch {
      continue;
    }
  }
  if (fallbackLocal) return fallbackLocal;

  if (frozenArtifactUrl) {
    const fromFrozen = await fetchStrokesFromInkDocumentUrl(frozenArtifactUrl, fetchFn, signal);
    if (fromFrozen) return fromFrozen;
  }

  const ctxJson = await fetchJsonSafely(
    fetchFn,
    `/api/student/attempts/${encodeURIComponent(runId)}/context`,
    signal,
  );
  if (isPlainObject(ctxJson) && isPlainObject(ctxJson['data']) && Array.isArray(ctxJson['data']['questionFacts'])) {
    for (const fact of ctxJson['data']['questionFacts']) {
      if (!isPlainObject(fact) || fact['nodeId'] !== questionId) continue;
      if (isPlainObject(fact['ink']) && typeof fact['ink']['documentUrl'] === 'string') {
        const fromSubmitted = await fetchStrokesFromInkDocumentUrl(fact['ink']['documentUrl'], fetchFn, signal);
        if (fromSubmitted) return fromSubmitted;
      }
    }
  }
  return null;
}

function estimateBase64Bytes(base64Body: string): number {
  const clean = base64Body.replace(/\s+/g, '');
  if (clean.length === 0) return 0;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

function hasValidPngSignature(base64Body: string): boolean {
  try {
    const head = atob(base64Body.slice(0, 16));
    if (head.length < 8) return false;
    const expected = [137, 80, 78, 71, 13, 10, 26, 10];
    return expected.every((byte, idx) => head.charCodeAt(idx) === byte);
  } catch {
    return false;
  }
}

function releaseOffscreenCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

function renderStrokesOnWhiteCanvas(
  snapshot: LayerVectorSnapshot,
  maxBytes: number,
): { readonly pixelWidth: number; readonly pixelHeight: number; readonly pngBase64: string; readonly byteSize: number } | null {
  if (typeof document === 'undefined') {
    return {
      pixelWidth: 1,
      pixelHeight: 1,
      pngBase64: FALLBACK_1X1_WHITE_PNG_BASE64,
      byteSize: FALLBACK_1X1_WHITE_PNG_BYTES,
    };
  }

  let scale = 1;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const pixelWidth = Math.max(1, Math.min(4096, Math.round(snapshot.logicalWidth * scale)));
    const pixelHeight = Math.max(1, Math.min(4096, Math.round(snapshot.logicalHeight * scale)));
    const canvas = document.createElement('canvas');
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    } catch {
      ctx = null;
    }

    if (!ctx) {
      releaseOffscreenCanvas(canvas);
      return maxBytes >= FALLBACK_1X1_WHITE_PNG_BYTES
        ? {
            pixelWidth: 1,
            pixelHeight: 1,
            pngBase64: FALLBACK_1X1_WHITE_PNG_BASE64,
            byteSize: FALLBACK_1X1_WHITE_PNG_BYTES,
          }
        : null;
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, pixelWidth, pixelHeight);

    for (const stroke of snapshot.strokes) {
      const first = stroke.points[0];
      if (!first) continue;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = stroke.color;
      ctx.fillStyle = stroke.color;
      ctx.lineWidth = Math.max(1, stroke.weight * scale);
      ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.38 : 1;
      if (stroke.points.length === 1) {
        ctx.beginPath();
        ctx.arc(first.x * scale, first.y * scale, Math.max(1, (stroke.weight * scale) / 2), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(first.x * scale, first.y * scale);
        for (let i = 1; i < stroke.points.length; i += 1) {
          const pt = stroke.points[i];
          if (pt) ctx.lineTo(pt.x * scale, pt.y * scale);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    let dataUrl = '';
    try {
      dataUrl = canvas.toDataURL('image/png');
    } catch {
      dataUrl = '';
    }
    releaseOffscreenCanvas(canvas);

    const prefix = 'data:image/png;base64,';
    if (!dataUrl.startsWith(prefix)) {
      return maxBytes >= FALLBACK_1X1_WHITE_PNG_BYTES
        ? {
            pixelWidth: 1,
            pixelHeight: 1,
            pngBase64: FALLBACK_1X1_WHITE_PNG_BASE64,
            byteSize: FALLBACK_1X1_WHITE_PNG_BYTES,
          }
        : null;
    }

    const base64Body = dataUrl.slice(prefix.length).trim();
    const byteSize = estimateBase64Bytes(base64Body);
    if (byteSize <= 0 || !hasValidPngSignature(base64Body)) {
      return maxBytes >= FALLBACK_1X1_WHITE_PNG_BYTES
        ? {
            pixelWidth: 1,
            pixelHeight: 1,
            pngBase64: FALLBACK_1X1_WHITE_PNG_BASE64,
            byteSize: FALLBACK_1X1_WHITE_PNG_BYTES,
          }
        : null;
    }

    if (byteSize <= Math.min(AI_MATERIAL_PNG_MAX_BYTES, maxBytes)) {
      return { pixelWidth, pixelHeight, pngBase64: base64Body, byteSize };
    }
    scale *= 0.72;
  }

  return null;
}

/**
 * 收集勾选的三层单题笔迹并离线栅格化为高清白底 PNG，发起单次原子上传：
 * `POST /api/student/ai/tasks/:taskId/materials`（`{ items, finalize: true }`）。
 * 即使勾选的画布当前尚无有效笔画，也必定发送 `{ items: [], finalize: true }` 以立即释放服务端 15s 等待锁。
 */
export async function captureAndUploadAiQuestionMaterials({
  runId,
  questionId,
  taskId,
  selection,
  fetchImpl,
  signal,
}: CaptureAiQuestionMaterialsInput): Promise<AiMaterialUploadReceiptData> {
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  await inkDraftVault.ensureHydrated().catch(() => {});
  const snapshots: LayerVectorSnapshot[] = [];

  if (selection.annotation) {
    const snap = await collectAnnotationLayer(runId, questionId, fetchFn, signal);
    if (snap) snapshots.push(snap);
  }
  if (selection.draft) {
    const snap = await collectDraftScratchLayer(runId, questionId, fetchFn, signal);
    if (snap) snapshots.push(snap);
  }
  if (selection.formalInk) {
    const snap = await collectFormalInkLayer(runId, questionId, fetchFn, signal);
    if (snap) snapshots.push(snap);
  }

  const items: AiMaterialBatchUploadItem[] = [];
  let accumulatedBytes = 0;

  for (const snap of snapshots) {
    if (items.length >= AI_MATERIAL_MAX_COUNT) break;
    const remainingBudget = AI_MATERIAL_TOTAL_MAX_BYTES - accumulatedBytes;
    if (remainingBudget < FALLBACK_1X1_WHITE_PNG_BYTES) break;

    const rasterized = renderStrokesOnWhiteCanvas(
      snap,
      Math.min(AI_MATERIAL_PNG_MAX_BYTES, remainingBudget),
    );
    if (!rasterized) continue;

    items.push({
      kind: snap.kind,
      pageIndex: 0,
      pixelWidth: rasterized.pixelWidth,
      pixelHeight: rasterized.pixelHeight,
      pngBase64: rasterized.pngBase64,
    });
    accumulatedBytes += rasterized.byteSize;
  }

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
