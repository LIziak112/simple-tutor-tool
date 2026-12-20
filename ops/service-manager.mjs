/**
 * OwnClass v3 Cross-Platform Process Supervisor, Task Runner, Migrator & Cloud Script Generator
 *
 * Supports Windows, macOS, and Linux Cloud VPS seamlessly.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readMigratedAdminIds } from './healthcheck.mjs';
import { runHotBackup } from './hot-backup.mjs';

function defaultDataDir(projectRoot) {
  if (fs.existsSync(path.join(projectRoot, 'data-v22', 'workspace.db'))) return './data-v22';
  if (fs.existsSync(path.join(projectRoot, 'data-v3'))) return './data-v3';
  if (fs.existsSync(path.join(projectRoot, 'data', 'ownclass.db'))) return './data';
  return './data-v3';
}

export function loadOpsConfig(projectRoot) {
  const opsDir = path.join(projectRoot, 'ops-data');
  fs.mkdirSync(opsDir, { recursive: true });
  const cfgPath = path.join(opsDir, 'ops-config.json');

  const defaults = {
    mode: 'prod',
    dataDir: defaultDataDir(projectRoot),
    host: '127.0.0.1',
    port: 8787,
    publicUrl: process.env.PUBLIC_URL || '',
    webDevPort: 5173,
    adminIds: [],
    opsPort: Number(process.env.OPS_PORT || 8799),
    opsBindHost: process.env.OPS_HOST || '127.0.0.1',
    opsAccessToken: '',
    autoBackup: {
      enabled: true,
      intervalHours: 6,
      keepCount: 14,
      lastRunAt: null,
      lastBackupId: null,
      lastError: null,
    },
  };

  let loaded = {};
  if (fs.existsSync(cfgPath)) {
    try {
      loaded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      loaded = {};
    }
  }
  const merged = {
    ...defaults,
    ...loaded,
    autoBackup: { ...defaults.autoBackup, ...(loaded.autoBackup || {}) },
  };
  if (!merged.opsAccessToken) {
    merged.opsAccessToken = crypto.randomBytes(12).toString('hex');
    saveOpsConfig(projectRoot, merged);
  }
  return merged;
}

function saveOpsConfig(projectRoot, nextConfig) {
  const opsDir = path.join(projectRoot, 'ops-data');
  fs.mkdirSync(opsDir, { recursive: true });
  const cfgPath = path.join(opsDir, 'ops-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(nextConfig, null, 2), 'utf8');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(cfgPath, 0o600);
    } catch {}
  }
  return nextConfig;
}

function ensureSecretKey(absDataDir) {
  fs.mkdirSync(absDataDir, { recursive: true });
  const secretPath = path.join(absDataDir, 'secret.key');
  if (!fs.existsSync(secretPath)) {
    fs.writeFileSync(secretPath, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const key = fs.readFileSync(secretPath, 'utf8').trim();
  if (key.length < 32) {
    const upgraded = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretPath, upgraded, { mode: 0o600 });
    return upgraded;
  }
  return key;
}

/**
 * Self-heals leftover broken `node_modules/better-sqlite3` (from an interrupted node-gyp attempt)
 * and detects whether `.bin/tsc` & `.bin/vite` are both properly linked.
 */
function inspectAndCleanDependencies(projectRoot, logFn) {
  const localBs3Pkg = path.join(projectRoot, 'packages', 'better-sqlite3', 'package.json');
  const nmBs3 = path.join(projectRoot, 'node_modules', 'better-sqlite3');
  if (fs.existsSync(localBs3Pkg) && fs.existsSync(nmBs3)) {
    // If `node_modules/better-sqlite3/binding.gyp` exists, it's a leftover upstream C++ package from a failed install!
    if (fs.existsSync(path.join(nmBs3, 'binding.gyp'))) {
      logFn?.('SYS', '检测到上次失败残留的原生编译版 better-sqlite3 目录，正在自动清理并切换为内置零编译引擎...');
      fs.rmSync(nmBs3, { recursive: true, force: true });
    }
  }

  const pkgLock = path.join(projectRoot, 'package-lock.json');
  if (fs.existsSync(localBs3Pkg) && fs.existsSync(pkgLock)) {
    try {
      const lockTxt = fs.readFileSync(pkgLock, 'utf8');
      if (lockTxt.includes('registry.npmjs.org/better-sqlite3')) {
        logFn?.('SYS', '正在清理旧版 package-lock.json 中的原生 better-sqlite3 缓存引用...');
        fs.rmSync(pkgLock, { force: true });
      }
    } catch {}
  }

  const binExt = process.platform === 'win32' ? '.cmd' : '';
  const hasTsc = fs.existsSync(path.join(projectRoot, 'node_modules', '.bin', `tsc${binExt}`));
  const hasVite =
    fs.existsSync(path.join(projectRoot, 'node_modules', '.bin', `vite${binExt}`)) ||
    fs.existsSync(path.join(projectRoot, 'apps', 'web', 'node_modules', '.bin', `vite${binExt}`));
  const hasBs3Adapter = fs.existsSync(path.join(projectRoot, 'node_modules', 'better-sqlite3', 'lib', 'index.js'));

  return { ready: hasTsc && hasVite && hasBs3Adapter, hasTsc, hasVite, hasBs3Adapter };
}

export function terminateChildGracefully(child, escalationMs = 20_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let expiry;
    const onExit = () => {
      clearTimeout(escalation);
      clearTimeout(expiry);
      resolve();
    };
    const signalGroup = (signal) => {
      try { process.kill(-child.pid, signal); }
      catch { child.kill(signal); }
    };
    const taskkill = (force) => {
      spawn('taskkill', ['/pid', String(child.pid), '/T', ...(force ? ['/F'] : [])], {
        stdio: 'ignore', windowsHide: true,
      }).on('error', () => child.kill(force ? 'SIGKILL' : 'SIGTERM'));
    };
    const escalation = setTimeout(() => {
      expiry = setTimeout(() => {
        child.removeListener('exit', onExit);
        reject(new Error('服务未能在等待时间内退出，请检查运行日志。'));
      }, 4000);
      if (process.platform === 'win32') taskkill(true);
      else signalGroup('SIGKILL');
    }, escalationMs);
    child.once('exit', onExit);
    if (process.platform !== 'win32') signalGroup('SIGTERM');
    else if (child.connected) child.send({ type: 'ownclass.shutdown' }, () => {});
    else taskkill(false);
  });
}

export class OpsServiceSupervisor {
  constructor(projectRoot) {
    this.projectRoot = path.resolve(projectRoot);
    this.config = loadOpsConfig(this.projectRoot);
    this.serverProc = null;
    this.webProc = null;
    this.startedAt = null;
    this.activeTask = null;
    this.lastMigrationReport = null;
    this.logs = [];
    this.logSeq = 0;
    this.schedulerTimer = null;
    this._autoSeedAdminIdsIfEmpty().catch((err) => {
      this.appendLog('SYS', `自动读取管理员账号列表失败: ${err?.message || String(err)}`);
    });
    this._setupScheduler();
  }

  async _autoSeedAdminIdsIfEmpty() {
    if (Array.isArray(this.config.adminIds) && this.config.adminIds.length > 0) return;
    const absDataDir = path.resolve(this.projectRoot, this.config.dataDir || './data-v3');
    const discovered = await readMigratedAdminIds(this.projectRoot, absDataDir);
    if (discovered.length > 0 && (!this.config.adminIds || this.config.adminIds.length === 0)) {
      this.updateConfig({ adminIds: discovered });
      this.appendLog('SYS', `已自动从数据库中识别并挂载 ${discovered.length} 位系统管理员账号。`);
    }
  }

  appendLog(source, line) {
    const clean = String(line ?? '').replace(/\r?\n$/, '');
    if (!clean) return;
    this.logSeq += 1;
    this.logs.push({
      seq: this.logSeq,
      ts: new Date().toISOString(),
      source,
      text: clean,
    });
    if (this.logs.length > 1000) {
      this.logs.splice(0, this.logs.length - 1000);
    }
  }

  _wireStreamLogs(stream, source) {
    if (!stream) return;
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? '';
      for (const p of parts) this.appendLog(source, p);
    });
    stream.on('end', () => {
      if (buf.trim()) this.appendLog(source, buf);
    });
  }

  isRunning() {
    return Boolean(this.serverProc && this.serverProc.exitCode === null);
  }

  getStatus() {
    const { opsAccessToken, ...displayConfig } = this.config;
    const running = this.isRunning();
    const webRunning = Boolean(this.webProc && this.webProc.exitCode === null);
    const port = Number(this.config.port || 8787);
    const webPort = Number(this.config.webDevPort || 5173);
    const entryPort = this.config.mode === 'dev' && webRunning ? webPort : port;

    return {
      running,
      webRunning,
      pid: running ? this.serverProc.pid : null,
      webPid: webRunning ? this.webProc.pid : null,
      startedAt: running ? this.startedAt : null,
      activeTask: this.activeTask,
      config: {
        ...displayConfig,
        opsAccessTokenMasked: opsAccessToken
          ? `${this.config.opsAccessToken.slice(0, 4)}••••${this.config.opsAccessToken.slice(-4)}`
          : '',
      },
      urls: (() => {
        const h = String(this.config.host || '127.0.0.1').trim();
        const connectHost = !h || h === '0.0.0.0' ? '127.0.0.1' : h === '::' || h === '::1' ? '[::1]' : h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
        return {
          base: `http://${connectHost}:${entryPort}`,
          student: `http://${connectHost}:${entryPort}/s`,
          personal: `http://${connectHost}:${entryPort}/p`,
          teacher: `http://${connectHost}:${entryPort}/t`,
          admin: `http://${connectHost}:${entryPort}/a`,
          apiHealth: `http://${connectHost}:${port}/api/health`,
        };
      })(),
      lastMigrationReport: this.lastMigrationReport,
    };
  }

  updateConfig(patch) {
    const next = {
      ...this.config,
      ...patch,
      autoBackup: {
        ...this.config.autoBackup,
        ...(patch.autoBackup || {}),
      },
    };
    if (next.port) next.port = Number(next.port);
    if (next.webDevPort) next.webDevPort = Number(next.webDevPort);
    if (Array.isArray(patch.adminIds)) {
      next.adminIds = patch.adminIds.map((s) => String(s).trim()).filter(Boolean);
    }
    this.config = saveOpsConfig(this.projectRoot, next);
    this._setupScheduler();
    return this.config;
  }

  _setupScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (!this.config.autoBackup?.enabled) return;
    this.schedulerTimer = setInterval(async () => {
      if (!this.config.autoBackup?.enabled || this.activeTask) return;
      const intervalMs = Math.max(0.5, Number(this.config.autoBackup.intervalHours || 6)) * 3600_000;
      const lastMs = this.config.autoBackup.lastRunAt ? Date.parse(this.config.autoBackup.lastRunAt) : 0;
      if (Date.now() - lastMs < intervalMs) return;
      const baseDataDir = path.resolve(this.projectRoot, this.config.dataDir || './data-v3');
      if (!fs.existsSync(path.join(baseDataDir, 'workspace.db')) && !fs.existsSync(path.join(baseDataDir, 'ownclass.db'))) return;
      try {
        const mf = await runHotBackup(this.projectRoot, this.config, {
          trigger: 'scheduled',
          note: `每 ${this.config.autoBackup.intervalHours} 小时定时热备份`,
        });
        this.config.autoBackup.lastRunAt = mf.createdAt;
        this.config.autoBackup.lastBackupId = mf.backupId;
        this.config.autoBackup.lastError = null;
        saveOpsConfig(this.projectRoot, this.config);
        this.appendLog('BACKUP', `定时热备份完成: ${mf.backupId} (${(mf.totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
      } catch (err) {
        this.config.autoBackup.lastError = err.message;
        saveOpsConfig(this.projectRoot, this.config);
        this.appendLog('BACKUP', `定时热备份失败: ${err.message}`);
      }
    }, 60_000);
    this.schedulerTimer.unref?.();
  }

  runNpmCommand(args, label) {
    if (this.activeTask) {
      throw new Error(`当前已有任务正在执行：${this.activeTask.title}`);
    }
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'npm.cmd' : 'npm';
    const taskId = `task_${Date.now()}`;
    this.activeTask = { id: taskId, kind: args.join(' '), title: label, startedAt: new Date().toISOString() };
    this.appendLog('TASK', `▶ 开始执行：${label} (${cmd} ${args.join(' ')})`);

    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: this.projectRoot,
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
        shell: isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._wireStreamLogs(child.stdout, 'BUILD');
      this._wireStreamLogs(child.stderr, 'BUILD');
      child.on('error', (err) => {
        this.activeTask = null;
        this.appendLog('TASK', `✖ 执行异常：${err.message}`);
        reject(err);
      });
      child.on('exit', (code) => {
        this.activeTask = null;
        if (code === 0) {
          this.appendLog('TASK', `✔ 完成：${label}`);
          resolve({ ok: true, code: 0 });
        } else {
          const msg = `${label} 退出码为 ${code}，请查看日志面板定位原因。`;
          this.appendLog('TASK', `✖ 失败：${msg}`);
          reject(new Error(msg));
        }
      });
    });
  }

  async runFullBuild() {
    const depState = inspectAndCleanDependencies(this.projectRoot, (s, l) => this.appendLog(s, l));
    if (!depState.ready) {
      await this.runNpmInstall();
    }
    await this.runNpmCommand(['run', 'build'], '编译后端与核心包 (npm run build)');
    await this.runNpmCommand(['--workspace', 'web', 'run', 'build'], '打包前端网页静态资源 (vite build)');
    return { ok: true };
  }

  async runFastBackendBuild() {
    const depState = inspectAndCleanDependencies(this.projectRoot, (s, l) => this.appendLog(s, l));
    if (!depState.ready) {
      await this.runNpmInstall();
    }
    await this.runNpmCommand(['run', 'build'], '快速重编译后端与核心包');
    return { ok: true };
  }

  async runNpmInstall() {
    inspectAndCleanDependencies(this.projectRoot, (s, l) => this.appendLog(s, l));
    await this.runNpmCommand(['install'], '安装/更新项目依赖 (npm install，零 C++ 编译)');
    return { ok: true };
  }

  async runV2Migration({ sourceDir, targetDir, force = false }) {
    if (this.activeTask) {
      throw new Error(`当前已有任务正在执行：${this.activeTask.title}`);
    }
    const absSrc = path.resolve(this.projectRoot, sourceDir);
    const absDst = path.resolve(this.projectRoot, targetDir);
    if (!fs.existsSync(path.join(absSrc, 'tutor.db'))) {
      throw new Error(`未在源目录中找到 tutor.db：${absSrc}（请选择包含 tutor.db 和 blobs 的旧版 data 目录）`);
    }
    const depState = inspectAndCleanDependencies(this.projectRoot, (s, l) => this.appendLog(s, l));
    if (!depState.ready) {
      await this.runNpmInstall();
    }
    const serverDist = path.join(this.projectRoot, 'apps', 'server', 'dist', 'v3-app.js');
    if (!fs.existsSync(serverDist)) {
      await this.runFastBackendBuild();
    }

    this.activeTask = {
      id: `mig_${Date.now()}`,
      kind: 'migrate-v2-to-v3',
      title: `正在迁移历史数据 (${absSrc} -> ${absDst})`,
      startedAt: new Date().toISOString(),
    };
    this.appendLog('MIGRATE', `▶ 启动 v2 -> v3 离线无损迁移：源=${absSrc} -> 目标=${absDst}`);

    const args = ['scripts/migrate-v2-to-v3.mjs', '--source', absSrc, '--target', absDst];
    if (force) args.push('--force');

    return new Promise((resolve, reject) => {
      let outText = '';
      const child = spawn(process.execPath, args, {
        cwd: this.projectRoot,
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (chunk) => {
        outText += chunk.toString('utf8');
      });
      this._wireStreamLogs(child.stderr, 'MIGRATE');
      child.on('error', (err) => {
        this.activeTask = null;
        this.appendLog('MIGRATE', `✖ 迁移进程启动失败: ${err.message}`);
        reject(err);
      });
      child.on('exit', (code) => {
        this.activeTask = null;
        if (code !== 0) {
          this.appendLog('MIGRATE', `✖ 迁移未通过 (退出码 ${code})`);
          reject(new Error(`迁移脚本返回退出码 ${code}，请查看下方日志详情。`));
          return;
        }
        try {
          const report = JSON.parse(outText.trim());
          this.lastMigrationReport = report;
          this.appendLog(
            'MIGRATE',
            `✔ 迁移完成！对账状态=${report.status}，共导入 ${report.migratedRuns} 次作答、${report.blobStats?.verified ?? 0} 个附件 Blob`,
          );
          resolve(report);
        } catch (err) {
          reject(new Error(`迁移完成但解析报告失败: ${err.message}`));
        }
      });
    });
  }

  async startService() {
    if (this.isRunning()) {
      return this.getStatus();
    }
    const absDataDir = path.resolve(this.projectRoot, this.config.dataDir || './data-v3');
    if (fs.existsSync(path.join(absDataDir, 'tutor.db'))) {
      throw new Error(
        `检测到目录 ${absDataDir} 内含有旧版 tutor.db！请先切换到“数据迁移”页将其迁移至 ./data-v3，避免破坏旧数据。`,
      );
    }

    // Check completeness of node_modules (.bin/tsc, .bin/vite, and zero-build better-sqlite3 workspace link)
    const depState = inspectAndCleanDependencies(this.projectRoot, (s, l) => this.appendLog(s, l));
    if (!depState.ready) {
      this.appendLog('SYS', '检测到依赖未完整就绪（如首次运行或修复残留依赖），正在自动执行 npm install...');
      await this.runNpmInstall();
    }

    await this._autoSeedAdminIdsIfEmpty();

    const isV22Data = fs.existsSync(path.join(absDataDir, 'workspace.db'));
    const v22ServerJs = path.join(this.projectRoot, 'apps', 'server', 'v22', 'server.mjs');
    const startJs = path.join(this.projectRoot, 'apps', 'server', 'dist', 'start.js');
    const webDistHtml = path.join(this.projectRoot, 'apps', 'web', 'dist', 'index.html');

    if (!isV22Data && !fs.existsSync(startJs)) {
      this.appendLog('SYS', '检测到后端尚未编译，正在自动执行编译...');
      if (this.config.mode === 'prod' && !fs.existsSync(webDistHtml)) {
        await this.runFullBuild();
      } else {
        await this.runFastBackendBuild();
      }
    } else if (this.config.mode === 'prod' && !fs.existsSync(webDistHtml)) {
      this.appendLog('SYS', '单端口标准模式需要前端静态产物 apps/web/dist，正在自动打包网页...');
      await this.runNpmCommand(['--workspace', 'web', 'run', 'build'], '打包前端网页静态资源 (vite build)');
    }

    const secretKey = ensureSecretKey(absDataDir);
    const port = Number(this.config.port || 8787);
    const host = this.config.host || '127.0.0.1';

    const env = {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      NODE_ENV: this.config.mode === 'prod' ? 'production' : 'development',
      HOST: host,
      PORT: String(port),
      OWNCLASS_DATA_DIR: absDataDir,
      OWNCLASS_SECRET_KEY: secretKey,
      OWNCLASS_ADMIN_IDS: (this.config.adminIds || []).join(','),
      ...(String(this.config.publicUrl || process.env.PUBLIC_URL || '').trim()
        ? { PUBLIC_URL: String(this.config.publicUrl || process.env.PUBLIC_URL).trim() }
        : {}),
    };

    this.appendLog('SYS', `▶ 正在启动 OwnClass 服务 (模式=${this.config.mode}，地址=http://${host}:${port}，数据目录=${absDataDir})`);
    const srv = spawn(process.execPath, isV22Data ? [v22ServerJs, absDataDir] : [startJs], {
      cwd: this.projectRoot,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    this.serverProc = srv;
    this.startedAt = new Date().toISOString();
    this._wireStreamLogs(srv.stdout, 'API');
    this._wireStreamLogs(srv.stderr, 'API');
    srv.on('exit', (code, sig) => {
      this.appendLog('SYS', `■ OwnClass 后端服务已退出 (code=${code ?? 'null'}, signal=${sig ?? 'none'})`);
      if (this.serverProc === srv) {
        this.serverProc = null;
        this.startedAt = null;
      }
    });

    if (this.config.mode === 'dev') {
      const isWin = process.platform === 'win32';
      const npmCmd = isWin ? 'npm.cmd' : 'npm';
      const webPort = Number(this.config.webDevPort || 5173);
      const webChild = spawn(npmCmd, ['--workspace', 'web', 'run', 'dev', '--', '--port', String(webPort)], {
        cwd: this.projectRoot,
        env: {
          ...env,
          DEV_API_PROXY_TARGET: `http://${this.config.host === '::1' || this.config.host === '::' ? '[::1]' : '127.0.0.1'}:${port}`,
        },
        shell: isWin,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.webProc = webChild;
      this._wireStreamLogs(webChild.stdout, 'WEB');
      this._wireStreamLogs(webChild.stderr, 'WEB');
      webChild.on('exit', (code) => {
        this.appendLog('SYS', `■ Vite 前端开发服务器已退出 (code=${code ?? 'null'})`);
        if (this.webProc === webChild) this.webProc = null;
      });
    }

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (!this.isRunning()) {
        throw new Error('OwnClass 服务启动后立即退出，请查看实时日志定位原因（常见原因：端口被占用）。');
      }
      try {
        const rawH = String(this.config.host || '127.0.0.1').trim();
        const probeHost = !rawH || rawH === '0.0.0.0' ? '127.0.0.1' : rawH === '::' || rawH === '::1' ? '[::1]' : rawH.includes(':') && !rawH.startsWith('[') ? `[${rawH}]` : rawH;
        const res = await fetch(`http://${probeHost}:${port}/api/health`);
        if (res.ok) {
          this.appendLog('SYS', `✔ OwnClass 服务已就绪：http://${probeHost}:${port}`);
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    return this.getStatus();
  }

  async stopService() {
    const pWeb = this.webProc;
    const pSrv = this.serverProc;
    await Promise.all([terminateChildGracefully(pWeb), terminateChildGracefully(pSrv)]);
    this.appendLog('SYS', '■ 服务已安全停止。');
    return this.getStatus();
  }

  async restartService() {
    await this.stopService();
    return this.startService();
  }

  async shutdownAll() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    await this.stopService();
  }
}

export function browseDirectories(projectRoot, requestedDir, allowedRoots) {
  const roots = allowedRoots.filter(dir => fs.existsSync(dir)).map(dir => fs.realpathSync(dir));
  if (!requestedDir) {
    return { current: '', parent: null, entries: [...new Set(roots)].map(dir => ({ name: dir, path: dir })) };
  }
  const target = fs.realpathSync(path.resolve(projectRoot, requestedDir));
  const root = roots.find(dir => dir === target || target.startsWith(dir + path.sep));
  if (!root || !fs.statSync(target).isDirectory()) throw new Error('仅可浏览已配置的数据与备份目录。');
  const parent = root === target ? null : path.dirname(target);
  const entries = [];
  for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(target, ent.name);
    let hasTutorDb = false;
    let hasOwnclassDb = false;
    try {
      hasTutorDb = fs.existsSync(path.join(full, 'tutor.db'));
      hasOwnclassDb = fs.existsSync(path.join(full, 'ownclass.db'));
    } catch {}
    entries.push({ name: ent.name, path: full, hasTutorDb, hasOwnclassDb });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return {
    current: target,
    parent,
    hasTutorDb: fs.existsSync(path.join(target, 'tutor.db')),
    hasOwnclassDb: fs.existsSync(path.join(target, 'ownclass.db')),
    entries,
  };
}

export function generateCloudDeployFiles(projectRoot, config) {
  const nodeBin = process.execPath;
  const absDataDir = path.resolve(projectRoot, config.dataDir || './data-v3');
  const secretKey = ensureSecretKey(absDataDir);
  const user = os.userInfo().username || 'root';
  const port = Number(config.port || 8787);
  const opsPort = Number(config.opsPort || 8799);
  const adminCsv = (config.adminIds || []).join(',');
  const publicUrl = String(config.publicUrl ?? process.env.PUBLIC_URL ?? '').trim();
  const publicUrlLine = publicUrl
    ? `Environment=PUBLIC_URL=${publicUrl}`
    : '# Environment=PUBLIC_URL=https://www.ownclass.top';
  const intervalHours = Math.max(1, Math.min(24, Math.round(Number(config.autoBackup?.intervalHours || 6))));

  const ownclassService = `[Unit]
Description=OwnClass v3 Production Service
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${projectRoot}
Environment=NODE_NO_WARNINGS=1
Environment=NODE_ENV=production
Environment=HOST=0.0.0.0
Environment=PORT=${port}
Environment=OWNCLASS_DATA_DIR=${absDataDir}
Environment=OWNCLASS_SECRET_KEY=${secretKey}
Environment=OWNCLASS_ADMIN_IDS=${adminCsv}
# Public HTTPS origin used for CSRF validation, PWA capability detection, and student share links:
${publicUrlLine}
ExecStart=${nodeBin} ${fs.existsSync(path.join(absDataDir, 'workspace.db')) ? `${path.join(projectRoot, 'apps/server/v22/server.mjs')} ${absDataDir}` : path.join(projectRoot, 'apps/server/dist/start.js')}
TimeoutStopSec=25
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
`;

  const opsPanelService = `[Unit]
Description=OwnClass v3 Visual Ops Control Panel
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${projectRoot}
Environment=NODE_NO_WARNINGS=1
Environment=OPS_HOST=0.0.0.0
Environment=OPS_PORT=${opsPort}
ExecStart=${nodeBin} ${path.join(projectRoot, 'ops/ops-server.mjs')}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;

  const cronLine = `0 */${intervalHours} * * * cd "${projectRoot}" && "${nodeBin}" "${path.join(projectRoot, 'ops/cli.mjs')}" backup >> "${path.join(projectRoot, 'ops-data/cron-backup.log')}" 2>&1`;

  const outDir = path.join(projectRoot, 'ops-data', 'cloud-deploy');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'ownclass.service'), ownclassService, 'utf8');
  fs.writeFileSync(path.join(outDir, 'ownclass-ops.service'), opsPanelService, 'utf8');
  fs.writeFileSync(path.join(outDir, 'ownclass-backup.cron'), cronLine + '\n', 'utf8');

  return {
    outputDir: outDir,
    ownclassService,
    opsPanelService,
    cronLine,
    installCommand: `sudo cp "${outDir}/ownclass.service" "${outDir}/ownclass-ops.service" /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now ownclass ownclass-ops && (crontab -l 2>/dev/null | grep -v 'ops/cli.mjs" backup'; cat "${outDir}/ownclass-backup.cron") | crontab -`,
  };
}
