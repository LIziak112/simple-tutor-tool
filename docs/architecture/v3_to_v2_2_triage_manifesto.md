# OwnClass v3@04236d5 → v2.2 跨代架构裁决清单（经独立对抗复审定稿版）

> **唯一架构上位法**：`docs/architecture/ownclass_v2.2.md`（《OwnClass 整体系统边界与「内容·练习·认知引擎」完整理论架构蓝图（v2.2 终审定稿版）》，五大正交宏域 + 域四 `L4 -> L3 -> L2 -> L1 -> L0` 单向分层 + 7 根永恒承重墙）。
> **现网运行与存量表盘点快照基线**：`:8787` 线上运行实例 `v3 @ 04236d5`（发布号 `20261216-04236d58`：4 库 **88 张活跃 SQLite 表** + 1 个活跃触发器 + 0 个视图 + 4 张惰性重建临时表 + 1 张幽灵残留引用 `host_student_ai_tasks`；磁盘 `secret.key` / `blobs/` / `shared/` / `backups/`；15 个 Workspace 包）。
> **代码仓开发与门禁起点基线**：`LIziak112/simple-tutor-tool` 远端 `origin/v3` 最新 `HEAD`（含 `04236d5` 后增量合入的 CI 构建顺序门禁 `a4d20e7`、I16 题型收口 `b5126f3`、前端并发测试窗口隔离 `876e7fd` 及 `docs/architecture/` 定稿文档，业务数据库 Schema 与 `:8787` 零差异；`oc-guard` Go/Node 双栈静态门禁 + 6 套门禁单测 + 5 个 Quint 模型 + 3 个实时状态机 + 变异审计与 `ops/` 运维脚本均以 `origin/v3` 最新 `HEAD` 为准）。

## 一、跨代裁决总纲与五档分类准则

### 1.1 三条跨代执行铁律（根除“旧脚手架反客为主”）

1. **只保用户结果，绝不保旧表与旧垫片**：跨代无损继承的真底线只有四条——**① 现网师生与个人真实资产/过程记录零丢失；② 闭卷评测与未放榜状态零泄密；③ 删号隐私与旧备份恢复零复活（`authority.db` 单调棘轮）；④ 双端触控笔书写坐标与手感零退化**。一切为弥补旧架构缺陷而生的内部约束一律随旧代码同批销毁。
2. **一次性单向洗库，运行时零双写、零旧表回读**：`v2.2` 新引擎从第一行代码起只读写 `v2.2` 原生表（`workspace.db` + `authority.db`）与物理双产物池（`media_public/` + `artifacts_principal/`），**严禁在运行时双写或兼容回读 52 张 `host_*` 旧表**。存量数据通过独立单向转换器 `migrate-v3-to-v2_2` 先过 `authority.db` 墓碑过滤，再一次性洗入新模型并对账验收。
3. **门禁跟着新架构换代，严格区分“候选构建前删旧代码”与“切流稳定后退役旧数据载体”**：净室建设期，旧门禁仅看管尚未下线的旧目录，`v2.2` 新包直接挂载 **7 根承重墙**新一代适应度函数；严格遵守 `v2.2` 第 5.1 节分期边界（**第一期绝不抢跑第二期的 `4.6` 混合检索分片、`4.3` 六态扎根度、`4.4` 三通道调度与 `2.1` 高频遥测表**）。进入切流候选分支（P1-3）构建前，旧包、旧路由、旧兼容垫片、12 个旧迁移脚本与旧脚手架门禁即在源码层通过 `git rm` 一次性整块切除（随开放新写同步合入 `v3`）；而旧四库数据快照与旧发布回退包独立冷备保全于运行目录之外，待切流稳定度过保留期后按合规擦除规则退役销毁。

### 1.2 五档精确裁决代号（消除“伪原样保留”灰色地带）

- **【A｜原样保留】**：零旧路径耦合、直接守护物理体验或通用工程/安全底线，跨代零改动继承。
- **【A*｜保留机制 · 重定向新锚点】**：核心守卫逻辑完全正确，但源码内硬编码了旧三平面路径、旧组件名或固定测试文件数常数——保留守卫机制，将扫描目标双栈（Go + Node）重定向至 `v2.2` 新模块或 L0 基础类型。
- **【B1｜保语义 · 门禁/管线换代】**：产品安全承诺不变，但旧断言绑死了旧表结构或旧单层状态机——废除旧断言，按 `v2.2` 承重墙重写门禁与形式化模型。
- **【B2｜保数据 · 单向洗库后退役旧载体】**：存有现网不可再生业务事实——由 `migrate-v3-to-v2_2` 一次性洗入 `v2.2` 原生结构；读写旧表的旧服务代码在切流候选分支构建前 `git rm` 物理删除，旧库文件快照在运行目录外独立保全、切流稳定过保留期后退役。
- **【C｜旧脚手架直接废弃】**：纯粹伺候旧架构拼凑逻辑的兼容垫片、双写冗余表、0 调用死表与历史 `v2 -> v3` 脚本——零迁就、零搬运，源码在切流候选分支构建前整块 `git rm` 物理删除。

## 二、静态门禁、结构红线、测试管线与形式化模型裁决表

### 2.1 `oc-guard`（Go + Node 双栈）静态纯度、依赖边界与卫生门禁

| 门禁 / 规则项 | 现网源码锚点 | 裁决 | 跨代处置细则（含独立审查纠偏） |
| :--- | :--- | :---: | :--- |
| **通用工程与生产卫生锁（Rule 6, 7, 10, 11, 12, 14, 16, 17, 18）** | `check-deps.mjs` / `check-hygiene-gates.mjs` / `gates_hygiene.go` | **A 原样保留** | `packages/kits/*` 与前端 UI 层纯净、全仓零未授权 `index.ts` 桶文件、Tarjan 零运行时循环依赖、禁 `any`/`z.any()`/双强转/`console.log`/越权 `setPointerCapture`、禁公网外链 CDN、禁界面裸露工程黑话——100% 原样保留。 |
| **单文件 1000 行硬上限（`lint:file-size`）** | `scripts/file-size-guard.mjs` / `gates_size_ink.go` | **A 原样保留** | 硬上限 1000 行与 501–1000 行内聚自检原样保留，防止长出上帝文件。 |
| **确定性无副作用纯度锁（`gate:purity` 核心机制）** | `scripts/check-purity.mjs:25-45` / `gates_core.go:169-265` | **A* 重定向锚点** | 禁 Node I/O、禁裸 `Date.now()` / `Math.random()` 机制保留；**修正伪 `A` 陷阱**：现网硬编码只扫 `packages/kernel-{core,runtime}/src`，删旧包后会返回空数组假绿——双栈同步重定向至 `v2.2` 的 `L0`、`L2.2` 判分内核、`L3.3` 集合级仲裁器、`L4A` 纯函数投影层与 `workspace-shell/src/core`，并加“扫描文件数 `> 0`”非空断言。 |
| **手写祖先链坐标与 `#F1EFE9` 纸色锁（Rule 15 `[INK-REDLINES]`）** | `scripts/check-ink-redlines.mjs:16-29,100` / `gates_ink.go:23-40` | **A* 重定向锚点** | 禁手写视口祖先链挂 `transform / filter / backdrop-blur / contain` 及锁死护眼纸色机制保留；将硬编码的 12 个旧 `Kernel*.tsx` 路径与 `<KernelRunPage\|KernelAttemptHost>` 掩码标签同步切换为 `v2.2` 域一新工作台宿主容器（做题、红笔订正、常青阅读）。 |
| **文档零漂移与禁交接垃圾（Rule 13 & 19）** | `scripts/check-doc-hygiene.mjs:8,192` / `gates_hygiene.go:1392` | **A* 重定向锚点** | 更新 `AGENTS.md` 为 `v2.2` 五大宏域流向后继续防文档漂移；移除 `packages/ownclass-plugins` 死豁免前缀，同步对齐 L1 分槽编译器的 DSL 规范镜像。 |
| **模块分层依赖矩阵 & 领域词边界（Rule 1–4, 9 + `check-purity` 旧词表）** | `scripts/check-deps.mjs:155-309` / `gates_core.go` | **B1 门禁换代** | 废除旧三平面包导入矩阵，重写为 **`v2.2` 五大宏域 + 域四 `L4 -> L3 -> L2 -> L1 -> L0` 严格单向依赖锁**：锁死 **L2 严格被动**（禁 L2 导入 L3 状态机/工作区，禁 L1 导入 L2 事件），禁前端直接导入域四持久层/域五底座，禁域三直接写 L1 正式资产表，禁 L0–L3 硬编码特定学习法席位常数。 |
| **禁早已删除的旧前端胶水路径（Rule 5）** | `scripts/check-deps.mjs` / `gates_core.go` | **C 直接废弃** | 防回流历史死路径名单在切流候选构建前随旧代码一并清理。 |

### 2.2 十条结构红线、6 套门禁单测、构建/变异管线与 8 个形式化模型

| 门禁 / 模型 / 运维脚本 | 现网源码锚点 | 裁决 | 跨代处置细则（含独立审查纠偏） |
| :--- | :--- | :---: | :--- |
| **HTTP Body 限流、禁热路径建表、禁读路由同步写、Canvas 显存与窗口滚动红线（6 条）** | `check-structural-redlines.mjs:340-680` / `gates_redlines.go` | **A 原样保留** | 外部边界解析限流、启动期一次性建表、3.2/4B 读路径零写副作用、离屏 Canvas 显存释放与容器滚动保护原样保留。 |
| **CSRF 网关、禁裸 `copyFileSync` 拷库、禁裸写 `localStorage`、禁空壳测试红线（4 条）** | `check-structural-redlines.mjs:13-33,135-380,545` | **A* 重定向锚点** | 机制全留；双栈同步更新 3 处旧硬编码：① `DB_COPY_ARG_RE` 纳入 `workspacePath`；② `ALLOWED_CSRF_EXEMPT_PATHS` 对齐域二统一 `/mcp` 端点；③ `HOLLOW_ATTEMPT_TARGETS` 更新为 `v2.2` 前端场次宿主组件。 |
| **SQLite 跨进程烟雾与 `authority.db` 唯一单连接门禁** | `tests/gates/sqlite-workspace-smoke.test.mjs:9,23,66` + `.github/workflows/kernel-phase0-gates.yml:40-42` | **A* 重定向锚点（保冷构建顺序锁）** | 保持 `countOpenConnections(authorityDbPath) === 1` 硬断言；将路径锚点从待删的 `kernel-runtime` 改为 `authority-store`，启动入口切至 `v2.2` Server，并保留 `v3` 基线 `a4d20e7` 已落地的 GitHub Actions `npm run build` 先行顺序与结构自测。 |
| **测试分池、零孤儿用例、禁裸 `scryptSync` 与 Worktree 隔离门禁（Checks 1–7）** | `tests/gates/test-harness-hygiene.test.mjs:142-948` | **A* 去死常数保留** | 保留“分池互斥 + 100% 覆盖零孤儿文件”动态集合恒等式，**删除第 204/306 行写死的 `103 / 67 / 64` 固定文件数常数**；将 `v2.2` 新核心包纳入 Vitest 分池，更新 `Check 6` 增量路由探针目标。 |
| **擦除注册表红线 + 擦除台账对账单测** | `check-structural-redlines.mjs:286` + `tests/gates/erasure-ledger-parity.test.mjs` | **B1 门禁换代** | 废除强制全行硬删的 `HOST_RUN/SUBJECT_ERASURE_TABLES`（及幽灵表 `host_student_ai_tasks`），换代为 **`v2.2` 双域擦除完备性门禁**：① 校验所有 L2 事件与产物契约显式分割零 PII 的 `ImmutableCausalSkeleton` 与 `RedactablePayload`；② 动态扫描 `workspace.db` 全部含主体列的表，强制显式绑定 `PURGE_ROWS`（私有书房/草稿/提交池）或 `REDACT_PAYLOAD_AND_PSEUDONYMIZE`（跨主体因果账本）并实测四范围（`run / subject / entity / space`）恢复重放零复活、他人成绩零漂移。 |
| **直接依赖锁、负向门禁自测、构建/路由与变异审计管线** | `workspace-direct-dependencies.test.mjs`、`step0-gates-negative.test.mjs`、`fast-{build,typecheck}.mjs`、`verify-routing-plan.mjs`、`run-mutant-audit.mjs` | **B1 管线同步换代** | 拓扑图切换至 `v2.2` 包结构；`run-mutant-audit.mjs`（CI 必跑）的 7 个字节变异体直接换代为针对 **`3.2` 受限视图泄密、`3.3` 四阶段 DAG 权威守卫失效、`3.1` `errata_epoch` 漏拦截** 的变异注入审计。 |
| **生产热备、健康检查与离线学习包 ZIP 导出管线** | `ops/{hot-backup,healthcheck,service-manager}.mjs`、`apps/server/src/learning-pack-*.ts` | **B1 适配双库双池** | `ops/*.mjs` 巡检与热备目标从旧四库收口为 `workspace.db + authority.db + secret.key + media_public/ + artifacts_principal/`；离线学习包导出（对应 `v2.2` 模块 `4.1`）改由 `4.1` 教务投影 + `3.2` 受限视图驱动。 |
| **单调恢复棘轮、前端工具激活租约与离线 Outbox 模型（5 个）** | `inv3_authority_erasure_restore.qnt`、`inv4_cognitive_tool_restore.qnt`、`recovery-coordinator.model.mjs`、`winv1_tool_activation_lease.qnt`、`scoped-event-outbox.model.mjs` | **A* 保留模型（更新参与者与作用域键）** | 数学公理与有界 BFS 状态机完整保留；仅将恢复协调器参与者列表更新为 `workspace.db` + `artifacts_principal/` + 可重建 `Entity Facets`，并将前端 Outbox 作用域对齐 `(principal_id, space_id, run_id?)`。 |
| **AI 多通道任务状态机 + 盲评非干涉与水位线模型（3 个）** | `formal-ai-task.model.mjs`、`inv1_blind_noninterference.qnt`、`inv2_attempt_joint_watermark.qnt` | **B1 模型换代** | ① 保留域三租约/策略收紧不变量 `INV-AI-1..7`，**新增 `INV-AI-8` 锁死 AI 生成物必进 `staging_proposals` 待人类确认**；② `INV-1/INV-2` 升级为穷举验证 **`3.1` 6 规则双层状态机**（含延期电平重算与 `Govern.RunReleased / RunUnpublished`）、**`3.2` 第一期防泄密门禁**与 **`3.3` 四阶段集合级 DAG 乱序汇合仲裁**。 |
| **`v2 -> v3` 迁移黄金缓存门禁（Check 8）+ 12 个 `scripts/migrate-v2-*.mjs`** | `test-harness-hygiene.test.mjs:949`、`scripts/migrate-v2-*.mjs`（含 `migrate-v2-to-v3.mjs` 入口与 11 个子模块，实盘共 12 个） | **C 直接废弃** | 历史 `v2 -> v3` 使命已完结；由全新 `migrate-v3-to-v2_2` 单向洗库对账套件接替，在 P1-3 切流候选分支构建前整批 `git rm` 物理删除。 |

## 三、现网四库 88 张 SQLite 表、16 项 KV 键与物理/浏览器存储裁决表

### 3.1 `ownclass.authority.db`（11 张活跃表 + 2 张惰性临时表 —— 域五单调合规棘轮库）

| 现网表名 | 现网职责与独立审查关键发现 | 裁决 | `v2.2` 跨代处置与防复活协议 |
| :--- | :--- | :---: | :--- |
| **9 张核心合规表**<br>`restore_incarnations`, `recovery_operations`, `recovery_identity`, `erasure_ledger`, `replica_registry`, `purge_acks`, `tool_invocation_consumptions`, `run_erasure_origins`, `erased_subject_owners`（含惰性标记 `run_erasure_origins_migrated`） | 单调恢复世代、擦除墓碑总账、离线回执、外部副作用防重、`owner_key_hash = sha256(namespaceId + '\0' + studentId)`（注意：**NUL `\0` 分隔**）；旧 `authority-store.ts:68,642` 建表 `CHECK` 仅含 `('run', 'subject')` 且 `listAllErasures()` 将非 `'run'` 行一律映射为 `'subject'` | **A* 原位保留 + 分阶段扩充四范围** | **物理文件原位保留，绝不重置水位**。<br>1. `migrate-v3-to-v2_2` 洗库前先重放现有墓碑过滤旧库；<br>2. **P0 防复活铁律**：合并 `/p` 双号或迁移学生主体时，必须在新库为每个 `Principal` 保留无明文**历史墓碑匹配键索引**（同时收录合并前双侧 `learner_opaque_id` 与 NUL 分隔的 `sha256(legacy_ns + '\0' + legacy_id)`），确保备份恢复重放旧墓碑 100% 命中合并后主体；<br>3. **分阶段平滑扩充四范围**：首次开放新写前严禁改写实时 `erasure_ledger` 枚举或写入 `entity / space` 行（保开写前旧版回退零脏读）；开放新写后扩充 `scope_kind` 支持 `('run', 'subject', 'entity', 'space')`，新版 `listAllErasures()` 改用四分支穷举解析（未知值失败关闭）并跑通四范围恢复重放验收。 |
| **2 张随手记单调墓碑与序列表**<br>`host_memo_client_keys`, `host_memo_owner_sequences`（含惰性表 `host_memo_client_keys_v2`） | **P0 纠偏**：`state IN ('deleted', 'erased')` 承担了用户单条硬删随手记的防复活墓碑（`host-memo-store.ts:477`），并非单纯幂等缓存 | **B2 迁移期先重放过滤再封存退役** | 1. 迁移脚本读取 `host_memos` 时**必须先联查过滤掉 `host_memo_client_keys.state IN ('deleted', 'erased')` 的已删记录**，严禁让已删随手记借洗库复活；<br>2. `v2.2` 运行期不再向这两张旧表新写数据（原位留存供开写前兼容，后续单实体硬删在开放新写后统一写入 `erasure_ledger(scope_kind='entity')`）。 |

### 3.2 `ownclass.db` 旧内核表（13 张表 —— 原 Plane 1 Kernel）

| 现网表名 | 现网结构硬伤 | 裁决 | `v2.2` 原生落位与单向洗库规则 |
| :--- | :--- | :---: | :--- |
| `content_items`, `compiled_specs`（2 张） | 题卷分值写死在单题内；`SpecCompiler` 无答题槽位即报错；题干与保密解析混存 | **B2 单向洗库后替换** | 洗入 **`workspace.db` L1 模块 1.1–1.3**：统一 `entities` + 模块化 `entity_components`（物理剥离 `public` 槽与 `restricted` 保密槽；母题细则归一化为 `0..10000` 整数基点，试卷具体分值迁入父容器 `manifest` 槽）+ `entity_revisions` + `knowledge_edges` + 带 `errata_epoch` 的 `snapshot_locks`。 |
| `runs`, `attempts`, `facts`, `eval_jobs`（4 张） | `facts` 强绑 `runs` 外键；`SqliteKernelStore` 启动时把全库记录塞进内存 `Map` 镜像；无 `Skeleton / Payload` 拆分 | **B2 单向洗库后替换** | 洗入 **L2 `causal_events` + L3 `cohort_sessions / participant_runs`**（彻底废除全内存镜像，纯 SQL 索引流式读写）：`causal_events` 物理分列零 PII 的 `skeleton_json`（固化 `concept_ids`、`errata_epoch`、`authority_weight`、双时态时间戳）与 `redactable_payload_json`；无损保留节点级 `first_attempt / latest_attempt / best_attempt / first_pre_reveal` 首答/聚合口径与 `hadPostRevealOnly` 状态；在途 `eval_jobs` 归域三瞬态队列。 |
| `principal_bindings`（1 张） | 旧双账号体系下的 `opaque_id <-> principal_id` 映射 | **B2 洗入统一主体与墓碑匹配索引** | 洗入域二 `principals` 及其历史墓碑匹配键索引表（支撑 P0-2 `authority.db` 恢复反查）；读写旧表的代码在候选构建前物理删除，旧库快照于运行目录外保全并按保留期退役。 |
| `start_run_idempotency`, `command_idempotency`, `outbox`, `telemetry_events`, `kernel_meta_counters`, `erased_runs_queue`（6 张） | 绑定旧单层 `Run` 命令与内存队列的瞬态运维表 | **C 直接废弃（由 `v2.2` 原生表重建）** | 旧瞬态幂等缓存无需跨代搬运；`v2.2` 直接启用 L3 统一写命令幂等表与 L4A `(watermark, dirty_facet_keys)` Outbox（按 `v2.2` §5.1，第一期**不建**高频遥测 TTL 表）。 |

### 3.3 `ownclass.db` 中的 52 张 `host_*` 业务表 + 1 个触发器 + 1 张幽灵表

| 现网表组（核准共 52 张 + 1 触发器 + 1 幽灵） | 具体表名 / 对象 | 裁决 | 单向洗库精确映射（已封堵全部 P0 漏数与炸库陷阱） |
| :--- | :--- | :---: | :--- |
| **账号、口令、会话与风控组（7 张 + 1 惰性表）** | `host_accounts`, `host_students`, `host_student_passwords`, `host_admin_accounts`, `host_disabled_accounts`, `host_sessions`, `host_login_rate_limits`（及 `host_student_passwords_migrated`） | **B2 主体与凭证分表洗库** | **P0 防重名炸库、防串号与防跨端口冲掉 `:443` Cookie 协议**：<br>1. **主体与登录凭证分离**：`principals` 以 UUID 为主键（天然兼容仅开免密链接无口令的受邀学生），`principal_credentials` 分离“全局唯一口令（原教师/个人主号）”与“`(space_id, local_login_name)` / `login_token_hash` 班级空间口令”——**严禁自动合并不同老师班级下的同名学生**（留给学生登录后自主绑定全局主号）；<br>2. **`/p` 个人双号确定性合并**：先断言每个 `account_kind="personal"` 命名空间下严格 `1 account : 1 student`，以 `account_id` 为唯一 `principal_id` 并生成个人私有书房 `Space(kind='personal')`；<br>3. **同主机跨端口 Cookie 异名隔离**：因 RFC 6265 下 `www.ownclass.top` 的 `:443` 与 `:8787` 共享 Cookie 池，`v2.2` 域二单一会话必须启用全新独立 Cookie 名（如 `__Host-ownclass_v22_sid` / `ownclass_v22_sid`），严禁读写或登出清除 `:443` V2 现网的 `tutor_session` 与 `tutor_student_session`；<br>4. `host_admin_accounts` 与 `host_disabled_accounts` 无损迁入域二实例管理员权限与封禁状态。 |
| **班级课程目录组（3 张）** | `host_courses`, `host_course_members`, `host_course_items` | **B2 联查 KV 还原树结构** | 班级迁为域二 `Space(kind='class')` + `space_memberships`；`host_courses` + `host_course_items` **必须联合 `host_kv_prefs` 中的 `course_item_parents` 与 `course_item_publish_at`** 完整还原课程章节层级树与定时解锁规则，写入 L1 课程容器 `Manifest` 槽与 `Contains` 边。 |
| **题库、讲义、导入与配套关联组（9 张）** | `host_library_folders`, `host_library_units`, `host_library_lectures`, `host_library_question_edits`, `host_library_unit_companions`, `host_content_import_keys`, `host_content_imports`, `host_content_lesson_units`, `host_content_lesson_supersessions` | **B2 归一实体与图谱边** | 文件夹/单元/讲义/单题洗入 L1 `entities` + 分槽组件；`question_edits` 与 `supersessions` 洗入 L1.3 `entity_revisions` 与 `Deprecated/Superseded + Derives` 边；**`host_library_unit_companions(unit_id, lecture_id)` 显式转为 L1.2 `Explains`（讲义阐释单元）图谱边**。 |
| **作业发布、母题溯源、草稿与做题组（18 张 + 1 触发器 + 1 惰性临时表）** | `host_assignments`, `host_assignment_policies`, `host_assignment_units`, `host_assignment_students`, `host_assignment_batches`, `host_assignment_question_origins`, `host_assignment_specs`, `host_learning_attempts`, `host_course_attempt_sources`, `host_lesson_redo_operations`, `host_learning_answer_drafts`, `host_answer_draft_conflicts`, `host_frozen_draft_ink`, `host_submission_audit`, `host_run_origins`, `host_submitted_evidence`, `host_native_submission_scratch`, `host_lecture_events`（触发器 `trg_hla_unique_course_attempt`；临时表 `host_learning_attempts_with_wrong`） | **B2 溯源归一洗入真源，双写表与触发器 C 废弃** | 1. **P0 母题身份归一**：调用 `learning-question-origin.ts` 完整消解算法消费 `host_assignment_question_origins` + `host_assignment_units`，将历史合成 `an_<sha256>` 节点作答 100% 归并锚定回对应题库母题 `Entity` 及发卷时刻 `entity_revisions` 快照哈希（发卷后被改过的题目自动补齐历史前驱 Revision 供 `snapshot_locks` 锁定）；<br>2. 策略与发卷批次洗入 `cohort_sessions` + `participant_runs`，草稿与提交笔迹洗入 L3 工作区草稿表与 `artifacts_principal/<principal_id>/`，讲义互动洗入 L2 `causal_events`；<br>3. 双写汇总表 `host_learning_attempts` 与旧触发器 `trg_hla_unique_course_attempt` 直接退役，由 L4A `4.1` 与 L4B `4.5` 派生。 |
| **批阅、存疑旗标、首答状态位、旧卷提示反思与错题重练组（7 张）** | `host_question_rubric_reviews`, `host_question_learning`, `host_question_corrections`, `host_legacy_run_focus`, `host_legacy_response_metadata`, `host_wrong_practice_operations`, `host_wrong_practice_sources` | **B2 全量提取有效信号后退役旧表** | **P0 严禁误判为 `C`**：<br>1. `host_question_learning.student_flag = 'unsure'` 注入对应 L2 `Attempt` 现场信封第 6 维「元认知存疑校准」；未交卷草稿将 **`student_flag`、`answered_once`（`0 \| 1` 首答状态位）与可空 `change_count`** 完整迁入 L3 草稿元数据（确保切流后续答首次落笔不误计修改次数、后续修改精确累加，且采集前历史 `change_count = NULL` 保持 `null` 不强转 `0`），已交卷 `active_sec / change_count` 迁入事件扩展指标；<br>2. `host_legacy_response_metadata` 中的 `hints_used` 注入现场信封第 2 维「参考暴露水位」，`reflections[]` 与 `host_question_corrections` 迁为 L2 `Synthesize` / 红笔订正记录；<br>3. `host_wrong_practice_sources` 按母题溯源算法将 `wrong_*` 二刷/三刷记录归并回原母题 `Entity`；<br>4. `host_question_rubric_reviews` 转为带服务端权威权重与 `errata_epoch = 1` 的 L2 `Evaluate` 事件。 |
| **随手记与分享组（4 张）** | `host_memos`, `host_memo_shares`, `host_memo_client_keys`, `host_memo_owner_sequences` | **B2 先过墓碑再洗入个人书房** | 先按 `authority.db` 的 `host_memo_client_keys` 剔除已删墓碑记录，活跃随手记洗入个人私有书房 `Space` 下的 L1 零摩擦 `Entity (kind='memo')`（带题目/讲义锚点的自动生成 L1.2 `Anchors` 边）；`host_memo_shares` 转为班级空间受控引用或独立脱敏副本。 |
| **公共媒体、教师课件附件、AI 连接与 16 键 KV 表（4 张）** | `host_media_namespaces`, `host_attachments`, `host_student_ai_connections`, `host_kv_prefs` | **B2 按权属精确分流** | 1. `host_media_namespaces`（题干配图）归 L1 `media_public/`；<br>2. **P0 纠偏 `host_attachments`**：该表是教师上传的班级课程资料（非学生提交物！）——班级课件洗入 **L1 资料 `Entity` + `media_public/`**（`teacher_only` 进 `restricted` 槽，`students` 进 `public` 槽）；`/p` 个人附件归个人书房；<br>3. `host_student_ai_connections` 归域三连接配置（凭原 `secret.key` 无损继承密文）；<br>4. `host_kv_prefs` **全部 16 个业务键逐键定向拆解**（见下表 3.4）。 |
| **已退役幽灵残留引用（1 张）** | `host_student_ai_tasks` | **C 立即物理清除** | 生产建表早已退役，在候选构建前连同 `host-blob-erasure.ts:42` 及伪造建表的旧测试一并 `git rm` 删除。 |

### 3.4 `host_kv_prefs` 全仓 16 个真实业务键定向拆解表（零漏项）

| 现网 `pref_key` 集合 | 现网真实承载数据 | `v2.2` 精确迁移落位 |
| :--- | :--- | :--- |
| `course_item_parents`, `course_item_publish_at`, `course_meta`（3 个） | 课程章节父子目录树（`host_course_items` 本身无父列！）、章节定时发布时间、课程归档元数据 | **L1 课程容器 `Entity`**：`Manifest` 编排清单组件槽的树状层级、定时条件激活表达式与实体生命周期状态。 |
| `student_meta`, `login_name`（2 个） | 学生归档状态、教师备注标签、链接/口令登录开关与班级内登录名 | **域二 `space_memberships` 成员元数据 + `principal_credentials` 空间登录开关**。 |
| `api_token`（1 个） | 教师 MCP 令牌 SHA-256 哈希与 `secret.key` 加密密文 | **域二 `Principal` 统一 MCP / API 凭证表**（外部已配好的 Claude / Cursor MCP 客户端切流零中断）。 |
| `ai_settings`, `ai_policy_override`, `practice_feedback`, `capability_profile`（4 个） | 班级默认 AI 伴学档位、单学生 AI 覆写策略、练习提交反馈披露策略、门户能力档位 | **域二 `Space` 默认五维场次策略模板与单主体参与策略覆写**。 |
| `account_kind`, `settings`（`__system__/__admin__`）（2 个） | `/p` 个人账号标记（`"personal"`）、全站开放注册与个人邀请码系统配置 | **域二 `Space` 类型判定依据与实例级系统设置表**。 |
| `ink_profiles`, `student_ink_profiles`, `registered_devices`, `ai_prompts_slots`（4 个） | 教师侧对象结构 `{profiles}` 与学生侧裸数组 `profiles` 触控笔压感配置、已注册设备、自定义 AI 提示词槽 | **域二主体跨设备配置表 + 域三提示词模板**（`/p` 双号合并时归一化两侧 JSON 结构并按 `updated_at` 与键名无损并集归并）。 |

### 3.5 `ownclass.annotation.db`（3 张）、`ownclass.cognitive.db`（9 张）与磁盘/浏览器存储裁决表

| 存储面与对象 | 现网结构与独立审查核实结论 | 裁决 | `v2.2` 物理收口与无损迁移规则 |
| :--- | :--- | :---: | :--- |
| **`ownclass.annotation.db`（3 张）**<br>`node_annotations`, `historical_node_annotations`, `annotation_idempotency` | 强绑 `(run_id, node_id)`，无考试 Run 无法做常青读书批注，且跨库无法与 L2/L3 单事务原子提交 | **B2 合入 `workspace.db` 后退役分库** | 洗入 `workspace.db` 的 **L3.1 私有交互工作区四图层草稿表**（`authoring / scratch / correction / evergreen`）与定格后的 **L2 `Annotate` 事件 + `artifacts_principal/<principal_id>/`**，消去第 3 个 SQLite 分库。 |
| **`ownclass.cognitive.db` 权威子集（5 张有效 + 1 张死表）**<br>`chat_session_transcripts`, `memory_user_overrides`, `exploration_trails`, `asset_pin_ledger`, `study_schedule_records` + 死表 `experiment_assignments` | **P0 纠偏**：`chat_session_transcripts` 混装了 4 类完全不同权属的业务资产；`study_schedule_records` 属权威子集；`experiment_assignments` 全仓生产调用数为 0 | **5 张 B2 精确分流 / `experiment_assignments` 断言空表后 C 删除** | 1. **`chat_session_transcripts` 四路拆分**：① `learning-report:*`（教师正式签发学情报告）$\rightarrow$ 空间报告 `Entity` / L2 `Synthesize`（严守教师署名与权限）；② `attempt_review_*` $\rightarrow$ 域三整卷复盘记录；③ `ai_task_*`（`purpose='rubric_opinion'` 教师批阅 AI 意见）$\rightarrow$ 域三教师提案归档（严禁对未放榜学生暴露）；④ 学生伴学 `ai_task_*` / `v2-history:*` $\rightarrow$ 域三伴学对话表 + L2 `Observe Aid` 引用；<br>2. `memory_user_overrides` 与非空 `study_schedule_records`（如显式 `skipped`）洗为 **L2 `Calibrate`（主体校准）事件**；`exploration_trails` 洗为 L2 `Consume` 事件；`asset_pin_ledger` 引用产物核验归入主体提交池；<br>3. `experiment_assignments` 断言 `COUNT(*) == 0` 后彻底不建表，消去第 4 个 SQLite 分库。 |
| **`ownclass.cognitive.db` 可重建投影子集（3 张）**<br>`memory_auto_projections`, `skill_execution_traces`, `cognitive_projection_cursors` | `clearRebuildableProjections()` 显式声明的可清空派生表（`skill_execution_traces` 生产 0 写入） | **C 不迁旧缓存，由 L4A 重算** | 旧派生缓存不搬运；`v2.2` 第一期由 L4A `Entity Facets` 稀疏刻面池（`4.1` 教务 + `4.2` 收敛错题 Gap，含 `Why Trace`）从 L2 真源确定性构建。 |
| **物理密钥 `secret.key`、`shared/`、`blobs/` 与 `backups/`** | `secret.key` 守护全部已存 LLM API Key 与 MCP Token；`blobs/` 混存公共题干图、教师课件、学生答题笔迹、随手记音图与 **`blobs/ai-task-materials/*` 伴学手写截图** | **`secret.key` A 原位保留 / 目录 B2 分池** | 1. **`secret.key` 原位保留严禁覆盖**；`shared/` 共享讲义迁入域二共享题库空间 `Space(kind='shared_library')`（或外置为域二文件仓桥接源）；<br>2. **`media_public/`（L1 公共媒体池）**：迁入 `blobs/media/*` 与班级 `blobs/attachments/*`；迁移器同步改写 Markdown `blobs/media/...` 引用并保留只读网关映射防 404；<br>3. **`artifacts_principal/<principal_id>/`（L3 主体私有提交产物池）**：全量收拢 `blobs/*.r<rev>.*`、`blobs/memos/*`（已分享给班级的随手记媒体独立复制脱敏副本）与 **`blobs/ai-task-materials/*`**，个人遗忘擦除时按主体目录 `O(1)` 物理粉碎。 |
| **浏览器端 `IndexedDB` (`ownclass_plane3_offline_v2`) 与 `localStorage`** | **P0 纠偏**：旧库共 4 张表（`tombstones`、`drafts`、`base_images`、`ink_vault_kv`），其中全量笔迹实存于 `STORE_VAULT_KV`（含 4 元组 `ownclass:correction-pad:v1:` 的 `local_only` 纯本地红笔订正！）、`STORE_DRAFTS` 通过 `sharedBaseImageId` 关联 `STORE_BASE_IMAGES` 共享底图、`STORE_TOMBSTONES` 持有本地擦除防复活墓碑；`localStorage` 存有笔感绑定与纸纹偏好 | **B1 四表联动只读抢救探针 + `legacyFallbackKeys`** | 1. 新前端启用 `ownclass_v2_2_offline_v1`；首版内置只读迁移探针**必须先水合 `STORE_TOMBSTONES`（`run_erased` 与 `subject_erased`，缺元数据的旧结构化键命中主体墓碑时失败关闭）剔除已擦除草稿，再扫描 `STORE_DRAFTS`（按 `sharedBaseImageId` 联查 `STORE_BASE_IMAGES` 完整还原共享底图）与 `STORE_VAULT_KV` 全部 5 类前缀（兼容 5 元组与 4 元组 `local_only` 红笔订正）**，支持存活同步草稿自动按 `(run_id, node_id)` 补传上云或纯本地项一键导出 PNG/JSON；<br>2. 复用 `scoped-web-storage.ts` 原生 `legacyFallbackKeys` 无感承接本机 `ink-profile`、`formal-ink-bg` 与 `scratchpad-layout`。 |

## 四、全仓 15 个 Workspace 包与旧兼容胶水跨代去留表

| Workspace 包 / 核心胶水模块 | 现网职责 | 裁决 | `v2.2` 跨代落位与瘦身动作 |
| :--- | :--- | :---: | :--- |
| **`packages/better-sqlite3`** | 基于 `node:sqlite` 的零原生编译适配器（含连接计数 `countOpenConnections` 与安全表重建） | **A 原样保留** | 直接作为 `workspace.db` 与 `authority.db` 的底层 SQLite 驱动底座。 |
| **`packages/kits/ink-kit`** | 双端触控笔采集、压感墨水渲染与回放原语 | **A 原样保留** | 域一核心资产零改动保留，并将随手记遗留的旧 `PaperEditor` 统一收口至 `ink-kit`。 |
| **`packages/authority-store`** | `authority.db` 单调合规账本与 `ProductRecoveryCoordinator` | **A* 切断旧内核类型依赖并升级四范围穷举** | 域五核心底座；将其导入的 `PrincipalId / RunId / VersionedDigest` 等基础品牌原语下沉至零依赖 L0 契约底座，彻底断开对 `@learning-kernel/core` 的依赖；将 `listAllErasures()` 升级为四范围（`run / subject / entity / space`）穷举反序列化（未知值失败关闭）。 |
| **`packages/workspace-shell`** | 前端工具互斥激活纯函数状态机与单调投影水位门卫 | **A* 切断旧内核类型依赖后保留** | 域一前端状态协调核心；同样改依 L0 基础类型并对接 L3 四类工作区图层。 |
| **`packages/ownclass-web-sdk`** | 重复的面向对象版激活控制器 + 旧 `/api/v3/runs/*` HTTP 包装壳 | **C 整包废弃删除** | 消除双套激活控制器并存遗留，前端直接在 `apps/web` 薄封装消费 `@tutor/contract` 的 `4.5 / 4A` 视图 DTO，在候选构建前整包 `git rm`。 |
| **`packages/grading`** | 有理数/代数文本归一化与客观题判分纯函数（现仅返回 `boolean \| null`） | **B1 保数学底层 · 封装 L2.2 判分契约** | 保留 `rational.ts / normalize.ts` 纯函数算法，按 `v2.2` 模块 2.2 封装无状态入口 `evaluateDeterministicSlot`，统一输出 `0..10000` 归一化得分基点、诊断标签与 `grader_id + rule_version`。 |
| **`packages/md-dsl`** | Markdown 讲义/题目 DSL v2 解析器与 13 模块静态 Linter | **B1 保语法兼容 · 升级 L1 分槽编译器** | 教师存量 Markdown 语法 100% 兼容；编译入库时强制将标准答案、评分细则、分级提示物理剥离至 `restricted` 保密组件槽（落实承重墙 #2）。 |
| **`packages/contract`** | 前后端共享 Zod Schema | **B1 换代重构** | 删除伺候 52 张 `host_*` 表的碎片 DTO，重构为 L0 基础品牌原语 + `Skeleton / RedactablePayload` 双域契约 + `4.5` 实时场次视图 + `4A` `EntityFacet`（含 `Why Trace`）。 |
| **`apps/web` & `apps/server`** | 前后端主应用（含 981 行 `portal-compat-routes.ts`、`/p` `use-personal-pair.ts`、全仓 `runIdToUuid / publicStudentId` ID 混淆编解码胶水） | **B1 主体换代 + C 候选构建前删除全部兼容垫片** | `apps/web` 保留高品味纸墨 UI 与手写组件，切换消费 `4.5 / 4A` 视图；`apps/server` 接入域二单一 `Principal + Space` 网关（启用全新独立 Cookie 名，严禁读写或清除 `:443` V2 的 `tutor_session / tutor_student_session`）与域四引擎，**在 P1-3 切流候选分支构建前整块 `git rm` 物理删除 `/p` 双 Cookie 垫片、`portal-compat-routes.ts` 以及全部 `runIdToUuid / publicStudentId` ID 伪装胶水**（`v2.2` 原生采用标准 UUID）。 |
| **旧三平面 5 个包**<br>`kernel-core`, `kernel-runtime`, `ownclass-plugins`, `annotation-store`, `cognitive-core` | 旧刷题单层 `Run` 内核、全内存 `Map` 存储、双 Cookie 桥接与外挂分库 | **C 整包退役 → 由原生 `v2.2` 域四引擎接替** | 绝不在旧刷题内核上打补丁；新建纯净的单库域四分层包（`L0` 至 `L4`），单向洗库在 P1-2 对账通过后，于 P1-3 切流候选分支构建前将 5 个旧包一次性整包 `git rm` 退役。 |

## 五、`v2.2` 第一期 7 根承重墙新门禁矩阵与净室切流四步法

### 5.1 新一代门禁 1:1 守护 7 根永恒承重墙（严守第一期边界，不抢跑第二期）

| `v2.2` 永恒承重墙 | 接棒的新一代自动化门禁（精确落点与机制） |
| :--- | :--- |
| **墙 1｜严格单向依赖 + AI 提案隔离** | `oc-guard` 新 `gate:deps` 锁死域四 `L4 -> L3 -> L2 -> L1 -> L0`（L2 零反向导入 L3）+ 实时状态机 `INV-AI-8` 锁死一切 AI 衍生题目/细则/图谱边必落 `staging_proposals`，未经人类显式确认命令禁入 L1。 |
| **墙 2｜永恒实体 ID + 模块化分槽 + 保密物理剥离** | `@tutor/md-dsl` 分槽编译门禁：静态与单测双重断言任何 `visibility_tier = 'public'` 组件槽序列化载荷中零残留标准答案、评分细则与未解锁提示。 |
| **墙 3｜复合快照锁 + 母题归一化配分 + 跨空间物化** | L1 契约门禁：母题细则槽禁含绝对卷面分值（强制校验分项基点之和 `== 10000`）；班级发卷创建 `snapshot_locks` 时强制校验所引用的个人书房实体及配图已完成教学空间与 `media_public/` 不可变副本物化。 |
| **墙 4｜事实只追加 + 受控擦除门闩 + 集合级汇合仲裁** | ① **修正 P0-9 后的受控触发器锁**：`workspace.db` 设单事务门闩表 `_erasure_gate(active_erase_op_id)`——常规态（`IS NULL`）触发器封死 `causal_events` 一切 `UPDATE/DELETE`；合规擦除事务态（`IS NOT NULL`）仅放行私有独占空间行 `DELETE` 与跨主体事件执行者假名化 + `redactable_payload_json = NULL`，**在任何状态下永久封死修改 `skeleton_json`、`event_seq` 与双时态时间戳**；<br>② **属性随机乱序汇合测试**：对任意并发 `Attempt / Evaluate / Errata / Override` 全排列断言 `3.3` 四阶段仲裁 100% 收敛至唯一终态且 `stale_epoch` 胜出必标 `needs_human_recheck = true`。 |
| **墙 5｜六维现场信封服务端权威签章** | 边界 Schema 门禁：客户端写命令输入契约物理剔除 `authority_weight`、`exposure_watermark`、`ai_assistance_level`、`container_kind` 四项服务端权威签章字段。 |
| **墙 6｜6 规则双层状态机 + 第一期防泄密视图 + 分治放榜** | 有界 BFS 穷举验证 `3.1` 6 条转移规则（含 `LOCKED_EXPIRED -> IN_PROGRESS` 延期电平重算与放榜后勘误 `Govern.RunUnpublished -> 二次 RunReleased`）、`3.2` 第一期防泄密非干涉性（保密槽裁剪、未解锁图谱邻域遮蔽、闭卷禁伴学 AI、单场次 `O(1)` 放榜门禁）与 `4.2` `pending_release_keys` 重折叠数学等价性（*注：活跃闭卷全文/向量检索收缩随第二期 `4.6` 上线同步挂接*）。 |
| **墙 7｜物理双库 + 双产物池隔离 + 四范围假名碎纸保因果骨架** | 新双域擦除与恢复重放集成门禁：实测断言 `media_public/` 与 `artifacts_principal/` 零交叉引用；模拟恢复旧备份重放 `authority.db`（覆盖 `/p` 合并主体旧双侧墓碑、随手记已删墓碑及开新写后 `run / subject / entity / space` 全部四种擦除范围，且断言未知 `scope_kind` 失败关闭），验证私密载荷与个人提交目录 100% 归零且同班教师花名册与他人历史总分零漂移。 |

### 5.2 净室建设与原子切流四步节奏

1. **第一步｜L0 破耦与净室立核**：基于远端 `origin/v3` 最新 `HEAD` 切出分支，先抽出零依赖 L0 基础契约包（解开 `authority-store` 与 `workspace-shell` 对旧 `kernel-core` 的依赖），在隔离工作树中建立 `v2.2` 第一期 `workspace.db` 原生 DDL、`L0 -> L4` 核心模块与上述 7 道承重墙新门禁（全程零 `host_*` 引用）。
2. **第二步｜域二统一身份与域一工作台收口**：落地单一 `Principal + Space`（分离全局凭证与班级空间凭证，启用与 `:443` V2 物理异名的专属会话 Cookie）、双产物池路由与 `4.5 / 4A` 前端视图对接，原位承接 `ink-kit` 与客户端 `ownclass_plane3_offline_v2` 四表联动离线笔迹只读抢救探针（先水合 `STORE_TOMBSTONES` 过滤，再联查 `STORE_BASE_IMAGES` 与 `STORE_DRAFTS / STORE_VAULT_KV`）。
3. **第三步｜一次性单向洗库器实测对账**：编写 `migrate-v3-to-v2_2`（覆盖上述全部 P0 规则：先过 `authority.db` 与 `host_memo_client_keys` 墓碑、`/p` 双号与双侧笔感配置归一化合并、16 项 `host_kv_prefs` 还原章节树与 MCP 令牌、母题溯源归一、`unsure` 存疑旗标与 `answered_once` 首答状态位/首答聚合及旧卷提示入信封、`chat_session_transcripts` 四路拆分、物理双池搬迁，且开新写前不向实时 `erasure_ledger` 写入新枚举），拿 `:8787` 真实备份镜像实跑 100% 自动化对账。
4. **第四步｜候选构建前源码清零、原子切流与旧数据载体按保留期退役**：在 P1-3 切流候选分支构建前整块 `git rm` 物理删除 52 张 `host_*` 表服务、`portal-compat-routes.ts`、旧三平面 5 个刷题/分库包、`@ownclass/web-sdk`、12 个 `scripts/migrate-v2-*.mjs` 脚本及全部旧脚手架门禁；运行目录外独立冷备保全 `:8787` 旧发布归档包与旧四库快照后执行单向洗库切流，通过四端只读抽测、同域名 `:443 / :8787` 双站 Cookie 互不干扰抽测与隔离副本写入冒烟后开放新写、启用四范围擦除扩展并将候选分支合入 `v3`；运行目录外保全的旧四库快照在度过保留期后按合规擦除规则退役销毁。
