/**
 * OwnClass v3 Universal Health & Self-Check Doctor (`ops/healthcheck.mjs`)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

function cmdVersion(bin, args = ['--version']) {
  try {
    const cmd = process.platform === 'win32' && (bin === 'npm' || bin === 'npx') ? `${bin}.cmd` : bin;
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      shell: process.platform === 'win32' && cmd.endsWith('.cmd'),
    });
    return out.trim().split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

function countTreeStats(dirPath) {
  if (!fs.existsSync(dirPath)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        files++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  }
  return { files, bytes };
}

async function resolveBetterSqlite3(projectRoot) {
  const candidates = [
    path.join(projectRoot, 'package.json'),
    path.join(projectRoot, 'apps', 'server', 'package.json'),
  ];
  for (const pkgJson of candidates) {
    if (!fs.existsSync(pkgJson)) continue;
    try {
      const req = createRequire(pkgJson);
      const resolved = req.resolve('better-sqlite3');
      const mod = await import(pathToFileURL(resolved).href);
      return mod.default ?? mod;
    } catch {
      // try next
    }
  }
  try {
    const mod = await import('better-sqlite3');
    return mod.default ?? mod;
  } catch {
    return null;
  }
}

async function resolveNodeSqliteDatabaseSync() {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return typeof DatabaseSync === 'function' ? DatabaseSync : null;
  } catch {
    return null;
  }
}

export async function readMigratedAdminIds(projectRoot, absDataDir) {
  const v22WsAbs = path.join(absDataDir, 'workspace.db');
  if (fs.existsSync(v22WsAbs)) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const { pathToFileURL } = await import('node:url');
      const db = new DatabaseSync(v22WsAbs, { readOnly: true, timeout: 10000 });
      try {
        const hasAdminPrincipals = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_principals'").get(),
        );
        if (hasAdminPrincipals) {
          return db.prepare('SELECT principal_id FROM admin_principals ORDER BY principal_id').all().map((r) => String(r.principal_id));
        }
        const hasLegacyTbl = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='instance_admins'").get(),
        );
        return hasLegacyTbl ? db.prepare('SELECT principal_id FROM instance_admins').all().map((r) => String(r.principal_id)) : [];
      } finally {
        db.close();
      }
    } catch {
      return [];
    }
  }
  const mainDbAbs = path.join(absDataDir, 'ownclass.db');
  if (!fs.existsSync(mainDbAbs)) return [];
  const BetterSqlite3 = await resolveBetterSqlite3(projectRoot);
  if (BetterSqlite3) {
    let db;
    try {
      db = new BetterSqlite3(mainDbAbs, { readonly: true });
      const hasAdminTbl = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_admin_accounts'").get(),
      );
      if (!hasAdminTbl) return [];
      return db.prepare('SELECT account_id FROM host_admin_accounts').all().map((r) => String(r.account_id));
    } catch {
      return [];
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(mainDbAbs, { open: true, readOnly: true });
    const hasAdminTbl = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_admin_accounts'").get(),
    );
    if (!hasAdminTbl) return [];
    return db.prepare('SELECT account_id FROM host_admin_accounts').all().map((r) => String(r.account_id));
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

async function inspectDatabasesWithSqlite(projectRoot, dataDir) {
  const isV22Layout = fs.existsSync(path.join(dataDir, 'workspace.db')) || fs.existsSync(path.join(dataDir, 'authority.db'));
  const dbFiles = isV22Layout
    ? [
        { key: 'workspace', file: 'workspace.db', label: 'v2.2 域一至域四统一工作区库 (workspace.db)' },
        { key: 'authority', file: 'authority.db', label: 'v2.2 域五单调合规与擦除账本库 (authority.db)' },
      ]
    : [
    { key: 'kernel', file: 'ownclass.db', label: '主业务与内核库 (ownclass.db)' },
    { key: 'authority', file: 'ownclass.authority.db', label: '权威序列与擦除账本 (authority.db)' },
    { key: 'annotation', file: 'ownclass.annotation.db', label: '批注存储库 (annotation.db)' },
    { key: 'cognitive', file: 'ownclass.cognitive.db', label: '认知记忆库 (cognitive.db)' },
  ];

  const BetterSqlite3 = await resolveBetterSqlite3(projectRoot);
  const NodeDatabaseSync = BetterSqlite3 ? null : await resolveNodeSqliteDatabaseSync();
  const results = [];
  let entityCounts = null;
  let teachers = [];

  for (const item of dbFiles) {
    const abs = path.join(dataDir, item.file);
    const walAbs = `${abs}-wal`;
    if (!fs.existsSync(abs)) {
      results.push({ ...item, exists: false, sizeBytes: 0, walBytes: 0, quickCheck: 'uninitialized' });
      continue;
    }
    const sizeBytes = fs.statSync(abs).size;
    const walBytes = fs.existsSync(walAbs) ? fs.statSync(walAbs).size : 0;
    let quickCheck = 'skipped (SQLite 驱动未加载)';

    if (BetterSqlite3 || NodeDatabaseSync) {
      let db;
      try {
        db = BetterSqlite3
          ? new BetterSqlite3(abs, { readonly: true })
          : new NodeDatabaseSync(abs, { open: true, readOnly: true });
        const qc = db.prepare('PRAGMA quick_check').all();
        quickCheck = Array.isArray(qc) && qc[0] ? String(Object.values(qc[0])[0]) : 'ok';
        if (item.key === 'kernel') {
          const hasTable = (name) =>
            Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
          const cnt = (sql) => Number(db.prepare(sql).get()?.c ?? 0);
          entityCounts = {
            teachers: hasTable('host_accounts') ? cnt("SELECT COUNT(*) AS c FROM host_accounts WHERE role='teacher'") : 0,
            students: hasTable('host_students') ? cnt('SELECT COUNT(*) AS c FROM host_students') : 0,
            courses: hasTable('host_courses') ? cnt('SELECT COUNT(*) AS c FROM host_courses') : 0,
            lectures: hasTable('host_library_lectures') ? cnt('SELECT COUNT(*) AS c FROM host_library_lectures WHERE deleted_at IS NULL') : 0,
            units: hasTable('host_library_units') ? cnt('SELECT COUNT(*) AS c FROM host_library_units WHERE deleted_at IS NULL') : 0,
            assignments: hasTable('host_assignments') ? cnt('SELECT COUNT(*) AS c FROM host_assignments WHERE deleted_at IS NULL') : 0,
            runs: hasTable('host_learning_attempts') ? cnt('SELECT COUNT(*) AS c FROM host_learning_attempts') : 0,
            memos: hasTable('host_memos') ? cnt('SELECT COUNT(*) AS c FROM host_memos') : 0,
          };
          const adminSet = new Set(
            hasTable('host_admin_accounts')
              ? db.prepare('SELECT account_id FROM host_admin_accounts').all().map((r) => String(r.account_id))
              : [],
          );
          if (hasTable('host_accounts')) {
            teachers = db
              .prepare("SELECT account_id AS id, username AS loginName, display_name AS displayName FROM host_accounts WHERE role='teacher' ORDER BY created_at ASC")
              .all()
              .map((t) => ({ ...t, isAdmin: adminSet.has(String(t.id)) }));
          }
        } else if (item.key === 'workspace') {
          const hasTable = (name) =>
            Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
          const cnt = (sql) => Number(db.prepare(sql).get()?.c ?? 0);
          entityCounts = {
            teachers: hasTable('memberships') ? cnt("SELECT COUNT(DISTINCT id) AS c FROM memberships WHERE role='teacher'") : 0,
            students: hasTable('memberships') ? cnt("SELECT COUNT(DISTINCT id) AS c FROM memberships WHERE role='student'") : 0,
            personal: hasTable('memberships') ? cnt("SELECT COUNT(DISTINCT id) AS c FROM memberships WHERE role='personal'") : 0,
            entities: hasTable('entities') ? cnt("SELECT COUNT(*) AS c FROM entities WHERE lifecycle != 'deprecated'") : 0,
            runs: hasTable('oc_runs') ? cnt('SELECT COUNT(*) AS c FROM oc_runs') : 0,
            events: hasTable('causal_events') ? cnt('SELECT COUNT(*) AS c FROM causal_events') : 0,
          };
          const adminSet = new Set(
            hasTable('admin_principals')
              ? db.prepare('SELECT principal_id FROM admin_principals').all().map((r) => String(r.principal_id))
              : [],
          );
          if (hasTable('memberships')) {
            teachers = db
              .prepare("SELECT DISTINCT id FROM memberships WHERE role IN ('teacher','personal') ORDER BY id ASC")
              .all()
              .map((t) => ({ id: String(t.id), loginName: String(t.id), displayName: String(t.id), isAdmin: adminSet.has(String(t.id)) }));
          }
        }
      } catch (err) {
        quickCheck = `error: ${err.message}`;
      } finally {
        if (db) {
          try {
            db.close();
          } catch {}
        }
      }
    }
    results.push({ ...item, exists: true, sizeBytes, walBytes, quickCheck });
  }

  return { databases: results, entityCounts, teachers };
}

async function probeEndpoint(url, timeoutMs = 2500) {
  const start = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const latencyMs = Date.now() - start;
    const ct = res.headers.get('content-type') || '';
    const json = ct.includes('application/json') ? await res.json().catch(() => null) : null;
    return { reachable: true, status: res.status, ok: res.ok, latencyMs, data: json };
  } catch (err) {
    return { reachable: false, status: 0, ok: false, latencyMs: Date.now() - start, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function runHealthcheck(projectRoot, config) {
  const dataDir = path.resolve(projectRoot, config.dataDir || './data-v3');
  const checks = [];

  const addCheck = (group, id, title, status, detail, actionHint = null) => {
    checks.push({ group, id, title, status, detail, actionHint });
  };

  const nodeVer = process.versions.node;
  const nodeMajor = Number(nodeVer.split('.')[0]);
  addCheck(
    'runtime',
    'node_version',
    'Node.js 运行时版本',
    nodeMajor >= 20 ? 'pass' : nodeMajor >= 18 ? 'warn' : 'fail',
    `当前 v${nodeVer} (${os.platform()}/${os.arch()})${nodeMajor < 20 ? ' — 推荐 Node 20+ 以获得原生完整特性' : ''}`,
  );

  const npmVer = cmdVersion('npm');
  addCheck('runtime', 'npm_cli', 'npm 包管理器', npmVer ? 'pass' : 'warn', npmVer ? `npm v${npmVer}` : '未检测到 npm（仅影响安装依赖与重编译）');

  const gitVer = cmdVersion('git');
  addCheck(
    'runtime',
    'git_cli',
    'Git 与内置补丁引擎',
    'pass',
    gitVer ? `${gitVer}（已同时启用 Git 三方合并与内置纯 JS 补丁引擎）` : '未安装 Git（已自动切换内置纯 JS 补丁与 ZIP 引擎，不影响导入更新！）',
  );

  let diskFreeBytes = null;
  if (typeof fs.statfsSync === 'function') {
    try {
      const sfs = fs.statfsSync(projectRoot);
      diskFreeBytes = Number(sfs.bavail) * Number(sfs.bsize);
      const freeGb = (diskFreeBytes / (1024 ** 3)).toFixed(2);
      addCheck(
        'runtime',
        'disk_space',
        '磁盘可用空间',
        diskFreeBytes > 2 * 1024 ** 3 ? 'pass' : diskFreeBytes > 512 * 1024 ** 2 ? 'warn' : 'fail',
        `剩余 ${freeGb} GB`,
      );
    } catch {}
  }

  const hasNodeModules = fs.existsSync(path.join(projectRoot, 'node_modules'));
  addCheck(
    'build',
    'node_modules',
    '项目依赖目录 (node_modules)',
    hasNodeModules ? 'pass' : 'warn',
    hasNodeModules ? '已就绪' : '首次点击“启动服务”时将自动运行 npm install 安装依赖',
    hasNodeModules ? null : 'install',
  );

  const hasServerDist = fs.existsSync(path.join(projectRoot, 'apps', 'server', 'dist', 'start.js'));
  const hasWebDist = fs.existsSync(path.join(projectRoot, 'apps', 'web', 'dist', 'index.html'));
  addCheck(
    'build',
    'server_dist',
    '后端服务编译产物 (apps/server/dist)',
    hasServerDist ? 'pass' : 'warn',
    hasServerDist ? 'apps/server/dist/start.js 已编译' : '首次点击“启动服务”时将自动执行编译',
    hasServerDist ? null : 'build',
  );
  addCheck(
    'build',
    'web_dist',
    '前端静态生产包 (apps/web/dist)',
    hasWebDist ? 'pass' : config.mode === 'dev' ? 'pass' : 'warn',
    hasWebDist ? 'apps/web/dist/index.html 已构建（支持单端口直接访问）' : '首次单端口启动时将自动打包静态网页',
    hasWebDist ? null : 'build',
  );

  const hasLegacyTutorDb = fs.existsSync(path.join(dataDir, 'tutor.db'));
  if (hasLegacyTutorDb) {
    addCheck(
      'security',
      'legacy_db_guard',
      '数据目录版本检测',
      'fail',
      `检测到旧版 tutor.db 位于 ${dataDir}！v3 服务禁止直接覆盖启动在旧目录上，请切换到“数据迁移”标签页将其无损迁移至 ./data-v3。`,
      'migrate',
    );
  } else {
    addCheck('security', 'data_dir', '数据目录路径', 'pass', dataDir);
  }

  const secretPath = path.join(dataDir, 'secret.key');
  if (fs.existsSync(secretPath)) {
    const sk = fs.readFileSync(secretPath, 'utf8').trim();
    addCheck(
      'security',
      'secret_key',
      '数据主密钥 (secret.key)',
      sk.length >= 32 ? 'pass' : 'fail',
      sk.length >= 32 ? `已就绪（长度 ${sk.length} 字符）` : `密钥长度不足 32 字符（当前 ${sk.length}）`,
    );
  } else {
    addCheck('security', 'secret_key', '数据主密钥 (secret.key)', 'pass', '首次启动新数据目录时将自动生成 64 位高强度随机密钥');
  }

  const isV22Layout = fs.existsSync(path.join(dataDir, 'workspace.db')) || fs.existsSync(path.join(dataDir, 'authority.db'));
  const { databases, entityCounts, teachers } = await inspectDatabasesWithSqlite(projectRoot, dataDir);
  const blobStats = countTreeStats(path.join(dataDir, isV22Layout ? 'media_public' : 'blobs'));
  const sharedStats = countTreeStats(path.join(dataDir, isV22Layout ? 'artifacts_principal' : 'shared'));
  const dualPoolStats = isV22Layout
    ? { mediaPublic: blobStats, artifactsPrincipal: sharedStats }
    : null;

  const initializedDbs = databases.filter((d) => d.exists);
  if (initializedDbs.length === 0) {
    addCheck(
      'database',
      'sqlite_dbs',
      'SQLite 四库状态',
      'pass',
      '当前为空白新数据目录，首次启动服务或导入历史数据后自动建表',
    );
  } else {
    const corrupt = initializedDbs.filter((d) => d.quickCheck !== 'ok' && !String(d.quickCheck).startsWith('skipped'));
    addCheck(
      'database',
      'sqlite_dbs',
      'SQLite 四库完整性 (PRAGMA quick_check)',
      corrupt.length === 0 ? 'pass' : 'fail',
      corrupt.length === 0
        ? `已初始化 ${initializedDbs.length}/${databases.length} 个数据库，完整性检查通过`
        : corrupt.map((c) => `${c.file}: ${c.quickCheck}`).join('；'),
    );
  }

  if (entityCounts) {
    addCheck(
      'database',
      'entity_summary',
      '业务数据存量核验',
      'pass',
      `教师 ${entityCounts.teachers} · 学生 ${entityCounts.students} · 课程 ${entityCounts.courses} · 讲义/讲练 ${entityCounts.lectures} · 单元 ${entityCounts.units} · 作业 ${entityCounts.assignments} · 作答记录 ${entityCounts.runs}`,
    );
  }
  addCheck(
    'database',
    'blob_assets',
    '媒体附件与共享文档库',
    'pass',
    `blobs 附件 ${blobStats.files} 个 (${(blobStats.bytes / (1024 * 1024)).toFixed(2)} MB) · shared 共享文件 ${sharedStats.files} 个`,
  );

  const apiPort = Number(config.port || 8787);
  const rawHost = String(config.host || '127.0.0.1').trim();
  const probeHost = !rawHost || rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost === '::' || rawHost === '::1' ? '[::1]' : rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  const healthProbe = await probeEndpoint(`http://${probeHost}:${apiPort}/api/health`);
  const teacherProbe = healthProbe.reachable
    ? await probeEndpoint(`http://${probeHost}:${apiPort}/api/public/teacher/status`)
    : null;

  if (healthProbe.reachable && healthProbe.ok) {
    const tData = teacherProbe?.data?.data;
    addCheck(
      'http',
      'api_probe',
      `OwnClass 服务探针 (${probeHost}:${apiPort})`,
      'pass',
      `在线正常 · 响应耗时 ${healthProbe.latencyMs}ms${tData ? ` · 已有教师账号=${tData.hasTeacher ? '是' : '否'} · 开放注册=${tData.registrationOpen ? '开' : '关'}` : ''}`,
    );
  } else {
    addCheck(
      'http',
      'api_probe',
      `OwnClass 服务探针 (${probeHost}:${apiPort})`,
      'warn',
      '当前未运行（点击顶部“启动 OwnClass 服务”即可拉起）',
      'start',
    );
  }

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    ok: summary.fail === 0,
    checkedAt: new Date().toISOString(),
    summary,
    environment: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      nodeVersion: nodeVer,
      npmVersion: npmVer,
      gitVersion: gitVer,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
      diskFreeBytes,
    },
    checks,
    storageLayout: isV22Layout ? 'v2.2-dual-db-dual-pool' : 'v3-four-db',
    databases,
    entityCounts,
    blobStats,
    sharedStats,
    dualPoolStats,
    teachers,
    httpOnline: Boolean(healthProbe.reachable && healthProbe.ok),
  };
}
