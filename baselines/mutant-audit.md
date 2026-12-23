# 关键模块变异审计报告（Guard / RollupPolicy / ProjectionPolicy）

| 变异体编号 | 目标模块 | 审计结果 | 说明 |
| :--- | :--- | :--- | :--- |
| `M01_guard_fail_open` | `packages/kernel-runtime/src/guard.ts` | **KILLED** | 被 `node --test tests/redteam/redteam-attack-tree.test.mjs` 杀死 |
| `M02_guard_cross_namespace` | `packages/kernel-runtime/src/guard.ts` | **KILLED** | 被 `node --test tests/redteam/redteam-attack-tree.test.mjs` 杀死 |
| `M03_rollup_self_authored_leak` | `packages/kernel-core/src/rollup-policy.ts` | **KILLED** | 被 `node --test packages/kernel-core/tests/layer0-core.test.mjs` 杀死 |
| `M04_rollup_unscorable_collapse` | `packages/kernel-core/src/rollup-policy.ts` | **KILLED** | 被 `node --test packages/kernel-runtime/tests/v2a-async-lifecycle.test.mjs` 杀死 |
| `M05_projection_blind_summary_leak` | `packages/kernel-core/src/projection-policy.ts` | **KILLED** | 被 `node --test packages/kernel-core/tests/layer0-core.test.mjs` 杀死 |
| `M06_blind_plugin_unstripped` | `packages/kernel-core/src/blind-sanitize.ts` | **KILLED** | 被 `node --test packages/kernel-core/tests/layer0-core.test.mjs` 杀死 |
| `M07_equivalent_sort_tiebreak` | `packages/kernel-core/src/rollup-policy.ts` | **SURVIVED_EQUIVALENT** | 算术恒等变换：对任意整数 a,b，条件分支返回值与 b.runSeq - a.runSeq 完全等价，属于不可杀死的等价变异体。 |
| `M08_v22_3_1_extend_after_publish` | `packages/ownclass-l3/run.mjs` | **KILLED** | 被 `node tests/ownclass-v22/g3/state.mjs .` 杀死 |
| `M09_v22_3_1_errata_withholds_unpublish` | `packages/ownclass-l3/run.mjs` | **KILLED** | 被 `node tests/ownclass-v22/g3/six.mjs .` 杀死 |
| `M10_v22_3_2_view_leaks_unreleased_score` | `packages/ownclass-l3/flow.mjs` | **KILLED** | 被 `node tests/ownclass-v22/g3/disclosure.mjs .` 杀死 |
| `M11_v22_3_3_dag_stale_epoch_unfiltered` | `packages/ownclass-l3/flow.mjs` | **KILLED** | 被 `node tests/ownclass-v22/g3/flow.mjs .` 杀死 |
| `M12_v22_3_3_dag_authority_weight_ignored` | `packages/ownclass-l3/flow.mjs` | **KILLED** | 被 `node specs/verify-models.mjs` 杀死 |

- 总变异体：12（杀死 11，人工审计确认等价 1，真实漏测 0）
