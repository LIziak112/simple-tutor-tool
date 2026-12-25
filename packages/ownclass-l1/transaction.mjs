const current = new WeakMap();

// 每个保存点独立收集通知，只有成功释放的保存点才把通知交给外层。
export function transactionScope(db, execute) {
  const parent = current.get(db);
  const callbacks = new Set();
  current.set(db, callbacks);
  let value;
  try {
    value = execute();
  } finally {
    if (parent) current.set(db, parent);
    else current.delete(db);
  }
  if (parent) {
    for (const callback of callbacks) parent.add(callback);
  } else if (!(db.inTransaction ?? db.isTransaction)) {
    for (const callback of callbacks) callback();
  }
  return value;
}

export function afterCommit(db, callback) {
  const scope = current.get(db);
  if (!scope) throw new Error('NO_TRANSACTION');
  scope.add(callback);
}
