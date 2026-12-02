# CCR-001: 可选分母口径策略（`denominatorPolicy`）与可选宽限期（`gracePeriodSeconds`）

- **状态**：APPROVED（人工负责人已批准）
- **发现阶段**：Phase 3B（`simple-tutor-tool` 13 个真实业务夹具影子对照）
- **影响阶段与重跑范围**：Phase 0 → Phase 4 全量门禁重跑

## 1. 缺口与三场景准入证明
1. **`RollupPolicyConfig.denominatorPolicy`**：
   - 缺口：含无自动评估器主观题的活动（`case_04/05/06/07/11/12`）在未获人工判定前若被跳过分母，会导致分母随批改进度动态跳变（`1→2→3`）。
   - 三场景准入：① 纯客观+主观混合卷（总分母恒定）；② 纯选据无判分阅读任务（保持 `evaluated_only` 分母=0）；③ 阶段性自评工作坊（未自评前展示准确待评占比）。
2. **`TimingPolicyConfig.gracePeriodSeconds`**：
   - 缺口：限时作业/考试（`case_10`）存在到点后允许缓冲收卷的真实需求，原 `hard_deadline` 仅支持 0 秒硬锁。
   - 三场景准入：① 严肃考试（`gracePeriodSeconds: 0` 立即硬锁）；② 家庭作业宽限收卷（如 `600s` 缓冲）；③ 弱网环境自动代交窗口（如 `30s` 网络宽限）。

## 2. 最小正交变更
- `packages/kernel-core/src/contracts.ts`：
  - `RollupPolicyConfig` 新增可选 `readonly denominatorPolicy?: 'evaluated_only' | 'all_required_nodes';`
  - `TimingPolicyConfig` 新增可选 `readonly gracePeriodSeconds?: number;`
- `packages/kernel-core/src/spec-compiler.ts`：校验 `gracePeriodSeconds` 若提供则必须为 `>= 0` 的整数。
- `packages/kernel-core/src/rollup-policy.ts`：支持 `denominatorPolicy === 'all_required_nodes'`。
- `packages/kernel-core/src/transition-policy.ts`：`hard_deadline` 下硬锁时刻为 `effectiveDeadline + gracePeriodSeconds`。
