# CCR-002 盲评、联合改判与 SQLite 提交原子性

2026-12-03，负责人在本次修复会话中批准变更 `rollup-policy.ts` 与 `sqlite-store.ts`，随后追加批准 `transition-policy.ts`。三项字节哈希列在仓库根目录的 `LOCKED_MANIFEST.sha256`。

## 行为约定

- 条件题读取上游判分或诊断标签前，先按上游策略检查公开时机。计数、完成状态和可执行命令共用同一组激活结果。依赖完卷的公开条件先以揭晓前可见的必做题判定，再激活揭晓后的补救题，以免公开条件在两个状态间反复切换。
- 联合判分仍采用最新有效交付水位。槽位教师改判按配置的裁决通道优先级生效，已改判槽采用生效的槽位结果，其余槽保留联合结果，再按原有权重和聚合规则计分。撤销改判恢复原判，较新待评交付继续显示待评。
- SQLite 的修改、失败回滚和内存状态恢复在同一条可重入写队列内串行。提交时先比较规范化行，按主键插入、更新或删除变动行，连同交付关联写入一起提交。该方案减少数据库写入量，构造和比较提交快照的开销仍随实例记录数增长。
- 真实学习者投影对混合公开策略另行检查，并在仍有隐藏成绩可能影响全卷汇总时推迟显示汇总。教师的原始判分权限与已经公开题目的反馈均可用。

## 回归入口

- `packages/kernel-core/tests/release-and-manual-rollup.test.mjs` 验证隐藏判分的可见节点、命令、进度及改判撤销。
- `packages/kernel-runtime/tests/mixed-feedback-projection.test.mjs` 验证真实运行视图和启动接口的双世界等价，以及教师和学生在揭晓前后的汇总。
- `packages/kernel-runtime/tests/outbox-v2.test.mjs` 及 `tests/e2e/host-wiring-e2e.test.mjs` 验证并发失败、事务回滚、增量写入、封存和擦除恢复。
- 使用 `npm run build`、`npm run gate:all` 和 `npm run gate:models` 验证编译、32 项清单、内核纯度、依赖层、全工作区类型及模型。
