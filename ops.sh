#!/usr/bin/env bash
# OwnClass v3 本地与云服务器 (Linux/macOS) 通用运维入口脚本
set -euo pipefail
cd "$(dirname "$0")"

ACTION="${1:-panel}"
shift || true

case "$ACTION" in
  panel)
    exec node ops/ops-server.mjs --open "$@"
    ;;
  cloud-panel)
    exec node ops/ops-server.mjs --host 0.0.0.0 "$@"
    ;;
  start)
    exec node ops/cli.mjs start "$@"
    ;;
  check)
    exec node ops/cli.mjs check "$@"
    ;;
  backup)
    exec node ops/cli.mjs backup "$@"
    ;;
  list-backups)
    exec node ops/cli.mjs list-backups "$@"
    ;;
  restore)
    exec node ops/cli.mjs restore "$@"
    ;;
  apply-update)
    exec node ops/cli.mjs apply-update "$@"
    ;;
  install-cloud)
    node ops/cli.mjs generate-cloud
    echo ""
    echo "正在写入 systemd 服务与 crontab 定时热备份..."
    sudo cp ops-data/cloud-deploy/ownclass.service ops-data/cloud-deploy/ownclass-ops.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now ownclass ownclass-ops
    (crontab -l 2>/dev/null | grep -v 'ops/cli.mjs" backup' || true; cat ops-data/cloud-deploy/ownclass-backup.cron) | crontab -
    echo "[完成] 云端服务 ownclass、可视化控制台 ownclass-ops 与定时热备份均已启用！"
    ;;
  *)
    node ops/cli.mjs help
    ;;
esac
