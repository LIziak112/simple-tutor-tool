#!/usr/bin/env node
/**
 * OwnClass v3 Universal Ops CLI (`node ops/cli.mjs <command>`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runHealthcheck } from './healthcheck.mjs';
import { listBackups, restoreBackupSnapshot, runHotBackup } from './hot-backup.mjs';
import { generateCloudDeployFiles, loadOpsConfig, OpsServiceSupervisor } from './service-manager.mjs';
import { applyUpdatePackage } from './zip-and-patch.mjs';

const OPS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(OPS_DIR, '..');

function applyRuntimeOverrides(cfg, rest) {
  const next = { ...cfg };
  if (process.env.OWNCLASS_V22_DATA_DIR) next.dataDir = process.env.OWNCLASS_V22_DATA_DIR;
  else if (process.env.OWNCLASS_DATA_DIR) next.dataDir = process.env.OWNCLASS_DATA_DIR;
  if (process.env.HOST) next.host = process.env.HOST;
  if (process.env.PORT && Number.isFinite(Number(process.env.PORT))) next.port = Number(process.env.PORT);

  const dataIdx = rest.indexOf('--data');
  if (dataIdx >= 0 && rest[dataIdx + 1]) next.dataDir = rest[dataIdx + 1];
  const hostIdx = rest.indexOf('--host');
  if (hostIdx >= 0 && rest[hostIdx + 1]) next.host = rest[hostIdx + 1];
  const portIdx = rest.indexOf('--port');
  if (portIdx >= 0 && rest[portIdx + 1]) next.port = Number(rest[portIdx + 1]);
  return next;
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  if (cmd === 'restore') return restoreBackupSnapshot();

  const cfg = applyRuntimeOverrides(loadOpsConfig(PROJECT_ROOT), rest);

  if (cmd === 'panel') {
    const child = spawn(process.execPath, [path.join(OPS_DIR, 'ops-server.mjs'), ...rest], {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
    });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  if (cmd === 'start') {
    const sup = new OpsServiceSupervisor(PROJECT_ROOT);
    const modeIdx = rest.indexOf('--mode');
    const dataIdx = rest.indexOf('--data');
    const hostIdx = rest.indexOf('--host');
    const portIdx = rest.indexOf('--port');
    const patch = {};
    if (modeIdx >= 0 && rest[modeIdx + 1]) patch.mode = rest[modeIdx + 1];
    if (dataIdx >= 0 && rest[dataIdx + 1]) patch.dataDir = rest[dataIdx + 1];
    if (hostIdx >= 0 && rest[hostIdx + 1]) patch.host = rest[hostIdx + 1];
    if (portIdx >= 0 && rest[portIdx + 1]) patch.port = Number(rest[portIdx + 1]);
    if (Object.keys(patch).length > 0) sup.updateConfig(patch);

    const status = await sup.startService();
    console.log(`OwnClass 服务运行中: ${status.urls.base} (数据目录: ${sup.config.dataDir})`);
    const stop = async () => {
      await sup.shutdownAll();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return;
  }

  if (cmd === 'check') {
    const report = await runHealthcheck(PROJECT_ROOT, cfg);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n=== OwnClass v3 状态自检报告 (${report.checkedAt}) ===`);
      for (const c of report.checks) {
        const icon = c.status === 'pass' ? '[PASS]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
        console.log(`${icon} ${c.title}: ${c.detail}`);
      }
      console.log(`\n汇总: 通过=${report.summary.pass}，提示=${report.summary.warn}，异常=${report.summary.fail}`);
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'backup') {
    const noteIdx = rest.indexOf('--note');
    const note = noteIdx >= 0 && rest[noteIdx + 1] ? rest[noteIdx + 1] : '';
    const mf = await runHotBackup(PROJECT_ROOT, cfg, { trigger: rest.includes('--scheduled') ? 'scheduled' : 'manual', note });
    console.log(
      `[OK] 在线热备份完成: ${mf.backupId} | 文件数=${mf.fileCount} | 总大小=${(mf.totalBytes / (1024 * 1024)).toFixed(2)} MB | 方法=${mf.sqliteSnapshotMethod}`,
    );
    return;
  }

  if (cmd === 'list-backups') {
    const items = listBackups(PROJECT_ROOT);
    if (items.length === 0) {
      console.log('暂无热备份快照。');
      return;
    }
    for (const b of items) {
      console.log(`${b.backupId}  ${b.createdAt}  [${b.trigger}]  ${(b.totalBytes / (1024 * 1024)).toFixed(2)} MB  (${b.fileCount} files)`);
    }
    return;
  }

  if (cmd === 'apply-update') {
    const pkgPath = rest[0];
    if (!pkgPath || !fs.existsSync(pkgPath)) throw new Error('用法: node ops/cli.mjs apply-update <file.patch|file.zip>');
    const res = applyUpdatePackage(PROJECT_ROOT, path.basename(pkgPath), fs.readFileSync(pkgPath));
    console.log(`[OK] ${res.message}`);
    return;
  }

  if (cmd === 'cutover-v22') {
    const child = spawn('/bin/sh', [path.join(OPS_DIR, 'cutover-8787.sh'), ...rest], {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
    });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  if (cmd === 'generate-cloud') {
    const gen = generateCloudDeployFiles(PROJECT_ROOT, cfg);
    console.log(`[OK] 已生成云端 systemd 与 crontab 部署配置至: ${gen.outputDir}`);
    console.log(`\n一键安装命令:\n${gen.installCommand}\n`);
    return;
  }

  console.log(`OwnClass v3 通用运维工具用法:
  node ops/cli.mjs panel [--open] [--host 0.0.0.0]   启动可视化运维网页控制台
  node ops/cli.mjs start [--mode prod|dev]           启动 OwnClass 服务
  node ops/cli.mjs check [--json]                    执行全维度环境、数据库与接口自检
  node ops/cli.mjs backup [--note "说明"]            执行零停机 SQLite + 附件在线热备份
  node ops/cli.mjs list-backups                      查看所有热备份快照
  node ops/cli.mjs restore                         旧版恢复已停用，请使用教师端「设置 → 备份与恢复」
  node ops/cli.mjs apply-update <patch-or-zip>       导入 .patch 或增量 .zip 更新包（自动建立回滚点）
  node ops/cli.mjs cutover-v22 [args...]             执行 :8787 v2.2 3x 磁盘预检、只读洗库、双站 Cookie 抽测与 1 分钟回滚切流
  node ops/cli.mjs generate-cloud                    生成 Linux 云端 systemd 与定时热备份 crontab 配置`);
}

main().catch((err) => {
  console.error('[ERROR]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
