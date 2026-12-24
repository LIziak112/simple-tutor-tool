export function requireReference(valid, field) {
  if (!valid) {
    throw Object.assign(new Error(`旧版引用冲突或归属不符：${field}`), { code: 'V3_REFERENCE_ERROR' });
  }
}

// 原键与别名不能重叠。只有显式声明共用的实体，才可在多份试卷中重复登记。
export function createReferences() {
  const original = new Map();
  const labels = new Set();
  const counts = new Map();

  function define(kind, key, field, label) {
    const index = (counts.get(kind) ?? 0) + 1;
    const alias = label ?? `${kind}-${index}`;
    requireReference(typeof key === 'string' && key.length > 0 && key !== alias &&
      !original.has(key) && !original.has(alias) && !labels.has(key) && !labels.has(alias), field);
    original.set(key, { kind, alias });
    labels.add(alias);
    counts.set(kind, index);
    return alias;
  }

  function resolve(kind, key, field, expected) {
    const row = original.get(key);
    requireReference(row?.kind === kind && (expected === undefined || row.alias === expected), field);
    return row.alias;
  }

  function shared(kind, key, field) {
    return original.has(key) ? resolve(kind, key, field) : define(kind, key, field);
  }

  return { define, resolve, shared };
}

// 只处理工件路径和节点参数，保留从旧端读到的修订号。
export function normalizeInkUrls(ink, runId, nodeId, nodeAlias, aliasArtifact) {
  const match = /^\/api\/kernel\/artifacts\/ownclass\.ink\/(ink_[a-f0-9]+)\/(\d+)\?runId=([^&]+)&nodeId=([^&]+)$/.exec(ink.documentUrl);
  requireReference(match && match[3] === runId && match[4] === nodeId, 'ink.documentUrl');
  requireReference(ink.pngUrl === ink.documentUrl + '&format=png', 'ink.pngUrl');
  const artifact = encodeURIComponent(aliasArtifact(match[1]));
  ink.documentUrl = `/api/kernel/artifacts/ownclass.ink/${artifact}/${match[2]}?runId=${runId}&nodeId=${nodeAlias}`;
  ink.pngUrl = ink.documentUrl + '&format=png';
}
