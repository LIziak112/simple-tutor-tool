/**
 * 通用键值后端：memory 与 idb-keyval 两实现的 get/set/del/getAll 面。
 *
 * getAll(prefix) 的 IDB 实现将前缀下推为 IDBKeyRange.bound，单事务读取全量，
 * 会话前缀扫描成本与库总大小解耦。
 */
import { createStore, del, get, set, type UseStore } from "idb-keyval";
import {
  localPersistenceErrorMessage,
  persistenceErrorName,
} from "./local-persistence-error";

export interface KVStoreBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  getAll(prefix: string): Promise<Array<[string, unknown]>>;
}

/** 内存实现（jsdom 自动回退、单测隔离与故障注入用；不持久） */
export function memoryKVBackend(): KVStoreBackend {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    del: async (key) => {
      map.delete(key);
    },
    getAll: async (prefix) =>
      Array.from(map.entries()).filter(([key]) => key.startsWith(prefix)),
  };
}

/**
 * 前缀区间：[prefix, prefix+U+FFFF]。本仓键为 JSON.stringify 数组串，
 * prefix 后只可能是 `,`（0x2C）或 `]`（0x5D）等小于 U+FFFF 的后继字符。
 */
function prefixRange(prefix: string): IDBKeyRange {
  return IDBKeyRange.bound(prefix, prefix + String.fromCharCode(0xffff));
}

/** idb-keyval 实现（生产默认；专用 db/store 隔离其他 IDB 数据） */
export function idbKVBackend(
  dbName: string,
  storeName: string,
): KVStoreBackend {
  const connect = () => ({
    store: createStore(dbName, storeName),
    db: null as IDBDatabase | null,
  });
  let connection = connect();
  const run = async <T>(
    operation: (store: UseStore) => Promise<T>,
  ): Promise<T> => {
    const current = connection;
    const store: UseStore = (mode, callback) =>
      current.store(mode, (objectStore) => {
        current.db = objectStore.transaction.db;
        return callback(objectStore);
      });
    try {
      return await operation(store);
    } catch (cause) {
      const name = persistenceErrorName(cause);
      if (["InvalidStateError", "UnknownError", "AbortError"].includes(name)) {
        // 只为下一次显式操作重连；不自动重放写入，不删除数据库或内存原稿。
        current.db?.close();
        if (connection === current) connection = connect();
      }
      const error = new Error(localPersistenceErrorMessage(cause), { cause });
      error.name = name;
      throw error;
    }
  };
  return {
    get: (key) => run((store) => get<unknown>(key, store)),
    set: (key, value) => run((store) => set(key, value, store)),
    del: (key) => run((store) => del(key, store)),
    getAll: (prefix) =>
      run(async (store) => {
        const range = prefixRange(prefix);
        const request = <T>(r: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
        const [rawKeys, values] = await store("readonly", (objectStore) =>
          Promise.all([
            request(objectStore.getAllKeys(range)),
            request(objectStore.getAll(range)),
          ]),
        );
        const pairs: Array<[string, unknown]> = [];
        for (let i = 0; i < rawKeys.length; i++) {
          const key = rawKeys[i];
          if (typeof key === "string") pairs.push([key, values[i] ?? null]);
        }
        return pairs;
      }),
  };
}
