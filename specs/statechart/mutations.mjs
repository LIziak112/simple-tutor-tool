/**
 * Built-in real-code single-point scratch mutations (`BUILTIN_SCRATCH_MUTATIONS`).
 *
 * Proves that every one of all 17 invariants across all 3 planes (`formal-ai-task`,
 * `recovery-coordinator`, `scoped-event-outbox`) is genuinely coupled to
 * unlocked production TypeScript code and fails when its guard is broken.
 */

function applyPatchesOrThrow(mutationId, relFile, rawSource, patches) {
  let cur = rawSource;
  for (const [needle, replacement] of patches) {
    if (!cur.includes(needle)) {
      throw new Error(`[${mutationId}] Expected snippet not found in ${relFile}: ${JSON.stringify(needle)}`);
    }
    const next = cur.replace(needle, replacement);
    if (next === cur) {
      throw new Error(`[${mutationId}] Replacement produced identical source in ${relFile}`);
    }
    cur = next;
  }
  if (cur === rawSource) {
    throw new Error(`[${mutationId}] Mutation left ${relFile} unchanged`);
  }
  return cur;
}

export const BUILTIN_SCRATCH_MUTATIONS = Object.freeze([
  {
    id: 'MUT-AI-1',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-context.ts',
    expectedBrokenInvariantId: 'INV-AI-1',
    descriptionCn: '破坏盲评期脱敏守卫：在未交卷状态下保留并外发标准参考答案快照',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-1', 'apps/server/src/formal-ai-task-context.ts', src, [
        [
          'const referenceAnswerMd = referenceAnswerMarkdown(answerAsset);',
          'const referenceAnswerMd = referenceAnswerMarkdown(answerAsset) ?? \'["LEAKED_STD_ANSWER"]\';',
        ],
        [
          'if (disclose) return { ...snapshot, promptSnapshotMd };',
          'if (true || disclose) return { ...snapshot, promptSnapshotMd };',
        ],
      ]),
  },
  {
    id: 'MUT-AI-2A',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-channels.ts',
    expectedBrokenInvariantId: 'INV-AI-2',
    descriptionCn: '破坏页内发送崩溃恢复围栏：跳过 dispatching -> uncertain 待确认态直接自动重发外部请求',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-2A', 'apps/server/src/formal-ai-task-channels.ts', src, [
        ["if (initial.task.status === 'dispatching') {", "if (false && initial.task.status === 'dispatching') {"],
        [
          "if (initial.task.status !== 'created') {",
          "if (initial.task.status !== 'created' && initial.task.status !== 'dispatching') {",
        ],
      ]),
  },
  {
    id: 'MUT-AI-2B',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-channels.ts',
    expectedBrokenInvariantId: 'INV-AI-2',
    descriptionCn: '破坏 MCP 10 分钟租约围栏：放行已超时或已被顶替的旧租约迟到回信覆盖对话记录',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-2B', 'apps/server/src/formal-ai-task-channels.ts', src, [
        ['if (!leaseMatches || leaseExpired) {', 'if (false && (!leaseMatches || leaseExpired)) {'],
      ]),
  },
  {
    id: 'MUT-AI-3',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-channels.ts',
    expectedBrokenInvariantId: 'INV-AI-3',
    descriptionCn: '破坏分享票据失效守卫：允许已取消或已撤销的分享链接继续公开读取快照',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-3', 'apps/server/src/formal-ai-task-channels.ts', src, [
        ["if (!record || !shared || record.task.status === 'cancelled') {", 'if (!record || !shared) {'],
        [
          'if (revokedCount > 0) repo.persistRecord(actor, { ...record, shareTickets: [] });',
          'if (false && revokedCount > 0) repo.persistRecord(actor, { ...record, shareTickets: [] });',
        ],
      ]),
  },
  {
    id: 'MUT-AI-4',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-service.ts',
    expectedBrokenInvariantId: 'INV-AI-4',
    descriptionCn: '破坏归档终态守卫：归档后未清空 allowedActions 可执行动作列表',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-4', 'apps/server/src/formal-ai-task-service.ts', src, [
        [
          "if (record.task.status !== 'replied' && record.task.status !== 'cancelled') {",
          "if (false && record.task.status !== 'replied' && record.task.status !== 'cancelled') {",
        ],
        ['archivedAt: nowIso,\n            allowedActions: [],', 'archivedAt: nowIso,\n            allowedActions: [...record.task.allowedActions],'],
      ]),
  },
  {
    id: 'MUT-AI-5A',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-service.ts',
    expectedBrokenInvariantId: 'INV-AI-5A',
    descriptionCn: '破坏队列动作门禁：跳过 applyQueueAction 的 allowedActions 统一校验放行越权继续',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-5A', 'apps/server/src/formal-ai-task-service.ts', src, [
        ['if (!record.task.allowedActions.includes(action)) {', 'if (false && !record.task.allowedActions.includes(action)) {'],
      ]),
  },
  {
    id: 'MUT-AI-5B',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-context.ts',
    expectedBrokenInvariantId: 'INV-AI-5B',
    descriptionCn: '破坏通道动作裁剪：向非 link 通道下发必报 404 的 share 按钮动作',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-5B', 'apps/server/src/formal-ai-task-context.ts', src, [
        ["return channel === 'link' ? [...actions] : actions.filter((action) => action !== 'share');", 'return [...actions];'],
      ]),
  },
  {
    id: 'MUT-AI-6',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-service.ts',
    expectedBrokenInvariantId: 'INV-AI-6',
    descriptionCn: '破坏多轮策略收紧恢复门禁：applyQueueAction(resume/retry) 漏传历史 modeAtSend 触发秒弹暂停死循环',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-6', 'apps/server/src/formal-ai-task-service.ts', src, [
        ['requireUsableMode(resolution, hasAssistantHistory ? record.task.modeAtSend : undefined);', 'requireUsableMode(resolution);'],
      ]),
  },
  {
    id: 'MUT-AI-7',
    target: 'formal-ai-task',
    relFile: 'apps/server/src/formal-ai-task-service.ts',
    expectedBrokenInvariantId: 'INV-AI-7',
    descriptionCn: '破坏多轮待发追问编辑守卫：跳过多轮尾部编辑分支回退覆写首条历史消息',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-7', 'apps/server/src/formal-ai-task-service.ts', src, [
        ['if (record.messages.length > 1) {', 'if (false && record.messages.length > 1) {'],
      ]),
  },
  {
    id: 'MUT-AI-8',
    target: 'formal-ai-task',
    relFile: 'apps/server/v22/server.mjs',
    expectedBrokenInvariantId: 'INV-AI-8',
    descriptionCn: '破坏承重墙 #1 AI 提案隔离守卫：跳过 staging_proposals 暂存池直接向 L1 entities 写入未审生成物',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-AI-8', 'apps/server/v22/server.mjs', src, [
        [
          "run('INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)', propKey, a.id, a.space, rid, body.suggestion);",
          'run("INSERT INTO entities(space_id,id,rev,lifecycle,superseded_by) VALUES(?,?,\'rev_ai_bypass\',\'active\',NULL)", a.space, "ai_bypass_" + propKey.slice(0, 12));',
        ],
      ]),
  },
  {
    id: 'MUT-REC-1',
    target: 'recovery-coordinator',
    relFile: 'packages/authority-store/src/recovery-coordinator.ts',
    expectedBrokenInvariantId: 'INV-REC-1',
    descriptionCn: '破坏多存储回滚失败停写围栏：在部分回滚失败的脑裂库上错误解除停写封锁',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-REC-1', 'packages/authority-store/src/recovery-coordinator.ts', src, [
        [
          "if (rollbackFailed) this.authority.markRecoveryRollbackFailed(recoveryOperationId);\n          else this.authority.completeRecovery(recoveryOperationId, 'rolled_back');",
          "this.authority.completeRecovery(recoveryOperationId, 'rolled_back');",
        ],
        ['this.stuckInFailedRollback = true;', 'this.stuckInFailedRollback = false;'],
        ['if (!rollbackFailed) {\n        this.writesPaused = false;\n      }', 'this.writesPaused = false;'],
      ]),
  },
  {
    id: 'MUT-REC-2',
    target: 'recovery-coordinator',
    relFile: 'packages/authority-store/src/recovery-coordinator.ts',
    expectedBrokenInvariantId: 'INV-REC-2',
    descriptionCn: '破坏永久擦除重放循环：备份恢复开放写入前跳过历史擦除记录重放导致被擦除数据复活',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-REC-2', 'packages/authority-store/src/recovery-coordinator.ts', src, [
        ['const erasures = this.authority.listAllErasures();', 'const erasures: ErasureLedgerRecord[] = [];'],
      ]),
  },
  {
    id: 'MUT-REC-3',
    target: 'recovery-coordinator',
    relFile: 'packages/authority-store/src/recovery-coordinator.ts',
    expectedBrokenInvariantId: 'INV-REC-3',
    descriptionCn: '破坏恢复世代围栏：将世代精确相等比较弱化为小于等于导致旧世代写请求穿透',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-REC-3', 'packages/authority-store/src/recovery-coordinator.ts', src, [
        ['writeIncarnation === this.authority.getCurrentIncarnation()', 'writeIncarnation <= this.authority.getCurrentIncarnation()'],
      ]),
  },
  {
    id: 'MUT-OUTBOX-1',
    target: 'scoped-event-outbox',
    relFile: 'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
    expectedBrokenInvariantId: 'INV-OUTBOX-1',
    descriptionCn: '弱化全量回执校验量词：将 entry.eventIds.every 退化为 entry.eventIds.some 导致部分回执即提前删空批次',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-OUTBOX-1', 'apps/web/src/portals/clients/scoped-event-outbox-client.ts', src, [
        ['entry.eventIds.every(', 'entry.eventIds.some('],
      ]),
  },
  {
    id: 'MUT-OUTBOX-2',
    target: 'scoped-event-outbox',
    relFile: 'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
    expectedBrokenInvariantId: 'INV-OUTBOX-2',
    descriptionCn: '破坏多租户发件箱隔离键前缀：退化为全局共享前缀导致跨学生串号代发',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-OUTBOX-2', 'apps/web/src/portals/clients/scoped-event-outbox-client.ts', src, [
        ['const prefix = `events:v2:${JSON.stringify([owner.origin, owner.studentId, scope.kind, scopeId])}:`;', 'const prefix = "events:v2:global_shared:";'],
      ]),
  },
  {
    id: 'MUT-OUTBOX-3',
    target: 'scoped-event-outbox',
    relFile: 'apps/web/src/portals/subject-scope.ts',
    expectedBrokenInvariantId: 'INV-OUTBOX-3',
    descriptionCn: '破坏会话主体关闭中止传播：SubjectScope.close() 漏触发 controller.abort 导致切号后继续外发',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-OUTBOX-3', 'apps/web/src/portals/subject-scope.ts', src, [
        [
          'controller.abort(\n      Object.assign(new Error("账号或门户已变化"), { name: "AbortError" }),\n    )',
          'void Object.assign(new Error("账号或门户已变化"), { name: "AbortError" })',
        ],
      ]),
  },
  {
    id: 'MUT-OUTBOX-4',
    target: 'scoped-event-outbox',
    relFile: 'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
    expectedBrokenInvariantId: 'INV-OUTBOX-4',
    descriptionCn: '破坏 403/404 撤权终态守卫：吞掉拒绝错误不清理离线仓且不置 isDenied()=true 导致死批次无限重试',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-OUTBOX-4', 'apps/web/src/portals/clients/scoped-event-outbox-client.ts', src, [
        ['if (isDeniedError(err)) {', 'if (false && isDeniedError(err)) {'],
      ]),
  },
  {
    id: 'MUT-OUTBOX-5',
    target: 'scoped-event-outbox',
    relFile: 'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
    expectedBrokenInvariantId: 'INV-OUTBOX-5',
    descriptionCn: '破坏登录态发件箱在途并发重排：在 draining 期间丢弃新到达的卸载尾包且不重跑 drain',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-OUTBOX-5', 'apps/web/src/portals/clients/scoped-event-outbox-client.ts', src, [
        ['rerun = true;', 'rerun = false;'],
        [
          'function flush(batches: LearningEvent[][], viewId: string): Promise<void> {',
          'function flush(batches: LearningEvent[][], viewId: string): Promise<void> {\n      if (draining !== null) return draining;',
        ],
      ]),
  },
  {
    id: 'MUT-OUTBOX-5B',
    target: 'scoped-event-outbox',
    relFile: 'apps/web/src/lib/event-queue-core.ts',
    expectedBrokenInvariantId: 'INV-OUTBOX-5',
    descriptionCn: '破坏无登录态队列在途并发重排：flushingPromise 在途期间调用 dispose() 漏置 pendingRerun 导致尾包丢失',
    applyMutation: (src) =>
      applyPatchesOrThrow('MUT-OUTBOX-5B', 'apps/web/src/lib/event-queue-core.ts', src, [
        ['pendingRerun = true;', 'pendingRerun = false;'],
      ]),
  },
]);
