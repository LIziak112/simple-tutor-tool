# 讲义阅读事件已发送，离线队列却不能确认完成

v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`。合成学生是课程成员，可通过正式学生读口看见该讲义正文。按共享契约发送该学生、该讲义的一条 `lecture_visible`，再重开同一服务，重发**同一个事件 ID**。第一次和重试均收到可解析的响应，但两次都是 `[accepted=0, 含原ID=false]`。本轮证明正常队列不能确认该事件，不宣称所有讲义活动已丢失，也未将一次阅读换算成学习时长。

[阅读页](../../../../apps/web/src/pages/student/StudentLectureViewPage.tsx#L129)产生讲义事件；[队列的确认规则](../../../../apps/web/src/portals/clients/scoped-event-outbox-client.ts#L76)只有在回执含本批所有 ID 时才可清除。当前[宿主接收器](../../../../apps/server/src/student-portal-routes.ts#L1976)固定返回零。

**通过标准与手工复验：**

1. 学生打开可读讲义，离线积压一次后恢复。首次写入返回 `[1,true]`，服务重开或响应丢失后以原事件 ID 重试为 `[0,true]`；权威事件读侧只有一条。解码成功或重复计数为零，不等于已确认。
2. 再产生不同 ID，确实新增第二条；分别跟踪确认的和仍未确认的 ID。网络中断时保留未确认队列，切换账号/讲义后不清其他范围的积压；未授权目标不产生成功回执。修复应有浏览器队列清退的证明，基线仅在进程内验证服务端回执与真实消费者的条件。
3. 宿主校验当前身份和可见讲义，使用持久存储对同范围同 ID 去重并确认，写入与回执一致。若需通用可靠投递保证，走既有内核接口；不能由浏览器看到 2xx 就清队列、由服务端回显尚未持久化的 ID，或把“阅读”伪作已掌握。

自动对照：`probe.mjs --strict group:lecture-events`，独立比较 `lecture-receipt` 的首次和同 ID 重试。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
