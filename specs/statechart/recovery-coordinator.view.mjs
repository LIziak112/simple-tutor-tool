export const recoveryCoordinatorInvariants = [
  {
    id: 'INV-REC-1',
    promiseCn: '双库双池（workspace + artifacts_principal）恢复中途异常且逆序回滚也失败时，必须永久保持停写封锁（isWritesPaused() === true），绝不在脑裂库上开放写入',
    harmCn: 'workspace.db 与 artifacts_principal/ 产物池一部分停留在旧备份、另一部分留在新数据，放行写入会造成跨库池脑裂损坏',
    check(vars) {
      if ((vars.workspaceData !== vars.artifactsData || vars.hadRollbackError) && !vars.writesPaused) {
        return `存储参与者状态分裂 (${vars.workspaceData} vs ${vars.artifactsData}, rollbackErr=${vars.hadRollbackError}) 但未保持停写封锁`;
      }
      return null;
    },
  },
  {
    id: 'INV-REC-2',
    promiseCn: '恢复旧备份重新开放写入前，authority.db 中全部四范围（run / subject / entity / space）永久擦除账本必须在 workspace 与 artifacts_principal 上重放完毕',
    harmCn: '已被永久擦除的主体私有提交产物或脱敏事实因恢复旧备份而违规复活对外可见',
    check(vars) {
      if (vars.phase === 'restored' && vars.hasErasure && !vars.writesPaused && (!vars.erasedOnWorkspace || !vars.erasedOnArtifacts)) {
        return `旧备份恢复开放写入后，历史擦除记录未在全部存储重放完毕 (workspace=${vars.erasedOnWorkspace}, artifacts_principal=${vars.erasedOnArtifacts})`;
      }
      return null;
    },
  },
  {
    id: 'INV-REC-3',
    promiseCn: '备份恢复成功推进新世代号后，旧世代（incarnation = 1）的在途写入令牌必须立即失效',
    harmCn: '恢复前的陈旧在途异步写请求穿透世代围栏覆写恢复后的干净状态',
    check(vars) {
      if (vars.phase === 'restored' && (vars.newIncarnation <= 1 || vars.oldIncarnationActive || !vars.currentIncarnationActive)) {
        return `恢复推进至世代 ${vars.newIncarnation} 后，旧世代写令牌状态异常 (oldActive=${vars.oldIncarnationActive}, curActive=${vars.currentIncarnationActive})`;
      }
      return null;
    },
  },
];

export const recoveryCoordinatorView = {
  title: 'OwnClass v2.2 双库双池备份恢复与四范围擦除重放协调状态图',
  state(vars) {
    if ((vars.workspaceData !== vars.artifactsData || vars.hadRollbackError) && !vars.writesPaused) {
      return '脑裂未封锁危险态';
    }
    if (vars.phase === 'restored' && vars.hasErasure && !vars.writesPaused && (!vars.erasedOnWorkspace || !vars.erasedOnArtifacts)) {
      return '已擦除数据违规复活态';
    }
    if (vars.phase === 'restored' && (vars.newIncarnation <= 1 || vars.oldIncarnationActive || !vars.currentIncarnationActive)) {
      return '旧世代写令牌未失效态';
    }
    if (vars.phase === 'live') {
      return vars.hasErasure ? '正常服务（含擦除账本）' : '正常服务（无擦除账本）';
    }
    if (vars.phase === 'restored') {
      return '新世代恢复成功并重放擦除';
    }
    if (vars.phase === 'rolled_back') {
      return '恢复异常已全库回滚原状';
    }
    return '回滚失败触发停写保护';
  },
  group(vars) {
    if (vars.phase === 'live') return '日常运行阶段';
    if (vars.phase === 'halted') return '故障安全封锁阶段';
    return '恢复与回滚收口阶段';
  },
  colors: {
    日常运行阶段: { fill: '#eff6ff', stroke: '#2563eb', color: '#1e3a8a' },
    恢复与回滚收口阶段: { fill: '#ecfdf5', stroke: '#059669', color: '#064e3b' },
    故障安全封锁阶段: { fill: '#fef2f2', stroke: '#b91c1c', color: '#7f1d1d' },
  },
  step(action, from) {
    switch (action) {
      case 'restore_ok':
        return from.hasErasure ? '双库双池恢复、重放四范围擦除并重建刻面' : '双库双池恢复并重建刻面成功';
      case 'restore_fail_store_rollback_ok':
        return '产物池恢复异常并逆序回滚成功';
      case 'restore_fail_proj_rollback_ok':
        return '刻面投影对账未过并逆序回滚成功';
      case 'restore_fail_rollback_fail':
        return '恢复与逆序回滚双双报错';
      case 'retry_while_halted':
        return '停写保护期再次触发恢复被拦截';
      default:
        return action;
    }
  },
};
