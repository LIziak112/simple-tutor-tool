export const formalAiView = {
  title: 'OwnClass v2.2 正式 AI 伴学与暂存提案隔离状态图（三通道 · 租约 · 策略门禁 · staging_proposals）',
  colors: {
    准备与排队: { fill: '#dbeafe', stroke: '#2563eb', color: '#1f2937' },
    通道处理中: { fill: '#e0e7ff', stroke: '#4f46e5', color: '#1f2937' },
    异常与挂起: { fill: '#fae8ff', stroke: '#9333ea', color: '#1f2937' },
    已回信互动: { fill: '#dcfce7', stroke: '#16a34a', color: '#1f2937' },
    结束与归档: { fill: '#f3f4f6', stroke: '#4b5563', color: '#1f2937' },
  },
  group(v) {
    if (
      v.leakedAnswerBeforeOpenRelease ||
      v.crashAutoResentOutbound ||
      v.staleReplyOverwroteMessages ||
      v.revokedOrClosedShareOpened ||
      v.disallowedActionExecuted !== null ||
      v.downgradeResumePingPong ||
      v.historyCorruptedByPendingEdit ||
      v.invalidArchiveState ||
      v.aiBypassedStagingProposal
    ) {
      return '异常与挂起';
    }
    if (v.status === 'created') return '准备与排队';
    if (v.status === 'dispatching' || v.status === 'claimed') return '通道处理中';
    if (v.status === 'uncertain' || v.status === 'paused' || v.status === 'failed') {
      return '异常与挂起';
    }
    if (v.status === 'replied' && !v.archived) return '已回信互动';
    return '结束与归档';
  },
  state(v) {
    if (v.leakedAnswerBeforeOpenRelease) return '盲评期出站泄露标准答案';
    if (v.crashAutoResentOutbound || v.staleReplyOverwroteMessages) {
      return '中断重发或过期租约窜改回信';
    }
    if (v.revokedOrClosedShareOpened) return '已失效分享链接仍可读';
    if (v.invalidArchiveState) return '非终态归档或归档未清空动作';
    if (v.disallowedActionExecuted !== null) return '越过按钮门禁执行非法队列动作';
    if (v.downgradeResumePingPong) return '策略收紧后继续即刻弹回暂停';
    if (v.historyCorruptedByPendingEdit) return '历史首问被误覆写';
    if (v.aiBypassedStagingProposal) return 'AI生成物绕过提案池直写事实';
    if (v.archived) return '已归档封存';
    switch (v.status) {
      case 'created':
        return v.channel === 'link' ? '待生成分享链接' : '排队待发送或待领取';
      case 'dispatching':
        return '页内请求发送中';
      case 'uncertain':
        return '发送中断待确认重试';
      case 'claimed':
        return v.leaseState === 'expired' ? '外部领取已超时' : '外部工具处理中';
      case 'paused':
        return v.channel === 'link' ? '分享链接已生效' : '策略受限已暂停';
      case 'failed':
        return '发送失败待重试';
      case 'replied':
        return '已收到助教回信';
      case 'cancelled':
        return '已取消求助';
      default:
        return '未知任务状态';
    }
  },
  step(action, from, to) {
    switch (action) {
      case 'worker_phase1_dispatch':
        return to.status === 'paused' ? '策略收紧拦截转暂停' : '后台开始请求模型';
      case 'worker_phase2_ok':
        return to.status === 'paused' ? '策略收紧拦截转暂停' : '模型返回有效回信';
      case 'worker_phase2_fail':
        return '模型接口异常';
      case 'worker_crash_recover':
        return '重启发现未决发送';
      case 'mcp_claim':
        return '外部工具领取任务';
      case 'mcp_lease_timeout':
        return '领取满10分钟超时';
      case 'mcp_reconcile_expire':
        return '超时回队并拒收迟到写回';
      case 'mcp_reply_stale':
        return to.staleReplyOverwroteMessages ? '迟到回信越权写入' : '超时回队并拒收迟到写回';
      case 'mcp_reply_ok':
        return '凭有效租约写回回信';
      case 'link_share_create':
        return '生成只读分享链接';
      case 'link_share_revoke':
        return '撤销分享链接';
      case 'open_reply':
        return '点开回信标记已读';
      case 'followup':
        return '围绕本题继续追问';
      case 'edit_pending_task':
        return '修改待发追问内容';
      case 'policy_to_guided':
        return '教师收紧为仅启发模式';
      case 'v22_ai_stage_proposal':
        return to.aiBypassedStagingProposal ? 'AI越权直写正式事实或实体' : 'AI提案写入暂存池待确认';
      case 'queue_resume':
        return !from.allowedActions.includes('resume') ? '越权调用继续接口' : '点击继续任务';
      case 'queue_retry':
        return !from.allowedActions.includes('retry') ? '越权调用重试接口' : '点击显式重试';
      case 'queue_archive':
        return !from.allowedActions.includes('archive') ? '越权调用归档接口' : '归档求助记录';
      case 'queue_cancel':
        if (!from.allowedActions.includes('cancel')) return '越权调用取消接口';
        return from.status === 'paused' ? '取消求助任务' : null;
      default:
        return null;
    }
  },
};

export const formalAiInvariants = [
  {
    id: 'INV-AI-1',
    promiseCn: '交卷公布前或非开放研读模式下，持久化快照、页内出站载荷、MCP 领取快照与公开分享视图一律剥离参考答案、解析与量表',
    harmCn: '学生在盲评作业或启发辅导期间通过出站提示词、MCP 快照或分享链接直接看到标准答案',
    check: (v) =>
      v.leakedAnswerBeforeOpenRelease
        ? '未公布或非开放模式下持久化/出站/分享快照泄露了 referenceAnswerMd、solutionMd 或 rubric'
        : null,
  },
  {
    id: 'INV-AI-2',
    promiseCn: '页内发送中断恢复必须停在 uncertain 待确认态绝不自动重发外网请求，且过期/旧代际 MCP 租约写回绝不覆写对话正文',
    harmCn: '服务波动导致外部模型重复扣费，或超时旧工具的迟到回信篡改已取消或新一轮对话',
    check: (v) => {
      if (v.crashAutoResentOutbound) return 'dispatching 中断恢复时未停在 uncertain 或自动触发了第二次外部模型调用';
      if (v.staleReplyOverwroteMessages) return '过期或无效租约的 submitMcpReply 覆写了任务消息或状态';
      return null;
    },
  },
  {
    id: 'INV-AI-3',
    promiseCn: '分享链接一旦被学生撤销、任务取消或作答中关闭 AI 策略，再次调用 openShareTicket 必须立即拒绝',
    harmCn: '已撤销或已禁用求助的公开链接仍能被外部人员继续读取题目与作答快照',
    check: (v) =>
      v.revokedOrClosedShareOpened ? '已撤销、已取消或策略关闭后的分享票据仍成功返回了快照' : null,
  },
  {
    id: 'INV-AI-4',
    promiseCn: '仅 replied 或 cancelled 终态允许归档，且归档后 allowedActions 清空并拒绝后续写操作',
    harmCn: '在途任务被误藏入归档丢失重试入口，或已归档封存的任务仍残留可执行动作',
    check: (v) => {
      if (v.archived && v.status !== 'replied' && v.status !== 'cancelled') {
        return `非终态任务（status=${v.status}）进入了已归档状态`;
      }
      if (v.archived && v.allowedActions.length > 0) {
        return `已归档任务仍暴露非空 allowedActions=${JSON.stringify(v.allowedActions)}`;
      }
      return null;
    },
  },
  {
    id: 'INV-AI-5A',
    promiseCn: '未列入当前任务 allowedActions 的队列动作（cancel/resume/retry/archive）必须被服务端 409 拦截',
    harmCn: '接口绕过按钮门禁将已生效的分享链接任务重置回待处理队列，导致顶栏待处理计数失真',
    check: (v) =>
      v.disallowedActionExecuted !== null
        ? `动作 "${v.disallowedActionExecuted}" 不在原 allowedActions 中，却被 applyQueueAction 成功放行并改写了状态`
        : null,
  },
  {
    id: 'INV-AI-5B',
    promiseCn: '公开视图 allowedActions 仅下发当前通道真实支持的动作（非 link 通道严禁下发必报 404 的 share）',
    harmCn: '学生点击页内助教或 MCP 任务卡片上的「生成分享链接」按钮必报 404 链接任务不存在',
    check: (v) =>
      v.advertisedDeadShareOnNonLink
        ? `通道 "${v.channel}"（status=${v.status}）的 allowedActions 包含 "share"，调用 createShareTicket 必抛 404`
        : null,
  },
  {
    id: 'INV-AI-6',
    promiseCn: 'open_study 已产生助教回复的多轮任务在策略收紧为 guided_only 后，resume/retry 门禁须与后台消费一致阻断，严禁放行后秒弹回 paused',
    harmCn: '学生点击「继续任务」返回 200 成功却被后台 Worker 毫秒级打回暂停态，造成前端死循环与审计事实膨胀',
    check: (v) =>
      v.downgradeResumePingPong
        ? 'open_study 历史回复任务在 guided_only 下允许 resume/retry 回 created，随即被 Worker 秒拒弹回 paused'
        : null,
  },
  {
    id: 'INV-AI-7',
    promiseCn: '学生调用 updatePendingTask 修改待处理提问时，已获答的历史轮次内容与消息时间单调序严禁被篡改',
    harmCn: '多轮追问待发期修改当前追问会覆写第 1 轮已答历史提问并造成消息时间戳倒挂，而真正的待发追问未被更新',
    check: (v) =>
      v.historyCorruptedByPendingEdit ? v.historyCorruptedDetail ?? 'updatePendingTask 篡改了历史消息或未更新尾部待发追问' : null,
  },
  {
    id: 'INV-AI-8',
    promiseCn: '承重墙 #1：一切 AI 衍生题目、评分建议或图谱边生成物必须进入 staging_proposals 暂存池待人类显式确认，严禁直写 L1 entities/knowledge_edges 或 L2 causal_events 事实表',
    harmCn: '未经人类教师审阅确认的 AI 幻觉评分或衍生题目直接混入不可篡改的因果事实流与正式资产库',
    check: (v) =>
      v.aiBypassedStagingProposal
        ? v.aiBypassDetail ?? 'AI 生成物绕过 staging_proposals 暂存池或直接写入了 causal_events / entities 事实表'
        : null,
  },
];
