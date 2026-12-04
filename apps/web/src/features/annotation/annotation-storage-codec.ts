/**
 * 题干标注存储编解码与底图分键持久化：
 * - 六元 JSON 数组键（首元 `"annotation"` 与 `"note"` 隔离）与内容寻址底图键 `"annotation-base"`；
 * - WebKit IDB Uint8Array 字节桥接、旧单键内嵌 PNG 兼容读取与空白云端底图 LRU 预算缓存。
 */
import {
  ANNOTATION_BASE_PNG_MAX_BYTES,
  type AnnotationBaseRef,
  annotationBaseRefSchema,
  type AnnotationConflictCurrent,
  type AnnotationDoc,
  annotationDocSchema,
  type AnnotationPhase,
  annotationPngFingerprint,
  type AnnotationSurfaceLayout,
  annotationSurfaceLayoutSchema,
} from "@tutor/contract";
import { sameStoredAnnotationDoc } from "@/features/persistence/stored-ink-doc";
import type { KVAtomicBackend, KVStoreBackend } from "@/lib/kv-backend";

export interface AnnotationSessionRef {
  origin: string;
  studentId: string;
}

export interface AnnotationScope {
  attemptId: string;
  questionId: string;
  phase: AnnotationPhase;
}

export interface AnnotationPendingVersion {
  expectedFrozenAt?: string | null;
  mutationId: string;
  doc: AnnotationDoc;
}

export type AnnotationConflictKind = "revision" | "mutation" | "layout";

export interface AnnotationConflictInfo {
  kind: AnnotationConflictKind;
  reason: string;
  current: AnnotationConflictCurrent | null;
}

export interface AnnotationDeniedInfo {
  kind: "access" | "content";
  reason: string;
}

export interface AnnotationLocalRecord {
  resetVersion?: number;
  localBase: {
    png: Blob;
    layout: AnnotationSurfaceLayout;
    boundBaseId?: string;
    cloudCache?: true;
  } | null;
  doc: AnnotationDoc;
  pending: AnnotationPendingVersion | null;
  baseRevision: number;
  annotationId: string | null;
  sealedAt: string | null;
  base: AnnotationBaseRef | null;
  baseDisabledReason: string | null;
  conflict: AnnotationConflictInfo | null;
  retained: { reason: string } | null;
  denied: AnnotationDeniedInfo | null;
  local: "saving" | "saved" | "failed";
  localError: string | null;
  editedAt: number;
  docVersion: number;
}

export type AnnotationStoreBackend = Pick<
  KVStoreBackend,
  "get" | "set" | "getAll"
> &
  Partial<Pick<KVAtomicBackend, "update">>;

export type CloudBaseIdentity = { baseId: string; resetVersion: number };

export interface PreparedBase {
  png: Blob;
  bytes: Uint8Array;
  digest: string;
}

export interface PersistedBaseEntry extends PreparedBase {
  cloud: CloudBaseIdentity | null;
}

type Base = NonNullable<AnnotationLocalRecord["localBase"]>;
type BaseMetadata = Omit<Base, "png">;
type Cache = { base: BaseMetadata; digest: string; bytes: Uint8Array };
type CacheEntry = { key: string; bytes: number };

const CACHE_INDEX = '["annotation-cloud-cache-index",1]';
const CACHE_PREFIX = '["annotation-cloud-cache",';
const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_CACHE_ITEMS = 24;
const OTHER_TAB = "另一页面已更新本机标画，当前修改仍保留，请先核对原稿";

export function annotationKeyOf(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
): string {
  return JSON.stringify([
    "annotation",
    session.origin,
    session.studentId,
    scope.attemptId,
    scope.questionId,
    scope.phase,
  ]);
}

export function attemptPrefix(
  session: AnnotationSessionRef,
  attemptId: string,
): string {
  return JSON.stringify([
    "annotation",
    session.origin,
    session.studentId,
    attemptId,
  ]).slice(0, -1);
}

export function sessionPrefix(session: AnnotationSessionRef): string {
  return JSON.stringify([
    "annotation",
    session.origin,
    session.studentId,
  ]).slice(0, -1);
}

export function annotationBaseKeyOf(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
  digest: string,
): string {
  return JSON.stringify([
    "annotation-base",
    session.origin,
    session.studentId,
    scope.attemptId,
    scope.questionId,
    scope.phase,
    digest,
  ]);
}

export function resetArchiveKeyOf(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
  incomingVersion: number,
  archivedVersion: number,
): string {
  return JSON.stringify([
    "annotation-reset-archive",
    session.origin,
    session.studentId,
    scope.attemptId,
    scope.questionId,
    scope.phase,
    incomingVersion,
    archivedVersion,
  ]);
}

export function parseAnnotationKey(
  key: string,
): { session: AnnotationSessionRef; scope: AnnotationScope } | null {
  try {
    const parts = JSON.parse(key) as unknown[];
    if (
      Array.isArray(parts) &&
      parts.length === 6 &&
      parts[0] === "annotation" &&
      typeof parts[1] === "string" &&
      typeof parts[2] === "string" &&
      typeof parts[3] === "string" &&
      typeof parts[4] === "string" &&
      (parts[5] === "scratch" || parts[5] === "correction")
    ) {
      return {
        session: { origin: parts[1], studentId: parts[2] },
        scope: {
          attemptId: parts[3],
          questionId: parts[4],
          phase: parts[5],
        },
      };
    }
  } catch {
    // 非本模块键：忽略
  }
  return null;
}

function localBaseOf(
  value: unknown,
): { record: Record<string, unknown>; base: Record<string, unknown> } | null {
  if (typeof value !== "object" || value === null || !("localBase" in value))
    return null;
  const base = value.localBase;
  if (typeof base !== "object" || base === null) return null;
  return {
    record: value as Record<string, unknown>,
    base: base as Record<string, unknown>,
  };
}

/** WebKit 部分环境不能直接把 Blob 写入 IDB，旧单键内嵌格式与重置归档键以 Uint8Array 落库。 */
export function annotationByteBackend(raw: KVStoreBackend): KVStoreBackend {
  const decode = (value: unknown): unknown => {
    const entry = localBaseOf(value);
    if (!entry || !(entry.base.png instanceof Uint8Array)) return value;
    return {
      ...entry.record,
      localBase: {
        ...entry.base,
        png: pngBlobOf(entry.base.png),
      },
    };
  };
  return {
    ...raw,
    get: async (key) => decode(await raw.get(key)),
    getAll: async (prefix) =>
      (await raw.getAll(prefix)).map(([key, value]) => [key, decode(value)]),
    set: async (key, value) => {
      const entry = localBaseOf(value);
      if (!entry || !(entry.base.png instanceof Blob))
        return raw.set(key, value);
      const png = new Uint8Array(await entry.base.png.arrayBuffer());
      await raw.set(key, {
        ...entry.record,
        localBase: { ...entry.base, png },
      });
    },
  };
}

export function freshRecord(): AnnotationLocalRecord {
  return {
    localBase: null,
    doc: { version: 1, baseWidth: 0, baseHeight: 0, strokes: [] },
    pending: null,
    baseRevision: 0,
    annotationId: null,
    sealedAt: null,
    base: null,
    baseDisabledReason: null,
    conflict: null,
    retained: null,
    denied: null,
    local: "saved",
    localError: null,
    editedAt: 0,
    docVersion: 0,
  };
}

export function persistedCopy(
  record: AnnotationLocalRecord,
): AnnotationLocalRecord {
  return { ...record, local: "saved", localError: null };
}

/** 读取旧记录的防御性归一（非空坏形保留原记录并抛可读错误，不静默清稿）。 */
export function reviveRecord(
  raw: unknown,
): { record: AnnotationLocalRecord; rawLocalBase: unknown } | null {
  if (typeof raw !== "object" || raw === null)
    throw new Error("本机标画记录损坏，原记录已保留，请重试");
  const r = raw as Partial<AnnotationLocalRecord>;
  const doc = r.doc;
  if (!doc) throw new Error("本机圈画正文缺失，原记录已保留，请重试");
  const emptySentinel =
    doc.version === 1 &&
    doc.baseWidth === 0 &&
    doc.baseHeight === 0 &&
    Array.isArray(doc.strokes) &&
    doc.strokes.length === 0 &&
    doc.deleted === undefined &&
    doc.anchors === undefined;
  if (!emptySentinel && !annotationDocSchema.safeParse(doc).success)
    throw new Error(
      "本机圈画正文版本未知或内容损坏，原记录已保留，请更新后重试",
    );
  if (
    r.pending != null &&
    (typeof r.pending.mutationId !== "string" ||
      !annotationDocSchema.safeParse(r.pending.doc).success)
  )
    throw new Error(
      "本机待传圈画版本未知或内容损坏，原记录已保留，请更新后重试",
    );
  if (r.base != null && !annotationBaseRefSchema.safeParse(r.base).success)
    throw new Error(
      "本机圈画底图引用版本未知或内容损坏，原记录已保留，请更新后重试",
    );
  return {
    record: {
      ...freshRecord(),
      localBase: null,
      resetVersion: typeof r.resetVersion === "number" ? r.resetVersion : 0,
      doc,
      pending: r.pending ?? null,
      baseRevision: typeof r.baseRevision === "number" ? r.baseRevision : 0,
      annotationId: typeof r.annotationId === "string" ? r.annotationId : null,
      sealedAt: typeof r.sealedAt === "string" ? r.sealedAt : null,
      base: r.base ?? null,
      baseDisabledReason:
        typeof r.baseDisabledReason === "string" ? r.baseDisabledReason : null,
      conflict:
        r.conflict == null
          ? null
          : {
              kind:
                r.conflict.kind === "revision" ||
                r.conflict.kind === "mutation" ||
                r.conflict.kind === "layout"
                  ? r.conflict.kind
                  : r.conflict.current != null
                    ? "revision"
                    : "mutation",
              reason:
                typeof r.conflict.reason === "string" ? r.conflict.reason : "",
              current: r.conflict.current ?? null,
            },
      retained:
        r.retained && typeof r.retained.reason === "string"
          ? { reason: r.retained.reason }
          : null,
      denied: r.denied ?? null,
      editedAt: typeof r.editedAt === "number" ? r.editedAt : 0,
      docVersion: typeof r.docVersion === "number" ? r.docVersion : 0,
      local: "saved",
      localError: null,
    },
    rawLocalBase: (raw as { localBase?: unknown }).localBase,
  };
}

export function pngBlobOf(bytes: Uint8Array): Blob {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > ANNOTATION_BASE_PNG_MAX_BYTES
  )
    throw new Error("本机圈画底图字节损坏或超限，原记录已保留，请重试");
  return new Blob([Uint8Array.from(bytes)], { type: "image/png" });
}

export async function annotationBaseBytes(png: Blob): Promise<PreparedBase> {
  const bytes = new Uint8Array(await png.arrayBuffer());
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > ANNOTATION_BASE_PNG_MAX_BYTES
  )
    throw new Error("本机圈画底图字节损坏或超限，原记录已保留，请重试");
  return { png, bytes, digest: annotationPngFingerprint(bytes) };
}

export function emptyAnnotationDoc(doc: AnnotationDoc): boolean {
  return (
    doc.strokes.length === 0 &&
    (doc.deleted?.length ?? 0) === 0 &&
    Object.keys(doc.anchors ?? {}).length === 0
  );
}

export function annotationDocsEqual(
  a: AnnotationDoc,
  b: AnnotationDoc,
): boolean {
  return sameStoredAnnotationDoc(a, b);
}

function hasNoLocalWork(record: Partial<AnnotationLocalRecord>): boolean {
  return (
    record.pending === null &&
    record.conflict === null &&
    record.denied === null &&
    record.retained === null &&
    record.sealedAt === null &&
    record.annotationId === null &&
    record.baseRevision === 0 &&
    record.editedAt === 0 &&
    record.doc !== undefined &&
    emptyAnnotationDoc(record.doc)
  );
}

function mayCache(record: AnnotationLocalRecord): boolean {
  return (
    record.localBase?.cloudCache === true &&
    record.base?.state === "ready" &&
    !record.base.stale &&
    record.localBase.boundBaseId === record.base.baseId &&
    hasNoLocalWork(record)
  );
}

function matchesEmptyCloudBody(
  value: unknown,
  expected: CloudBaseIdentity,
): boolean {
  if (typeof value !== "object" || value === null) return false;
  const saved = value as Partial<AnnotationLocalRecord>;
  return (
    saved.doc !== undefined &&
    saved.localBase === null &&
    (saved.resetVersion ?? 0) === expected.resetVersion &&
    saved.base?.state === "ready" &&
    !saved.base.stale &&
    saved.base.baseId === expected.baseId &&
    hasNoLocalWork(saved)
  );
}

function cacheKeyOf(key: string): string {
  return `${CACHE_PREFIX}${key}]`;
}

function cacheEntries(raw: unknown): CacheEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is CacheEntry =>
      typeof entry === "object" &&
      entry !== null &&
      typeof entry.key === "string" &&
      entry.key.startsWith(CACHE_PREFIX) &&
      Number.isSafeInteger(entry.bytes) &&
      entry.bytes > 0,
  );
}

export async function recoverAnnotationCache(
  storage: AnnotationStoreBackend,
  key: string,
  record: AnnotationLocalRecord,
): Promise<(Cache & { identity: CloudBaseIdentity }) | null> {
  if (
    record.base?.state !== "ready" ||
    record.base.stale ||
    record.base.layout === undefined ||
    !hasNoLocalWork(record)
  )
    return null;
  const raw = await storage.get(cacheKeyOf(key));
  if (typeof raw !== "object" || raw === null) return null;
  const cache = raw as Partial<Cache>;
  const { base, bytes, digest } = cache;
  if (
    base?.boundBaseId !== record.base.baseId ||
    JSON.stringify(base.layout) !== JSON.stringify(record.base.layout) ||
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > ANNOTATION_BASE_PNG_MAX_BYTES ||
    annotationPngFingerprint(bytes) !== digest
  )
    return null;
  return {
    base,
    bytes,
    digest,
    identity: {
      baseId: record.base.baseId,
      resetVersion: record.resetVersion ?? 0,
    },
  };
}

async function reviveLocalBaseOf(
  storage: AnnotationStoreBackend,
  persistedBases: Map<string, PersistedBaseEntry>,
  key: string,
  session: AnnotationSessionRef,
  scope: AnnotationScope,
  rawLocalBase: unknown,
): Promise<AnnotationLocalRecord["localBase"]> {
  if (rawLocalBase === null || rawLocalBase === undefined) return null;
  if (typeof rawLocalBase !== "object")
    throw new Error("本机底图记录损坏（localBase 坏形），原记录已保留，请重试");
  const base = rawLocalBase as {
    png?: unknown;
    pngDigest?: unknown;
    layout: AnnotationSurfaceLayout;
    boundBaseId?: unknown;
  };
  if (!annotationSurfaceLayoutSchema.safeParse(base.layout).success)
    throw new Error(
      "本机底图布局版本未知或内容损坏，原记录已保留，请更新后重试",
    );
  const boundBaseId =
    typeof base.boundBaseId === "string" ? base.boundBaseId : undefined;
  if (base.png !== undefined) {
    let png: Blob;
    if (base.png instanceof Blob) {
      png = base.png;
    } else if (base.png instanceof Uint8Array) {
      png = pngBlobOf(base.png);
    } else {
      throw new Error("本机底图记录损坏（PNG 坏形），原记录已保留，请重试");
    }
    if (png.size === 0 || png.size > ANNOTATION_BASE_PNG_MAX_BYTES)
      throw new Error("本机圈画底图字节损坏或超限，原记录已保留，请重试");
    return {
      png,
      layout: base.layout,
      ...(boundBaseId ? { boundBaseId } : {}),
    };
  }
  if (typeof base.pngDigest === "string") {
    const bytes = await storage.get(
      annotationBaseKeyOf(session, scope, base.pngDigest),
    );
    if (!(bytes instanceof Uint8Array))
      throw new Error("本机底图引用失效（底图字节缺失），原记录已保留，请重试");
    const png = pngBlobOf(bytes);
    if (annotationPngFingerprint(bytes) !== base.pngDigest)
      throw new Error("本机底图字节与引用不符，原记录已保留，请重试");
    persistedBases.set(key, {
      png,
      digest: base.pngDigest,
      bytes,
      cloud: null,
    });
    return {
      png,
      layout: base.layout,
      ...(boundBaseId ? { boundBaseId } : {}),
    };
  }
  throw new Error("本机底图记录损坏（缺少PNG或引用），原记录已保留，请重试");
}

export async function reviveRecordWithBase(
  storage: AnnotationStoreBackend,
  persistedBases: Map<string, PersistedBaseEntry>,
  session: AnnotationSessionRef,
  scope: AnnotationScope,
  raw: unknown,
): Promise<AnnotationLocalRecord | null> {
  const revived = reviveRecord(raw);
  if (revived === null) return null;
  const key = annotationKeyOf(session, scope);
  const localBase = await reviveLocalBaseOf(
    storage,
    persistedBases,
    key,
    session,
    scope,
    revived.rawLocalBase,
  );
  if (localBase !== null) return { ...revived.record, localBase };
  const cache = await recoverAnnotationCache(storage, key, revived.record);
  if (cache === null) return revived.record;
  const png = pngBlobOf(cache.bytes);
  persistedBases.set(key, { ...cache, png, cloud: cache.identity });
  return {
    ...revived.record,
    localBase: { ...cache.base, png, cloudCache: true },
  };
}

/** 云端空白预备使用独立可丢弃槽位；已编辑原稿将底图字节与正文同事务分键落盘。 */
export async function persistAnnotationRecord(
  backend: AnnotationStoreBackend,
  key: string,
  record: AnnotationLocalRecord,
  baseKeyOf: (digest: string) => string,
  prepared: PreparedBase | undefined,
  knownDigest: string | undefined,
  fromCloudCache: CloudBaseIdentity | null,
): Promise<CloudBaseIdentity | null> {
  const local = record.localBase;
  const cache = backend.update !== undefined && mayCache(record);
  const base =
    local === null
      ? null
      : {
          layout: local.layout,
          ...(local.boundBaseId === undefined
            ? {}
            : { boundBaseId: local.boundBaseId }),
        };
  const body = {
    ...record,
    local: "saved",
    localError: null,
    localBase:
      cache || base === null || prepared === undefined
        ? null
        : { ...base, pngDigest: prepared.digest },
  };
  if (backend.update === undefined) {
    if (prepared !== undefined && knownDigest !== prepared.digest) {
      await backend.set(baseKeyOf(prepared.digest), prepared.bytes);
    }
    await backend.set(key, body);
    return null;
  }
  const cacheKey = cacheKeyOf(key);
  if (cache && prepared !== undefined && base?.boundBaseId !== undefined) {
    const identity = {
      baseId: base.boundBaseId,
      resetVersion: record.resetVersion ?? 0,
    };
    await backend.update([CACHE_INDEX, key], ([index, previous], write) => {
      if (
        previous !== undefined &&
        !matchesEmptyCloudBody(previous, fromCloudCache ?? identity)
      )
        throw new Error(OTHER_TAB);
      const entries = cacheEntries(index).filter(
        (entry) => entry.key !== cacheKey,
      );
      entries.push({ key: cacheKey, bytes: prepared.bytes.byteLength });
      let bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      while (entries.length > MAX_CACHE_ITEMS || bytes > MAX_CACHE_BYTES) {
        const oldest = entries.shift();
        if (oldest === undefined || oldest.key === cacheKey) break;
        bytes -= oldest.bytes;
        write.del(oldest.key);
      }
      write.set(CACHE_INDEX, entries);
      write.set(cacheKey, {
        base,
        bytes: prepared.bytes,
        digest: prepared.digest,
      } satisfies Cache);
      if (previous === undefined) write.set(key, body);
    });
    return identity;
  }
  const baseKey =
    prepared === undefined ? undefined : baseKeyOf(prepared.digest);
  await backend.update(
    baseKey === undefined ? [CACHE_INDEX, key] : [CACHE_INDEX, key, baseKey],
    ([index, previous, hasBytes], write) => {
      if (
        fromCloudCache !== null &&
        previous !== undefined &&
        !matchesEmptyCloudBody(previous, fromCloudCache)
      )
        throw new Error(OTHER_TAB);
      if (baseKey !== undefined && !hasBytes && prepared !== undefined)
        write.set(baseKey, prepared.bytes);
      write.set(key, body);
      const entries = cacheEntries(index);
      if (entries.some((entry) => entry.key === cacheKey)) {
        write.del(cacheKey);
        write.set(
          CACHE_INDEX,
          entries.filter((entry) => entry.key !== cacheKey),
        );
      }
    },
    baseKey === undefined ? undefined : new Set([baseKey]),
  );
  return null;
}
