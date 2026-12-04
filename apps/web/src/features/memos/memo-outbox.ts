import type {
  Memo,
  MemoAnchor,
  MemoCreateMedia,
  MemoCreateText,
  MemoDevice,
  MemoKind,
} from "@tutor/contract";
import { MEMO_OUTBOX_ACCOUNT_CHANGED } from "@tutor/contract";
import { useSyncExternalStore } from "react";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { ApiError } from "@/lib/api-response";

import { idbKVBackend, type KVStoreBackend } from "@/lib/kv-backend";

/**
 * 随笔待补传队列（模块 5 第一步，计划 §8.2 第 3 条「离线也能记，联网后自动合并
 * （只追加，不会冲突）」）：
 * - 每条随笔先落本机（IndexedDB，媒体 Blob 一并存），再尝试上传；成功即删本机；
 *   本机写不进时立即上传这一条，传不上去就拒绝（enqueueMemo「返回即有副本」）；
 * - 暂态失败（离线 / 超时 / 5xx / 401 / 408 / 429 / 响应不成形）保留在队列，联网
 *   （online 事件）/ 进页面 / 新记一条时按入队顺序重试；服务端按 clientId 幂等，重放
 *   不产生重复；
 * - 业务拒绝（其余 4xx：格式 / 超限 / 校验）不会自愈：标 failedMessage 留在队列让本人
 *   看到并手动丢弃或重试（retryMemoOutboxItem），不静默删除未同步内容（草稿域同口径）；
 * - 按账号隔离：键前缀带 studentId，布局层 bind / 登出 unbind。每个异步步骤开始
 *   时捕获账号，等待结束后账号已换则不再碰当前队列 / 通知（本机键只按捕获的
 *   账号读写），换账号与保存 / 补传交错时旧账号的数据不会进新账号队列。
 */
export interface MemoOutboxItem {
  readonly clientId: string;
  readonly kind: MemoKind;
  readonly text: string | undefined;
  readonly anchor: MemoAnchor;
  readonly context?: import("@tutor/contract").LearningContext;
  readonly reference?: import("@tutor/contract").LearningContextRequest;
  readonly sourceView?: import("@tutor/contract").LearningContext["view"];
  readonly sourceDisplay?: { questionNo: number; questionCount: number };
  readonly sourcePrincipal?: string;
  readonly deviceId?: string;
  readonly tags: readonly string[];
  readonly device: MemoDevice;
  readonly recordedAt: string;
  readonly durationSec: number | undefined;
  readonly blob: Blob | undefined;
  /** 服务端业务拒绝的中文说明；有值 = 不再自动重试 */
  readonly failedMessage: string | undefined;
}

export type MemoOutboxInput = Omit<
  MemoOutboxItem,
  "clientId" | "recordedAt" | "failedMessage"
> & {
  /** 重新保存同一条时复用（服务端按 clientId 幂等，响应丢失后重发不成两条） */
  readonly clientId?: string | undefined;
  readonly recordedAt?: string | undefined;
};

async function uploadMemoOutboxItem(
  clients: ApiServices,
  item: MemoOutboxItem,
  account: string,
  isCurrent: () => boolean,
): Promise<Memo> {
  const { resolveLearningContext, createTextMemoApi, uploadMemoMediaApi } =
    clients;

  let context = item.context;
  if (context === undefined && item.reference !== undefined) {
    try {
      context = await resolveLearningContext(item.reference);
      if (
        item.sourceDisplay &&
        context.session &&
        (context.session.questionNo !== item.sourceDisplay.questionNo ||
          context.session.questionCount !== item.sourceDisplay.questionCount)
      )
        throw new ApiError(
          "LEARNING_CONTEXT_STALE",
          "题目来源已变化，记录仍保留在本机",
          409,
        );
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
  }
  if (!isCurrent())
    throw new ApiError(
      "MEMO_OUTBOX_ACCOUNT_CHANGED",
      "学生会话已变化，请用原账号补传",
      409,
    );
  if (context !== undefined)
    context = {
      ...context,
      view: item.sourceView ?? context.view,
      deviceId: item.deviceId ?? context.deviceId,
    };
  const common = {
    clientId: item.clientId,
    ...(context === undefined ? {} : { context }),
    ...(item.deviceId === undefined ? {} : { deviceId: item.deviceId }),
    anchor: item.anchor,
    tags: [...item.tags],
    device: item.device,
    recordedAt: item.recordedAt,
  };
  if (item.kind === "text") {
    const body: MemoCreateText = { ...common, text: item.text ?? "" };
    return createTextMemoApi(body, account);
  }
  if (item.blob === undefined) {
    throw new ApiError("MEMO_MEDIA_MISSING", "这条随笔的媒体内容丢失", 400);
  }
  const fields: MemoCreateMedia = {
    ...common,
    kind: item.kind,
    ...(item.text !== undefined && item.text !== "" ? { text: item.text } : {}),
    ...(item.durationSec !== undefined
      ? { durationSec: item.durationSec }
      : {}),
  };
  return uploadMemoMediaApi(item.blob, fields, account);
}

const IDB_DB = "tutor-memos";
const IDB_STORE = "outbox";

function defaultBackend(): KVStoreBackend | null {
  return typeof indexedDB === "undefined"
    ? null
    : idbKVBackend(IDB_DB, IDB_STORE);
}

let backend = defaultBackend();
let accountId: string | null = null;
type MemoBinding = { account: string; clients: ApiServices };
let binding: MemoBinding | null = null;
let items: readonly MemoOutboxItem[] = [];
let flushing: Promise<void> | null = null;
/** 在途补传那一轮所属的账号（账号已换时 bind 据此接力新一轮） */
let flushingAccount: MemoBinding | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const syncedListeners = new Set<(memo: Memo) => void>();

function keyFor(account: string, clientId: string): string {
  return JSON.stringify(["memo-outbox", account, clientId]);
}

function prefixFor(account: string): string {
  // 去掉结尾的 "]"，前缀匹配同账号全部条目
  return JSON.stringify(["memo-outbox", account]).slice(0, -1);
}

function requireBinding(): MemoBinding {
  if (binding === null) {
    throw new Error("还没有登录，这条随笔没有保存：请刷新页面后重试");
  }
  return binding;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function setItems(next: readonly MemoOutboxItem[]): void {
  items = next;
  emit();
}

function isItem(value: unknown): value is MemoOutboxItem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { clientId?: unknown }).clientId === "string" &&
    typeof (value as { kind?: unknown }).kind === "string"
  );
}

/** 布局层按当前学生绑定（null = 登出）；绑定后从本机载入该账号的待传条目并尝试补传 */
export async function bindMemoOutboxAccount(
  studentId: string | null,
  clients?: ApiServices,
): Promise<void> {
  if (accountId === studentId && binding?.clients === clients) return;
  if (studentId !== null && !clients) throw new Error("随笔补传缺少账号客户端");
  const captured =
    studentId !== null && clients ? { account: studentId, clients } : null;
  binding = captured;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  accountId = studentId;
  setItems([]);
  if (studentId === null) return;
  try {
    const stored = await backend?.getAll(prefixFor(studentId));
    if (binding !== captured) return;
    setItems(
      (stored ?? [])
        .map(([, value]) => value)
        .filter(isItem)
        .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)),
    );
  } catch {
    // 本机存储不可用：队列只在内存里活着，这次会话内仍能记、能传
  }
  void flushMemoOutbox();
}

/**
 * 记一条：先落本机，再立即尝试上传。契约是「返回即有副本」——本机已保存（上传结果
 * 看队列 / onSynced），或本机写不进但已传到服务端；两边都没有就拒绝（带中文说明），
 * 由记录端恢复输入让本人重试，不把没有任何副本的内容当「已保存」关掉界面。
 */
export async function enqueueMemo(input: MemoOutboxInput): Promise<string> {
  const captured = requireBinding();
  const account = captured.account;
  if (input.sourcePrincipal !== undefined && input.sourcePrincipal !== account)
    throw new Error("账号已变化，请用记录来源的账号保存");
  const item: MemoOutboxItem = {
    ...input,
    clientId: input.clientId ?? crypto.randomUUID(),
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    failedMessage: undefined,
  };
  let savedLocally = false;
  try {
    if (backend !== null) {
      await backend.set(keyFor(account, item.clientId), item);
      savedLocally = true;
    }
  } catch {
    // 无本机副本，转入直传。
  }
  // 等待期间换了账号：条目已在旧账号键下，旧账号下次 bind 会出现；不进当前队列
  if (binding !== captured) {
    if (!savedLocally) throw new Error("账号已切换，这条随笔没有保存");
    return item.clientId;
  }
  if (!savedLocally) return uploadWithoutLocalCopy(item, captured);
  setItems([...items, item]);
  void flushMemoOutbox();
  return item.clientId;
}

/**
 * 本机没有副本（IndexedDB 不可用 / 配额满）：不进队列，直接把这一条传上去，成功才算
 * 保存；失败整条交还调用方（内存里不留，避免本人恢复输入后再保存变成两条）。
 * 取舍：服务端已落库但响应丢失时这里也会拒绝——记录端重新保存要带同一 clientId
 * （MemoOutboxInput.clientId），命中服务端幂等键就不会成两条。
 */
async function uploadWithoutLocalCopy(
  item: MemoOutboxItem,
  captured: MemoBinding,
): Promise<string> {
  const account = captured.account;
  let memo: Memo;
  try {
    memo = await uploadMemoOutboxItem(
      captured.clients,
      item,
      account,
      () => binding === captured,
    );
  } catch (err) {
    throw new Error(
      err instanceof ApiError
        ? `本机保存失败，上传也被拒绝：${err.message}`
        : "本机保存失败，暂时也传不上去：这条还没有存下来，请联网后重新保存",
    );
  }
  if (binding === captured) {
    for (const listener of syncedListeners) listener(memo);
  }
  return item.clientId;
}

/** 丢弃一条（业务拒绝后由本人决定） */
export async function discardMemoOutboxItem(clientId: string): Promise<void> {
  const captured = requireBinding();
  const account = captured.account;
  setItems(items.filter((item) => item.clientId !== clientId));
  try {
    await backend?.del(keyFor(account, clientId));
  } catch {
    // 本机删除失败下次 bind 会再出现，届时仍可丢弃
  }
}

/** 失败条目原地重试（业务拒绝后由本人决定）：清掉失败标记、落盘，再补传一轮 */
export async function retryMemoOutboxItem(clientId: string): Promise<void> {
  const captured = requireBinding();
  const account = captured.account;
  const item = items.find((it) => it.clientId === clientId);
  if (item === undefined || item.failedMessage === undefined) return;
  const retried: MemoOutboxItem = { ...item, failedMessage: undefined };
  setItems(items.map((it) => (it.clientId === clientId ? retried : it)));
  try {
    await backend?.set(keyFor(account, clientId), retried);
  } catch {
    // 标记只影响是否自动重试，落盘失败可接受
  }
  if (binding !== captured) return;
  // 在途那一轮已经跳过这条（本轮 attempted），直接 flush 只会拿回在途的 promise：
  // 等它结束再来一轮，重试才真的发生
  const inflight = flushing;
  if (inflight === null) return flushMemoOutbox();
  return inflight.then(() =>
    binding === captured ? flushMemoOutbox() : undefined,
  );
}

/** 4xx 里仍可自愈的状态：会话过期（重新登录后 bind 会再补传）、超时、限流 */
const RECOVERABLE_4XX = new Set([401, 408, 429]);

/**
 * 服务端业务拒绝（不会自愈，等本人处理）与暂态失败（下次再试）的分界：4xx 里除
 * RECOVERABLE_4XX 外都算拒绝；5xx、网络层、响应不成形都算暂态。
 */
function isBusinessRejection(err: unknown): err is ApiError {
  return (
    err instanceof ApiError &&
    err.status >= 400 &&
    err.status < 500 &&
    !RECOVERABLE_4XX.has(err.status) &&
    err.code !== MEMO_OUTBOX_ACCOUNT_CHANGED
  );
}

function scheduleMemoRetry(captured: MemoBinding, error: unknown): void {
  if (
    binding !== captured ||
    typeof window === "undefined" ||
    !navigator.onLine ||
    (error instanceof ApiError &&
      (error.status === 401 || error.code === MEMO_OUTBOX_ACCOUNT_CHANGED))
  )
    return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (binding === captured && navigator.onLine) void flushMemoOutbox();
  }, 30_000);
}

/** 按入队顺序补传；暂态失败即停（等下次触发），业务拒绝标 failedMessage 后继续下一条 */
export function flushMemoOutbox(): Promise<void> {
  if (flushing !== null) {
    // 在途那一轮属于别的账号（切换时它会在下一次循环退出）：接力给当前账号再来一轮
    return flushingAccount === binding
      ? flushing
      : flushing.then(() => flushMemoOutbox());
  }
  const captured = binding;
  if (captured === null) return Promise.resolve();
  const account = captured.account;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  flushingAccount = captured;
  flushing = (async () => {
    // 每轮重新从当前队列取「还没试过、没被拒绝」的第一条：补传期间新记的也在本轮传完
    const attempted = new Set<string>();
    for (;;) {
      if (binding !== captured) return;
      const item = items.find(
        (it) => it.failedMessage === undefined && !attempted.has(it.clientId),
      );
      if (item === undefined) return;
      attempted.add(item.clientId);
      try {
        const memo = await uploadMemoOutboxItem(
          captured.clients,
          item,
          account,
          () => binding === captured,
        );
        // 等待期间换了账号：当前队列 / 页面已属于别人，只清掉旧账号的本机键
        if (binding === captured) {
          setItems(items.filter((it) => it.clientId !== item.clientId));
        }
        try {
          await backend?.del(keyFor(account, item.clientId));
        } catch {
          // 已在服务端：下次 bind 重放只会命中幂等键，无害
        }
        if (binding !== captured) return;
        for (const listener of syncedListeners) listener(memo);
      } catch (err) {
        if (isBusinessRejection(err)) {
          const failed: MemoOutboxItem = {
            ...item,
            failedMessage: err.message,
          };
          if (binding === captured) {
            setItems(
              items.map((it) => (it.clientId === item.clientId ? failed : it)),
            );
          }
          try {
            await backend?.set(keyFor(account, item.clientId), failed);
          } catch {
            // 标记只影响是否自动重试，落盘失败可接受
          }
          continue;
        }
        // 仍在线时，限流或服务异常恢复后继续补传。
        scheduleMemoRetry(captured, err);
        return;
      }
    }
  })().finally(() => {
    flushing = null;
    flushingAccount = null;
  });
  return flushing;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMemoOutbox(): readonly MemoOutboxItem[] {
  return useSyncExternalStore(
    subscribe,
    () => items,
    () => items,
  );
}

/** 某条补传成功时回调（页面据此刷新列表） */
export function onMemoSynced(listener: (memo: Memo) => void): () => void {
  syncedListeners.add(listener);
  return () => {
    syncedListeners.delete(listener);
  };
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    void flushMemoOutbox();
  });
}

/** 测试用：换后端并清空状态 */
export function installMemoOutboxBackendForTest(
  next: KVStoreBackend | null,
): void {
  backend = next ?? defaultBackend();
  accountId = null;
  binding = null;
  flushing = null;
  flushingAccount = null;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  setItems([]);
}
