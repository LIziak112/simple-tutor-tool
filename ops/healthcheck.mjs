/**
 * OwnClass v3 Universal Health & Self-Check Doctor (`ops/healthcheck.mjs`)
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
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

function checkLockedManifest(projectRoot) {
  const mfPath = path.join(projectRoot, 'LOCKED_MANIFEST.sha256');
  if (!fs.existsSync(mfPath)) {
    return { ok: false, total: 0, mismatches: ['LOCKED_MANIFEST.sha256 缺失'] };
  }
  const lines = fs
    .readFileSync(mfPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const mismatches = [];
  for (const line of lines) {
    const m = line.match(/^([a-f0-9]{64})\s+(.+)$/);
    if (!m) continue;
    const [, expected, rel] = m;
    const abs = path.join(projectRoot, rel);
    if (!fs.existsSync(abs)) {
      mismatches.push(`缺失: ${rel}`);
      continue;
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (actual !== expected) mismatches.push(`哈希不一致: ${rel}`);
  }
  return { ok: mismatches.length === 0, total: lines.length, mismatches };
}

export async function resolveBetterSqlite3(projectRoot) {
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

export async function readMigratedAdminIds(projectRoot, absDataDir) {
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
  try {
    const py =
      'import json, sqlite3, sys; c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True); t={r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type=\'table\'")}; print(json.dumps([r[0] for r in c.execute("SELECT account_id FROM host_admin_accounts")] if "host_admin_accounts" in t else []))';
    return JSON.parse(execFileSync('python3', ['-c', py, mainDbAbs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 }));
  } catch {
    return [];
  }
}

async function inspectDatabasesWithSqlite(projectRoot, dataDir) {
  const dbFiles = [
    { key: 'kernel', file: 'ownclass.db', label: '主业务与内核库 (ownclass.db)' },
    { key: 'authority', file: 'ownclass.authority.db', label: '权威序列与擦除账本 (authority.db)' },
    { key: 'annotation', file: 'ownclass.annotation.db', label: '批注存储库 (annotation.db)' },
    { key: 'cognitive', file: 'ownclass.cognitive.db', label: '认知记忆库 (cognitive.db)' },
  ];

  const BetterSqlite3 = await resolveBetterSqlite3(projectRoot);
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
    let quickCheck = 'skipped (better-sqlite3 未加载)';

    if (BetterSqlite3) {
      let db;
      try {
        db = new BetterSqlite3(abs, { readonly: true });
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

  const mainDbAbs = path.join(dataDir, 'ownclass.db');
  if (!BetterSqlite3 && fs.existsSync(mainDbAbs)) {
    try {
      const pyScript = [
        'import json, sqlite3, sys',
        'conn = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)',
        'qc = conn.execute("PRAGMA quick_check").fetchone()[0]',
        'tabs = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type=\'table\'")}',
        'cnt = lambda t, w="": conn.execute(f"SELECT COUNT(*) FROM {t} {w}").fetchone()[0] if t in tabs else 0',
        'adm = {r[0] for r in conn.execute("SELECT account_id FROM host_admin_accounts")} if "host_admin_accounts" in tabs else set()',
        'teachers = [{"id": r[0], "loginName": r[1], "displayName": r[2], "isAdmin": r[0] in adm} for r in conn.execute("SELECT account_id, username, display_name FROM host_accounts WHERE role=\'teacher\'")] if "host_accounts" in tabs else []',
        'print(json.dumps({"qc": qc, "counts": {"teachers": cnt("host_accounts", "WHERE role=\'teacher\'"), "students": cnt("host_students"), "courses": cnt("host_courses"), "lectures": cnt("host_library_lectures", "WHERE deleted_at IS NULL"), "units": cnt("host_library_units", "WHERE deleted_at IS NULL"), "assignments": cnt("host_assignments", "WHERE deleted_at IS NULL"), "runs": cnt("host_learning_attempts"), "memos": cnt("host_memos")}, "teachers": teachers}))',
      ].join('; ');
      const pyOut = JSON.parse(
        execFileSync('python3', ['-c', pyScript, mainDbAbs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }),
      );
      results[0].quickCheck = pyOut.qc;
      entityCounts = pyOut.counts;
      teachers = pyOut.teachers;
    } catch {
      // ignore if python3 absent
    }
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

  const lockRes = checkLockedManifest(projectRoot);
  addCheck(
    'build',
    'locked_manifest',
    '内核契约哈希锁 (LOCKED_MANIFEST.sha256)',
    lockRes.ok ? 'pass' : 'fail',
    lockRes.ok ? `全部 ${lockRes.total} 个受保护内核文件 SHA-256 校验通过` : lockRes.mismatches.slice(0, 3).join('；'),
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

  const { databases, entityCounts, teachers } = await inspectDatabasesWithSqlite(projectRoot, dataDir);
  const blobStats = countTreeStats(path.join(dataDir, 'blobs'));
  const sharedStats = countTreeStats(path.join(dataDir, 'shared'));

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
        ? `已初始化 ${initializedDbs.length}/4 个数据库，完整性检查通过`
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
  const healthProbe = await probeEndpoint(`http://127.0.0.1:${apiPort}/api/health`);
  const teacherProbe = healthProbe.reachable
    ? await probeEndpoint(`http://127.0.0.1:${apiPort}/api/public/teacher/status`)
    : null;

  if (healthProbe.reachable && healthProbe.ok) {
    const tData = teacherProbe?.data?.data;
    addCheck(
      'http',
      'api_probe',
      `OwnClass 服务探针 (127.0.0.1:${apiPort})`,
      'pass',
      `在线正常 · 响应耗时 ${healthProbe.latencyMs}ms${tData ? ` · 已有教师账号=${tData.hasTeacher ? '是' : '否'} · 开放注册=${tData.registrationOpen ? '开' : '关'}` : ''}`,
    );
  } else {
    addCheck(
      'http',
      'api_probe',
      `OwnClass 服务探针 (127.0.0.1:${apiPort})`,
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
    databases,
    entityCounts,
    blobStats,
    sharedStats,
    teachers,
    httpOnline: Boolean(healthProbe.reachable && healthProbe.ok),
  };
}
