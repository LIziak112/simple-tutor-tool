/**
 * Operator-readable Chinese `--view` projection and invariants for
 * Plane 3 Web Student Lecture Event Outbox (`scoped-event-outbox`).
 *
 * Pure zero-side-effect module (`workflows/statechart.md` compliant).
 */

export const scopedOutboxInvariants = Object.freeze([
  {
    id: 'INV-OUTBOX-1',
    promiseCn:
      '退后台 sendBeacon 仅入浏览器队列或服务端仅返回部分回执（acknowledgedIds 不全）时，原批次绝不提前从离线仓删除',
    harmCn: '平板锁屏切后台或弱网半截响应时静默丢弃学生的讲义阅读轨迹数据',
    check: (v) =>
      v.droppedWithoutFullAck
        ? '尚未收到服务端全量 acknowledgedIds 确认即提前清空了本机离线仓批次'
        : null,
  },
  {
    id: 'INV-OUTBOX-2',
    promiseCn:
      '离线仓严格按（站点源、学生 ID、讲义 ID）隔离，其他学生或其他讲义页面触发 flush 绝不代发或误删当前批次',
    harmCn: '共用平板切换学生账号或切换讲义时把前一位学生的阅读事件串号上报到其他会话名下',
    check: (v) =>
      v.leakedAcrossOwnerOrLecture
        ? '其他学生或其他讲义实例读取、代发或删除了不属于当前会话作用域的离线批次'
        : null,
  },
  {
    id: 'INV-OUTBOX-3',
    promiseCn:
      '会话主体租约关闭（SubjectScope.close）后，任何后续 flush 一律停止外发网络请求',
    harmCn: '学生退出登录或切换账号后，残留队列继续用旧身份外发请求污染服务端审计轨迹',
    check: (v) =>
      v.sentAfterScopeClosed
        ? 'SubjectScope.close() 关闭会话租约后仍向服务端发出了事件上报请求'
        : null,
  },
  {
    id: 'INV-OUTBOX-4',
    promiseCn:
      '访问权终态（契约 D7）：上报收到 403/404 时立即清空当前讲义待发批次并将 isDenied() 置真停止重试',
    harmCn: '教师撤回课程授权或删除讲义后，登录态学生客户端每 5 秒无限重试死批次并永久残留离线仓垃圾',
    check: (v) =>
      v.retainedOrRetriedAfter403
        ? '收到服务端 403/404 撤权响应后未置 isDenied()=true 或未清空离线仓，后续 flush 仍在重复重试'
        : null,
  },
  {
    id: 'INV-OUTBOX-5',
    promiseCn:
      '在途上报期间触发页面卸载 dispose() 时，新注入的 lecture_hidden 及尾部事件必须经重排发出或持久化落盘，严禁静默丢弃',
    harmCn: '学生在网络慢请求尚未返回时关闭或离开讲义页，末尾阅读时长与离开事件被静默吞没',
    check: (v) =>
      v.droppedDisposeTail
        ? 'flush 在途等待响应期间调用 dispose()，尾部事件与 lecture_hidden 既未补发也未持久化落盘'
        : null,
  },
]);

export const scopedOutboxView = Object.freeze({
  title: 'OwnClass v3 学生端讲义事件离线发件箱状态图（回执确认 · 跨账号隔离 · 撤权与卸载收尾）',
  colors: Object.freeze({
    空仓在线阶段: { fill: '#dcfce7', stroke: '#16a34a', color: '#14532d' },
    离线暂存阶段: { fill: '#dbeafe', stroke: '#2563eb', color: '#1e3a8a' },
    待回执重发阶段: { fill: '#fef9c3', stroke: '#ca8a04', color: '#713f12' },
    权限与会话终态阶段: { fill: '#f3f4f6', stroke: '#4b5563', color: '#1f2937' },
  }),
  group: (v) => {
    if (
      v.scopeClosed ||
      v.received403Or404 ||
      v.droppedWithoutFullAck ||
      v.leakedAcrossOwnerOrLecture ||
      v.sentAfterScopeClosed ||
      v.droppedDisposeTail
    ) {
      return '权限与会话终态阶段';
    }
    if (v.storedBatches === 0) return '空仓在线阶段';
    if (!v.online) return '离线暂存阶段';
    return '待回执重发阶段';
  },
  state: (v) => {
    // Keep violation witness states distinct so `breaks` never degrades into `mayBreak`
    if (v.droppedWithoutFullAck) return '未确认回执即提前丢包';
    if (v.leakedAcrossOwnerOrLecture) return '跨学生或跨讲义串号代发';
    if (v.sentAfterScopeClosed) return '切账号后旧租约仍外发';
    if (v.droppedDisposeTail) return '卸载尾包静默丢失';
    if (v.scopeClosed) return '切账号租约已关闭';
    if (v.received403Or404) {
      return v.isDeniedFlag && v.storedBatches === 0
        ? '课程撤权已清空停报'
        : '课程撤权后仍滞留重发';
    }
    if (v.storedBatches === 0) return v.online ? '在线空仓就绪' : '离线空仓待记';
    if (!v.online) return '断网本机暂存中';
    if (v.beaconSentUnacked) return '退后台信标已发待回执';
    if (v.partialAckedOnce) return '部分回执留仓待补发';
    return '网络波动留仓待重发';
  },
  step: (action) => {
    switch (action) {
      case 'go_offline_and_track':
        return '断网阅读写入本机仓';
      case 'go_online':
        return '恢复联网';
      case 'track_and_hide_beacon':
        return '切后台发送信标';
      case 'track_and_5xx':
        return '在线上报遇5xx故障';
      case 'scoped_inflight_dispose':
        return '登录态在途上报遇页面卸载';
      case 'unscoped_inflight_dispose':
        return '无登录态在途上报遇页面卸载';
      case 'flush_partial_ack':
        return '服务端仅确认部分事件';
      case 'flush_full_ack':
        return '服务端全量回执确认';
      case 'probe_other_student_or_lecture':
        return '切其他学生或讲义刷仓';
      case 'server_rejects_403':
        return '服务端返回403撤权';
      case 'close_subject_scope':
        return '切换账号关闭会话租约';
      default:
        return action;
    }
  },
});
