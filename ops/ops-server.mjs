#!/usr/bin/env node
/**
 * OwnClass v3 Visual Ops Control Center HTTP Server (`ops/ops-server.mjs`)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHealthcheck } from './healthcheck.mjs';
import {
  deleteBackup,
  exportBackupAsZip,
  listBackups,
  runHotBackup,
} from './hot-backup.mjs';
import {
  browseDirectories,
  generateCloudDeployFiles,
  OpsServiceSupervisor,
} from './service-manager.mjs';
import {
  applyUpdatePackage,
  listUpdateHistory,
  previewUpdatePackage,
  rollbackUpdate,
} from './zip-and-patch.mjs';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(OPS_DIR, '..');
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const SESSION_COOKIE = 'ownclass_ops_sess';

function parseCookies(cookieHeader = '') {
  const out = Object.create(null);
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(rawVal);
    } catch {
      out[name] = rawVal;
    }
  }
  return out;
}

function isLoopbackAddress(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function readRawBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`上传内容超过最大限制 (${Math.round(maxBytes / (1024 * 1024))} MB)`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readRawBody(req, 4 * 1024 * 1024);
  if (buf.length === 0) return {};
  return JSON.parse(buf.toString('utf8'));
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function openSystemBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

function validateConfigPatch(root, body) {
  const allowed = ['mode', 'port', 'webDevPort', 'host', 'adminIds', 'dataDir', 'autoBackup'];
  const objectWithKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every(key => keys.includes(key));
  const port = value => Number.isSafeInteger(value) && value > 0 && value <= 65535;
  if (!objectWithKeys(body, allowed) ||
      ('mode' in body && !['dev', 'prod'].includes(body.mode)) ||
      ('host' in body && !['127.0.0.1', '0.0.0.0', '::1', '::'].includes(body.host)) ||
      ['port', 'webDevPort'].some(key => key in body && !port(body[key])) ||
      ('adminIds' in body && (!Array.isArray(body.adminIds) || body.adminIds.length > 256 ||
        !body.adminIds.every(id => typeof id === 'string' && /^[a-zA-Z0-9._:@-]{1,128}$/.test(id)))) ||
      ('dataDir' in body && (typeof body.dataDir !== 'string' || !body.dataDir ||
        /[\x00-\x1f"$\`%]/.test(body.dataDir) ||
        path.dirname(path.resolve(root, body.dataDir)) === path.resolve(root, body.dataDir)))) {
    throw new Error('运维配置字段或取值无效。');
  }
  if ('autoBackup' in body) {
    const a = body.autoBackup;
    if (!objectWithKeys(a, ['enabled', 'intervalHours', 'keepCount']) ||
        ('enabled' in a && typeof a.enabled !== 'boolean') ||
        ('intervalHours' in a && !(Number.isFinite(a.intervalHours) && a.intervalHours >= 0.5 && a.intervalHours <= 168)) ||
        ('keepCount' in a && !(Number.isInteger(a.keepCount) && a.keepCount >= 2 && a.keepCount <= 100))) {
      throw new Error('自动备份参数无效。');
    }
  }
}

export function createOpsHttpServer({ projectRoot = PROJECT_ROOT, forceRequireAuth = false } = {}) {
  const supervisor = new OpsServiceSupervisor(projectRoot);
  const sessions = new Map();
  const failures = new Map();
  const ttl = 7 * 24 * 60 * 60 * 1000;
  const publicOrigin = process.env.OPS_PUBLIC_ORIGIN ? new URL(process.env.OPS_PUBLIC_ORIGIN).origin : null;
  const getBrowseRoots = () => {
    const dataRoots = [supervisor.config.dataDir || './data-v3', 'data', 'data-v3'].map(dir => path.resolve(projectRoot, dir));
    return [...new Set([...dataRoots, path.join(projectRoot, 'ops-data', 'backups')])];
  };
  const matchesToken = token => typeof token === 'string' && token.length > 0 && token.length <= 1024 &&
    crypto.timingSafeEqual(crypto.hash('sha256', token, 'buffer'), crypto.hash('sha256', supervisor.config.opsAccessToken, 'buffer'));
  const expire = (map, now) => { for (const [id, item] of map) if (item.expires <= now) map.delete(id); };
  const issueSession = secure => {
    if (sessions.size >= 256) sessions.delete(sessions.keys().next().value);
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, { expires: Date.now() + ttl });
    return SESSION_COOKIE + '=' + sid + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + ttl / 1000 + (secure ? '; Secure' : '');
  };
  const isRequestAuthorized = req => sessions.has(parseCookies(req.headers.cookie)[SESSION_COOKIE]) ||
    (/^Bearer /i.test(req.headers.authorization || '') && matchesToken(req.headers.authorization.slice(7)));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      const socketHost = req.socket.localAddress?.replace(/^::ffff:/, '') || '';
      const port = req.socket.localPort;
      const authorities = [socketHost, supervisor.config.opsBindHost].filter(host => host && !['0.0.0.0', '::'].includes(host));
      if (isLoopbackAddress(socketHost)) authorities.push('localhost');
      const origins = authorities.map(host => new URL('http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port).origin);
      if (publicOrigin) origins.unshift(publicOrigin);
      const expectedOrigin = origins.find(origin => new URL(origin).host === req.headers.host?.toLowerCase());
      if (!expectedOrigin || req.headers['sec-fetch-site'] === 'cross-site') {
        return sendJson(res, 403, { ok: false, error: '请求来源未获准访问运维控制台。' });
      }
      const secure = expectedOrigin.startsWith('https://');
      const now = Date.now();
      expire(sessions, now);
      if (!['GET', 'HEAD'].includes(method)) {
        if (req.headers.origin !== expectedOrigin) return sendJson(res, 403, { ok: false, error: '运维写操作需要同源请求。' });
        const upload = ['/ops-api/updates/preview', '/ops-api/updates/apply'].includes(pathname);
        if (upload ? req.headers['x-ownclass-ops-request'] !== '1' :
            (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 415, { ok: false, error: '运维请求的内容类型无效。' });
        }
      }

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(projectRoot, 'ops', 'ui', 'index.html'));
        const local = !forceRequireAuth && !publicOrigin && isLoopbackAddress(supervisor.config.opsBindHost) &&
          isLoopbackAddress(req.socket.remoteAddress) && !isRequestAuthorized(req);
        res.writeHead(200, {
          ...(local ? { 'set-cookie': issueSession(secure) } : {}),
          'content-security-policy': "frame-ancestors 'none'",
          'x-content-type-options': 'nosniff',
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': String(html.length),
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/auth-state') {
        const authorized = isRequestAuthorized(req);
        sendJson(res, 200, { ok: true, authorized, requireToken: !authorized });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/login') {
        expire(failures, now);
        const ip = req.socket.remoteAddress;
        const attempts = failures.get(ip);
        if (attempts?.count >= 5 || (!attempts && failures.size >= 1024)) {
          return sendJson(res, 429, { ok: false, error: '登录尝试过于频繁，请稍后重试。' }, { 'retry-after': '60' });
        }
        const body = await readJsonBody(req);
        if (!matchesToken(body?.token)) {
          failures.set(ip, { count: (attempts?.count ?? 0) + 1, expires: attempts?.expires ?? now + 60_000 });
          sendJson(res, 401, { ok: false, error: '运维访问口令不正确，请查看服务器启动终端或 ops-data/ops-config.json。' });
          return;
        }
        failures.delete(ip);
        sendJson(res, 200, { ok: true }, { 'set-cookie': issueSession(secure) });
        return;
      }

      if (!pathname.startsWith('/ops-api/')) {
        sendJson(res, 404, { ok: false, error: 'Not found' });
        return;
      }
      if (!isRequestAuthorized(req)) {
        sendJson(res, 401, { ok: false, requireToken: true, error: '云端远程访问需要输入运维控制台访问口令。' });
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/status') {
        const sinceSeq = Number(url.searchParams.get('since') || 0);
        sendJson(res, 200, {
          ok: true,
          status: supervisor.getStatus(),
          logs: supervisor.logs.filter((l) => l.seq > sinceSeq),
          latestSeq: supervisor.logSeq,
        });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/logs/clear') {
        supervisor.logs = [];
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/config') {
        const body = await readJsonBody(req);
        validateConfigPatch(projectRoot, body);
        supervisor.updateConfig(body);
        sendJson(res, 200, { ok: true, status: supervisor.getStatus(), config: supervisor.getStatus().config });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/token/rotate') {
        const nextToken = crypto.randomBytes(12).toString('hex');
        supervisor.updateConfig({ opsAccessToken: nextToken });
        sessions.clear();
        sendJson(res, 200, { ok: true, opsAccessToken: nextToken });
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/token/reveal') {
        sendJson(res, 200, { ok: true, opsAccessToken: supervisor.config.opsAccessToken });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/service/start') {
        const status = await supervisor.startService();
        sendJson(res, 200, { ok: true, status });
        return;
      }
      if (method === 'POST' && pathname === '/ops-api/service/stop') {
        const status = await supervisor.stopService();
        sendJson(res, 200, { ok: true, status });
        return;
      }
      if (method === 'POST' && pathname === '/ops-api/service/restart') {
        const status = await supervisor.restartService();
        sendJson(res, 200, { ok: true, status });
        return;
      }
      if (method === 'POST' && pathname === '/ops-api/tasks/install') {
        if (supervisor.activeTask) {
          sendJson(res, 409, { ok: false, error: `当前已有后台任务正在运行 (${supervisor.activeTask})，请等待完成后再试。` });
          return;
        }
        supervisor.runNpmInstall().catch((err) => {
          supervisor.appendLog('TASK', `npm install 执行失败: ${err?.message || String(err)}`);
        });
        sendJson(res, 202, { ok: true, message: '已在后台启动 npm install（已采用零 C++ 编译引擎），请在实时日志查看进度。' });
        return;
      }
      if (method === 'POST' && pathname === '/ops-api/tasks/build') {
        const body = await readJsonBody(req);
        if (supervisor.activeTask) {
          sendJson(res, 409, { ok: false, error: `当前已有后台任务正在运行 (${supervisor.activeTask})，请等待完成后再试。` });
          return;
        }
        const taskPromise = body.fastBackendOnly ? supervisor.runFastBackendBuild() : supervisor.runFullBuild();
        taskPromise.catch((err) => {
          supervisor.appendLog('TASK', `编译任务执行失败: ${err?.message || String(err)}`);
        });
        sendJson(res, 202, { ok: true, message: '已在后台启动项目编译任务，请在实时日志查看进度。' });
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/healthcheck') {
        const report = await runHealthcheck(projectRoot, supervisor.config);
        sendJson(res, 200, { ok: true, report });
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/updates/history') {
        sendJson(res, 200, { ok: true, history: listUpdateHistory(projectRoot) });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/updates/preview') {
        const filename = decodeURIComponent(req.headers['x-file-name'] || 'update.patch');
        const rawBuf = await readRawBody(req);
        const preview = previewUpdatePackage(projectRoot, filename, rawBuf);
        sendJson(res, 200, { ok: true, preview });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/updates/apply') {
        const filename = decodeURIComponent(req.headers['x-file-name'] || 'update.patch');
        const autoRebuild = req.headers['x-auto-rebuild'] === 'true';
        const rawBuf = await readRawBody(req);
        const result = applyUpdatePackage(projectRoot, filename, rawBuf);
        supervisor.appendLog('UPDATE', result.message);

        if (result.applied && autoRebuild) {
          const wasRunning = supervisor.isRunning();
          const needWeb = result.preview.needsWebBuild && supervisor.config.mode === 'prod';
          (async () => {
            try {
              if (needWeb) await supervisor.runFullBuild();
              else if (result.preview.needsBackendBuild) await supervisor.runFastBackendBuild();
              if (wasRunning) await supervisor.restartService();
            } catch (e) {
              supervisor.appendLog('UPDATE', `自动重编译/重启提示: ${e.message}`);
            }
          })();
        }
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/updates/rollback') {
        const body = await readJsonBody(req);
        const mf = rollbackUpdate(projectRoot, String(body.updateId || ''));
        supervisor.appendLog('UPDATE', `已回滚更新包 ${mf.filename} (${mf.updateId})`);
        sendJson(res, 200, { ok: true, manifest: mf });
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/backups') {
        sendJson(res, 200, {
          ok: true,
          backups: listBackups(projectRoot),
          autoBackup: supervisor.config.autoBackup,
        });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/backups/run') {
        const body = await readJsonBody(req);
        const mf = await runHotBackup(projectRoot, supervisor.config, {
          trigger: 'manual',
          note: String(body.note || ''),
        });
        supervisor.updateConfig({
          autoBackup: {
            ...supervisor.config.autoBackup,
            lastRunAt: mf.createdAt,
            lastBackupId: mf.backupId,
            lastError: null,
          },
        });
        supervisor.appendLog('BACKUP', `手动在线热备份成功: ${mf.backupId} (${mf.fileCount} 个文件)`);
        sendJson(res, 200, { ok: true, manifest: mf });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/ops-api/backups/') && pathname.endsWith('/download')) {
        const backupId = decodeURIComponent(pathname.split('/')[3] || '');
        const zipBuf = await exportBackupAsZip(projectRoot, backupId);
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${backupId}.zip"`,
          'content-length': String(zipBuf.length),
        });
        res.end(zipBuf);
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/backups/delete') {
        const body = await readJsonBody(req);
        const resDel = deleteBackup(projectRoot, String(body.backupId || ''));
        sendJson(res, 200, { ok: true, ...resDel });
        return;
      }

      if (method === 'GET' && pathname === '/ops-api/fs/browse') {
        const dirParam = url.searchParams.get('dir') || '';
        const listing = browseDirectories(projectRoot, dirParam, getBrowseRoots());
        sendJson(res, 200, { ok: true, listing });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/migrate') {
        const body = await readJsonBody(req);
        const report = await supervisor.runV2Migration({
          sourceDir: String(body.sourceDir || ''),
          targetDir: String(body.targetDir || './data-v3'),
          force: Boolean(body.force),
        });
        if (body.switchDataDirAfter !== false && report.status === 'VERIFIED_PASS') {
          supervisor.updateConfig({ dataDir: String(body.targetDir || './data-v3') });
        }
        sendJson(res, 200, { ok: true, report, status: supervisor.getStatus() });
        return;
      }

      if (method === 'POST' && pathname === '/ops-api/cloud/generate') {
        const generated = generateCloudDeployFiles(projectRoot, supervisor.config);
        supervisor.appendLog('CLOUD', `已生成 Linux systemd 与 crontab 配置文件至 ${generated.outputDir}`);
        sendJson(res, 200, { ok: true, generated });
        return;
      }

      sendJson(res, 404, { ok: false, error: `未知运维接口: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Disable short request timeouts so first-run `npm install + build` inside `/ops-api/service/start` never times out
  server.requestTimeout = 0;
  server.headersTimeout = 120_000;

  return { server, supervisor };
}

const isDirectMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectMain) {
  const args = process.argv.slice(2);
  const shouldOpen = args.includes('--open');
  const hostIdx = args.indexOf('--host');
  const portIdx = args.indexOf('--port');

  const { server, supervisor } = createOpsHttpServer();
  if (hostIdx >= 0 && args[hostIdx + 1]) {
    supervisor.updateConfig({ opsBindHost: args[hostIdx + 1] });
  }
  if (portIdx >= 0 && args[portIdx + 1]) {
    supervisor.updateConfig({ opsPort: Number(args[portIdx + 1]) });
  }

  const bindHost = supervisor.config.opsBindHost || '127.0.0.1';
  const bindPort = Number(supervisor.config.opsPort || 8799);

  server.listen(bindPort, bindHost, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
    const localUrl = `http://127.0.0.1:${actualPort}`;
    console.log('\n============================================================');
    console.log('  OwnClass v3 可视化运维控制台已启动！');
    console.log(`  本地浏览器访问地址: ${localUrl}`);
    if (!isLoopbackAddress(bindHost)) {
      console.log(`  云端远程绑定地址  : http://${bindHost}:${actualPort}`);
      console.log(`  远程访问安全口令  : ${supervisor.config.opsAccessToken}`);
    }
    console.log('  提示: 请保持此窗口开启；在网页中即可一键启停服务、导入补丁与备份数据。');
    console.log('============================================================\n');
    if (shouldOpen) openSystemBrowser(localUrl);
  });

  const gracefulExit = async () => {
    console.log('\n正在安全停止托管的 OwnClass 服务并退出运维控制台...');
    await supervisor.shutdownAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once('SIGINT', gracefulExit);
  process.once('SIGTERM', gracefulExit);
}
