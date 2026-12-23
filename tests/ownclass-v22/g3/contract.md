# G3 补充索引（不替换任何冻结卷）
来源：v2_2_iteration_plan_and_agent_brief.md 原文。对应 flow、targets、exits、review；状态机新增 six 对应 ownclass_v2.2.md 3.1。
#### 撤榜：切断旧结果的时间是事务提交，不是后台任务完成

首次放榜会清空 `pending_release_keys[run_id]`。另建持久反查索引 `run → (principal_id, entity_ids, ancestor_concept_ids)`，依据 `snapshot_locks` 与 L2 `skeleton_json.concept_ids` 在撤榜事务内取新旧依赖并集，精确枚举 `(principal_id, target_key)`。同事务提交 phase、事件、索引更新、目标可见版本递增和持久失效记录。无关目标保持可读。

单场查权威 phase；跨场严守 L4 读路径零写副作用（`[READ_PATH_SYNC_MUTATION]`）：正常路径由应用层写命令边界在 L3 写事务提交后立即同步步进单进程 4A 消费者（含启动恢复排空），在本地同步 SQLite 事务内按剩余已放榜事实全量重折叠（严禁做增量减法逆推），原子发布结果、已应用版本和 Outbox，禁止旧版覆盖新版。L4 读入口、缓存命中、MCP、AI 上下文及离线 ZIP 即时流式输出均只读逐键校验 `applied_version == target_version`（发送前重验，在途响应版本变化则中止旧输出）；仅在消费者异常、并发在途窗口或故障注入显式暂停致 `applied_version < target_version` 时，读入口绝不写库，对落后键返回不可用（或纯内存只读现算不落盘），不能泄露旧分、计数、排序或提示。已下载副本无法远程收回。

验收：同一母题 A/B 两场均放榜并预热缓存。用可控步进消费者（Stepped Consumer）暂停消费，勘误 A 自动槽并提交；消费前逐出口读取、重放在途请求，断言旧值返回次数为 `0`、未受影响的目标仍可读。单步恢复后结果等于仅 B 全量重放。另测正常路径，写命令返回后立即只读请求已同步追平且不报不可用；用单调时钟记录提交至安全可读的 p95 和最大值，最大值须 `< 500ms`，不靠实睡轮询。再放榜 A，乱序、重复投递与中途重启后只计一次且等于全量重放。仅旧纪元人工分受影响且无待重判自动槽时不撤榜，标 `needs_human_recheck = true`；放榜后直接人工改判也须同步递增版本并重折叠。
