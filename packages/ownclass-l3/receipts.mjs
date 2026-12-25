import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
}

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(ordered(value))).digest('hex');
}

export function conflict() {
  throw Object.assign(new Error('INVALID_OR_DENIED'), { code: 'WORKFLOW_MUTATION_CONFLICT', status: 409 });
}

export function installReceipts(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(oc_commands)').all().map(row => row.name));
  if (!columns.has('operation_key')) db.exec('ALTER TABLE oc_commands ADD COLUMN operation_key TEXT');
  if (!columns.has('request_digest')) db.exec('ALTER TABLE oc_commands ADD COLUMN request_digest TEXT');
  if (!columns.has('receipt')) db.exec('ALTER TABLE oc_commands ADD COLUMN receipt TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS oc_operation ON oc_commands(operation_key)');
}

export function createReceipts(db) {
  const byOperation = db.prepare('SELECT * FROM oc_commands WHERE operation_key=?');
  const byKey = db.prepare('SELECT * FROM oc_commands WHERE k=?');
  const insert = db.prepare(`INSERT INTO oc_commands(k,body,ack,operation_key,request_digest,receipt)
    VALUES(?,?,?,?,?,?)`);

  // 保留原始子命令和回执供旧读口核对。整次请求的摘要和业务收据与首个子命令同一行。
  return function once(actor, runId, kind, nonce, request, perform, options = {}) {
    if (typeof nonce !== 'string' || !nonce.length) throw new Error('INVALID_OR_DENIED');
    const owner = [actor.space, actor.role, actor.id, runId];
    const operationKey = digest([...owner, kind, nonce]);
    const requestDigest = digest(request);
    const detail = options.detail === undefined ? null : digest(options.detail);
    if (options.alternateKind) {
      const alternate = byOperation.get(digest([...owner, options.alternateKind, nonce]));
      if (alternate && JSON.parse(alternate.receipt).group === options.group) conflict();
    }
    const saved = byOperation.get(operationKey);
    if (saved) {
      const receipt = JSON.parse(saved.receipt);
      // 早期原生手批把纪元也计入摘要。只认原入口、原命令全文，不补造门户事实。
      if (options.previousRequest && saved.request_digest === digest(options.previousRequest)) {
        return { ack: JSON.parse(saved.ack), historical: true };
      }
      if (saved.request_digest !== requestDigest || (detail && receipt.detail && detail !== receipt.detail)) conflict();
      return { ...receipt.data, ack: JSON.parse(saved.ack) };
    }

    const body = options.body ?? request;
    let k = JSON.stringify([...owner, options.token ?? nonce]);
    const old = byKey.get(k);
    if (old) {
      const original = JSON.parse(old.body);
      if (old.operation_key === null && original.type === body.type) {
        if (!isDeepStrictEqual(original, body)) conflict();
        return { ack: JSON.parse(old.ack), historical: true };
      }
      // 命令种类参与新索引。旧五元键发生跨种类重名时仅替换最后的子命令号。
      let suffix = 0;
      do {
        k = JSON.stringify([...owner, 'command:' + operationKey + ':' + suffix++]);
      } while (byKey.get(k));
    }
    const { ack, ...data } = perform();
    insert.run(k, JSON.stringify(body), JSON.stringify(ack), operationKey, requestDigest, JSON.stringify({ detail, data, group: options.group }));
    return { ...data, ack };
  };
}
