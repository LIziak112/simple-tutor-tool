# OwnClass `v2.2` 跨代内核换心实施路线与验收规范

> **定位与适用边界**：本文档定义 OwnClass 从 `v3` 基线向 `v2.2` 原生内核换心的分步实施范围、刚性约束与实测验收标准（聚焦 **`P0-1` 至 `P1-3` 内核换心与现网顶层功能 1:1 平替**，阶段三增量新功能全面冻结）。
> - **代码仓开发与沙箱验收期（`P0-1`～`P1-3`）**：全程在本地或任意云端开发沙箱（Node `24.x`）内闭环完成，依托 `tests/harness/` 与 `samples/{qm,v2}/` 实测验证，**无需连接线上服务器或访问 `/opt/ownclass-v3` 生产目录**。
> - **线上 `:8787` 切流部署期（`G7` 运维规程）**：待 `P1-3` 纯净新内核全量门禁与测试通过后，由运维/人工在线上服务器按本文 `G7` 停写洗库与回滚规程执行。下列门槛均为待验收条件，不是既成实测结果。

## 一、唯一权威架构基准与双基线分列

一切代码实现、表结构设计、数据洗库与门禁换代均以 `docs/architecture/` 下另外两份定稿文档为最高依据：

1. **终态架构上位法**：`docs/architecture/ownclass_v2.2.md`（定义五大正交宏域、域四 `L4 -> L3 -> L2 -> L1 -> L0` 严格单向分层、四条第一性公理、第一期/第二期分界及 **7 根永恒承重墙**）。
2. **存量去留与防丢数裁决表**：`docs/architecture/v3_to_v2_2_triage_manifesto.md`（定义现网 4 库 88 张活跃 SQLite 表、16 项 `host_kv_prefs` 业务键、物理目录、15 个 Workspace 包及 Go/Node 双栈门禁的五档去留裁决）。

### 双基线分列与旧根文档排雷

- **线上 `:8787` 存量数据快照基线（`v3 @ 04236d5`，发布号 `20261216-04236d58`）**：线上 `:8787` 当前实际服役进程及《跨代架构裁决清单》盘点的 4 库 88 张活跃表、磁盘目录截面锚定于 `04236d5`。
- **代码仓开发与门禁起点基线（`LIziak112/simple-tutor-tool` 远端 `origin/v3` 最新 `HEAD`）**：在 `04236d5` 之后，`v3` 分支仅增量合入了 CI 冷构建顺序门禁（`a4d20e7`）、I16 题型收口（`b5126f3`）、前端并发测试窗口隔离（`876e7fd`）及 `docs/architecture/` 文档，业务数据库 Schema 与 `04236d5` 零差异。**切出开发分支与核对门禁一律以 `origin/v3` 最新 `HEAD` 为准，严禁回退至 `04236d5`**。
- **旧根文档排雷**：在 `P1-3` 物理删旧代码前，根目录 `AGENTS.md` 中的旧三平面目录树（`kernel-core` / `kernel-runtime` / `ownclass-plugins` / `annotation-store` / `cognitive-core`）仅描述待退役 `v3` 存量代码现状，绝非目标架构；凡与 `docs/architecture/` 三份文档冲突的旧三平面划分、52 张 `host_*` 表或旧擦除表清单，一律以 `docs/architecture/` 为准。

## 二、目标部署拓扑与运行时刚性约束（代码设计硬边界）

开发沙箱无需连接下列线上机器，但新内核、会话网关与洗库脚本的代码实现必须原生适配以下真实部署边界：

| 站点与访问入口 | 当前运行服务 | 线上目录与反代拓扑 | 代码与切流边界约束 |
| :--- | :--- | :--- | :--- |
| **正式生产主站**<br>`https://www.ownclass.top`（`443` HTTPS） | **OwnClass V2 生产版**<br>`simple-tutor-tool.service` | `/opt/simple-tutor-tool`<br>Nginx 反代 `127.0.0.1:8081` | **严禁触碰或污染会话**。同主机名 `www.ownclass.top` 下不同端口共享浏览器 Cookie 池（RFC 6265 §8.5），新代码严禁读取、覆盖或登出清除 `443` 主站的 `tutor_session` 与 `tutor_student_session`。 |
| **先行换心目标站**<br>`https://www.ownclass.top:8787`（`8787` HTTPS） | **OwnClass V3 测试版**<br>`ownclass-v3.service`（用户 `tutor`） | 代码 `/opt/ownclass-v3/releases/*`<br>数据 `/opt/ownclass-v3/shared/data-v3`<br>环境 `/opt/ownclass-v3/shared/env/ownclass-v3.env`<br>Nginx HTTPS 反代 `127.0.0.1:18787`（HTTP） | **本次净室换心与单向洗库目标**。端口不同带来独立 `IndexedDB / Web Storage / Service Worker`，但 Cookie 必须靠全新独立名称物理隔离；存量数据通过停写短窗口单向洗库迁入 `v2.2`，**严禁设计运行时双写或旧表兼容回读**。 |
| **数学互动探究子站**<br>`https://math.ownclass.top`（`443` HTTPS） | 静态数学探究实验室 | `/var/www/math-lab/index.html` | **完全物理独立**，零交叉。 |

### 硬件、反代与运维刚性约束

1. **`2 GiB` 内存硬限与流式 SQLite 铁律（`2 vCPU / 2 GiB RAM + 2 GiB Swap`，Node `24.x`）**：
   彻底废除旧 `SqliteKernelStore` 启动时全库加载进内存 `Map` 的做法。`v2.2` 必须 100% 采用 SQLite 索引流式读写与分页游标（开启 `journal_mode = WAL`、`busy_timeout`、`foreign_keys = ON`）；运行期与洗库期 Node 峰值 RSS 均须 `< 512 MB`，且在 `10x` 数据量级放大压测下 RSS 增长接近常数。
2. **HTTPS 反代协议识别与 `__Host-` Cookie 签发约束**：
   线上 Nginx 终止 TLS 后以 HTTP 转发至 `127.0.0.1:18787`。域二会话网关必须遵循受控 `TRUST_PROXY` 配置识别 `X-Forwarded-Proto: https`——在直连 HTTPS 或可信反代 HTTPS 下签发 `__Host-ownclass_v22_sid`（`Secure; HttpOnly; SameSite=Lax; Path=/`，禁设 `Domain`），在本地纯 HTTP 测试环境自动回落 `ownclass_v22_sid`，杜绝反代后 Cookie 无法落盘导致登录死循环。
3. **国内网络零外部公网 CDN 与部署构建铁律**：
   生产前端与导出包严禁引用任何外部公网 CDN 脚本、样式或字体（`oc-guard` Rule 17）；发布构建须同时产出服务端与前端静态产物（`npm run build && npm run build --workspace web`）；部分表为 `WITHOUT ROWID`（禁依赖隐式 `rowid`）；线上运维脚本兼容 `/bin/sh`（`set -eu`，不用 `-o pipefail`），冷备拷库前须确保进程停稳或执行 `PRAGMA wal_checkpoint(TRUNCATE)`，以 `root` 操作后须恢复 `chown -R tutor:tutor`。

## 三、核心换心方法论与 6 条死规矩（「承重墙先行 + 等价平替收口」）

1. **死规矩一｜严禁“旧脚手架反客为主”（门禁随新架构换代）**
   - 严禁在 52 张 `host_*` 表或旧 `@learning-kernel/{core,runtime}` 上通过 `ALTER TABLE` / 增量补丁缝合 `v2.2`；
   - 严禁保留 `/p` 个人端“影子老师号 + 影子学生号”双会话双 Cookie 垫片（`portal-compat-routes.ts`、`use-personal-pair.ts`）；
   - 旧脚手架门禁（如 `HOST_RUN/SUBJECT_ERASURE_TABLES` 硬编码数组、旧 `SpecCompiler`“无答题槽禁建节点”断言、`v2 -> v3` 行数脚本）随旧代码退役，新代码直接挂载守护 `v2.2` **7 根承重墙**的新门禁。
2. **死规矩二｜严守“换底期新功能冻结令”与依赖纪律**
   - 在完成 `P1-3` 删光旧包袱之前，**严禁混入任何现网 V3 尚未上线的新功能**，严禁擅自引入未经授权的第三方运行时依赖；
   - 严格遵循 `ownclass_v2.2.md` §5.1 分期红线：**第一期绝不抢跑建设 `4.6` 全文/向量混合检索分片、`4.3` 六态认知扎根度、`4.2` 好奇心重力池、`4.4` 三通道调度器、`3.1` 通用命名席位令牌表、`2.1` 高频遥测缓冲池或外部文件仓双向桥接器**；
   - 唯一业务标尺：**用纯净 `v2.2` 底座 100% 等价承接现网 `/t`（教师）、`/s`（学生）、`/p`（个人）、`/a`（管理与热备恢复）及 MCP 的全部既有顶层功能，界面体感零退化、双端触控笔手写坐标零漂移**。
3. **死规矩三｜净室新建 + 双入口共存冻结旧 V3 作黄金对照 + `P1-3` 物理删光旧代码**
   - `v2.2` 核心层在全新包/目录中净室构建，只读写 `workspace.db + authority.db` 与物理双产物池（`media_public/` + `artifacts_principal/<principal_id>/`），并用 `oc-guard` 锁死**新模块对旧 `host_*` 及旧三平面包的引用数为 `0`**；
   - **`P0-4` 至 `P1-2` 期间实行双入口隔离并冻结旧 V3 读写行为**：`v2.2` 启用独立的服务启动入口与测试 Harness（供 `P1-1` 前端换源与顶层业务测试切入），**严禁修改或破坏 `tests/harness/in-process-v3-server.mjs` 与旧 V3 后端路由**，确保 `P1-2` 拥有未改动的真实旧 V3 作为黑盒黄金对照基准；新旧共存期若需为静态门禁配置任何临时豁免项，须逐条登记并在 `P1-3` 100% 撤回清零；
   - 严格区分两类退役生命周期：**① 源码层在 `P1-3` 候选提交中整块 `git rm` 物理删除** 52 张 `host_*` 表服务、`portal-compat-routes.ts`、旧三平面 5 个包、`@ownclass/web-sdk`、全部 `runIdToUuid / publicStudentId` ID 伪装层及 **12 个 `scripts/migrate-v2-*.mjs` 脚本**（顶层业务/API/E2E 测试作为不变量严禁删除或弱化断言，仅强耦合旧内部包的单测允许随旧包退役并须由新核测试等价覆盖）；**② 数据载体层**在线上运行目录外独立冷备保全旧四库快照与回退包，待切流稳定过保留期后按合规擦除规则销毁。
4. **死规矩四｜单向洗库器（`migrate-v3-to-v2_2`）源目录只读防爆规范与 9 项源码级防丢数/防复活协议**
   洗库器必须对**旧 4 库及旧附件/媒体源目录（`blobs/`、`shared/`）全程严格只读**——向全新空目标目录输出新库（目标目录非空硬报错拒写，支持 `--dry-run` 预检），附件与图片仅允许复制或校验后的硬链接进入新双池，**严禁原地 `rename / mv`、修改或删除源目录任何文件**（确保线上 1 分钟回滚至旧 V3 后全部历史图片与手写笔迹零 404）；同时对历史脏数据执行分级策略（核心账本/分数/外键/墓碑不一致或文件缺失立即 Fail-fast 中止回滚；已删实体残留孤儿缓存输出结构化隔离审计报告，严禁静默吞数），逐条落实以下 9 项协议：
   - **① 合规棘轮与随手记删除墓碑防复活**：原位保留 `authority.db` 绝不重置水位；迁移任何业务载荷前重放 `erasure_ledger` 及 `host_memo_client_keys` 中 `state IN ('deleted', 'erased')` 的单删随手记墓碑；在 `v2.2` 为迁移主体建立无明文**历史墓碑匹配键索引**（同时收录 `/p` 合并前双侧 `learner_opaque_id` 与 **NUL `\0` 分隔**的 `sha256(legacy_ns + '\0' + legacy_id)`），确保恢复旧备份重放旧墓碑 100% 命中合并后主体。
   - **② 身份主体与空间凭证分表（防跨班重名炸库与防串号）**：`principals` 以 UUID 为主键（兼容仅开免密链接无口令的班级学生），`principal_credentials` 分离“全局唯一登录凭证（教师/个人）”与“`(space_id, local_login_name)` / `login_token_hash` 班级空间凭证”，**严禁靠猜测同名自动合并不同班级的学生**；`/p` 个人双号先校验 `1:1` 基数再合并为单一 `Principal` 与 `Space(kind='personal')`，并将双侧 `ink_profiles`（对象 `{profiles}`）与 `student_ink_profiles`（裸数组 `profiles`）、`ai_prompts_slots`、`registered_devices` 归一化无损并集归并。
   - **③ `host_kv_prefs` 全部 16 个业务键逐键定向拆解**：消费 `course_item_parents` + `course_item_publish_at` + `course_meta` 完整还原课程章节父子树（`host_course_items` 表自身无父列）与定时发布规则写入 L1 课程容器 `Manifest` 槽；保留原 `secret.key` 不变，无损迁移 `api_token`（教师 MCP 令牌）与 `host_student_ai_connections`（个人/学生 MCP 与大模型密钥），确保外部 MCP 客户端零中断；迁移 `student_meta / login_name`、`ai_settings / ai_policy_override / practice_feedback / capability_profile` 及 `__system__/__admin__` `settings`。
   - **④ 元认知“存疑”旗标、首答状态位与旧卷提示/反思零丢失**：`host_question_learning` 中的 `student_flag = 'unsure'` 注入对应 L2 `Attempt` 现场信封第 6 维（未交卷草稿连同 **`answered_once`（`0 | 1` 首答落位标记）与可空 `change_count`** 一并迁入 L3 草稿元数据，确保续答首次落笔不误计修改次数、后续改动精确累加且采集前历史 `change_count = NULL` 保持 `null` 不强转 `0`），已交卷 `active_sec / change_count` 与旧内核 `first_attempt / first_pre_reveal` 首答定格聚合状态（含 `hadPostRevealOnly`）无损迁入事件指标与场次聚合策略；`host_legacy_response_metadata` 中的 `hints_used` 注入现场信封第 2 维「参考暴露水位」，`reflections[]` 与 `host_question_corrections` 洗入 L2 `Synthesize` / 红笔订正记录。
   - **⑤ 历史作业/错题重练向题库母题 `Entity` 溯源归一**：复用 `learning-question-origin.ts` 消解算法消费 `host_assignment_question_origins` + `host_wrong_practice_sources` + `host_assignment_units`，将合成节点（`an_<sha256>`、`wrong_*`）历史事件统一归并锚定回 L1 母题 `Entity` 及对应历史 `entity_revisions` 快照；将 `host_library_unit_companions(unit_id, lecture_id)` 转为 L1.2 `Explains` 知识图谱边。
   - **⑥ 物理双产物池精确按权属分流**：`host_attachments`（`blobs/attachments/*` 教师课程资料）在班级下归入 **L1 资料 `Entity` + `media_public/`**（按 `teacher_only / students` 分入 `restricted / public` 槽），连同 `blobs/media/*` 题干配图入 `media_public/`（同步改写 Markdown `blobs/media/...` 引用或配网关只读路由防 404），`shared/` 共享讲义迁入 `Space(kind='shared_library')`；学生私有的 `blobs/*.r<rev>.*`、`blobs/memos/*`（已分享给班级的随手记媒体独立复制脱敏副本）及 **`blobs/ai-task-materials/*`（AI 伴学手写截图）** 全量归入 **`artifacts_principal/<principal_id>/`**（全程只读拷贝/硬链，严禁原地 `mv` 破坏源 `blobs/`）。
   - **⑦ `cognitive.db` 多态表四路分流与主体校准落账**：`chat_session_transcripts` 按前缀拆分为四路——`learning-report:*`（教师签发学情报告 $\rightarrow$ 空间报告资产，保教师署名权限）、`attempt_review_*`（整卷复盘）、`ai_task_*` 且 `purpose='rubric_opinion'`（教师主观题批阅 AI 提案归档，禁对未放榜学生泄露）、普通学生伴学 `ai_task_*` / `v2-history:*`（域三伴学对话 + L2 `Observe Aid`）；`memory_user_overrides` 与非空 `study_schedule_records`（如显式 `skipped`）洗为 L2 `Calibrate` 事件；死表 `experiment_assignments` 断言空表后废除。
   - **⑧ 客户端离线笔迹四表联动只读抢救与本地偏好无感承接**：随手记旧 `PaperEditor` 统一收口至 `@ownclass/ink-kit`；新前端内置只读探针**完整联动读取旧 IndexedDB `ownclass_plane3_offline_v2` 全部 4 张表（`tombstones`、`drafts`、`base_images`、`ink_vault_kv`）**——① **必先水合 `STORE_TOMBSTONES`（`run_erased` 与 `subject_erased` `originErasureSeq <= erasedThroughSeq`，缺元数据的旧结构化键命中主体墓碑时失败关闭）**防本地擦除草稿复活；② 扫描 `STORE_DRAFTS` 时**按 `sharedBaseImageId` 联查 `STORE_BASE_IMAGES` 还原共享底图**，并扫描 `STORE_VAULT_KV` 全部 5 类前缀（含 4 元组 `ownclass:correction-pad:v1:[ns, accountId, runId, nodeId]` 的 `local_only` 纯本地红笔订正）；仅对未命中墓碑、允许同步且已验归属的草稿支持幂等补传，纯本地项仅允许本人确认后本地导出 PNG/JSON；复用 `scoped-web-storage.ts` 的 `legacyFallbackKeys` 承接本机笔感与纸纹偏好。
   - **⑨ `causal_events` 单事务受控擦除门闩触发器**：`causal_events` 物理分列 `space_id`、执行者/归属主体列、`redactable_payload_json` 与零 PII 的 `skeleton_json`；通过单行门闩表 `_erasure_gate(active_erase_op_id)` 配合 SQLite 触发器——常规态（`IS NULL`）封死一切 `UPDATE / DELETE`；域五擦除事务态（`IS NOT NULL`）允许硬删私有独占空间行、假名化跨主体共享事件主体列并置空 `redactable_payload_json`；**任何状态下永久禁止修改 `skeleton_json`、`event_seq`、`occurred_at` 与 `recorded_at`**。
5. **死规矩五｜Go `oc-guard` 与 Node 门禁源码成对同步更新（杜绝“空跑假绿”与 CI 双栈断层）**
   修改或重定向任何门禁时，必须**成对同步更新 `scripts/*.mjs` 与 `tools/oc-guard/*.go` 源码**（纯 Node 沙箱无 `go` 编译器时 `gate:fast` 会自动回退 Node 运行，但双栈源码仍须同步对齐，确保 GitHub Actions `ubuntu-latest` 下 `step0-gates-negative.test.mjs` 双栈字节级一致测试通过）：`check-purity` 重定向后加扫描文件数 `> 0` 非空断言；同步更新 `check-ink-redlines` 手写宿主容器清单、`check-structural-redlines` 目标组件与 `workspacePath` 拷库保护；去除 `test-harness-hygiene` 写死的 `103 / 67 / 64` 固定文件数常数改为动态集合全覆盖断言；保留 CI 中 `npm run build` 先于 `sqlite-workspace-smoke.test.mjs` 的冷启动顺序门禁；同步升级 `run-mutant-audit.mjs`、`ops/*.mjs` 与 `learning-pack-*.ts` 对接双库双池。
6. **死规矩六｜可独立实测的小切片渐进验证漏斗**
   体量大的阶段（如 `P0-4`、`P1-1`、`P1-2`）按职责拆分为子切片做原子提交，每步落盘真实可运行代码与实测用例；中间切片通过 `npm run test:changed -- --base=<prev_sha> --slice` + 有界 BFS 状态机校验，阶段交界里程碑跑全量 `npm run gate:all`，最终 `P1-3` 收敛跑通 `npm run verify`（含真浏览器套件）。

## 四、分阶段实施切片与实测放行标准（`P0-1` → `P1-3`）

### 阶段一：底层换心（净室立好 `v2.2` 第一期底座与 7 道承重墙门禁，冻结旧 V3 不改）

- **P0-1｜L0 零依赖契约破耦 + 域五物理双库与双产物池地基**
  建立零依赖 L0 基础契约包（品牌 ID 原语、`ImmutableCausalSkeleton / RedactablePayload` 注册表），将 `packages/authority-store` 与 `packages/workspace-shell` 从旧 `@learning-kernel/core` 解绑；升级 `authority-store` 支持开新写后的四范围（`run | subject | entity | space`）穷举反序列化（未知 `scope_kind` 失败关闭，废除旧 `listAllErasures()` 非 `run` 一律落入 `subject` 的二元兜底，同时保留兼容只读模式供开写前校验）；搭好 `packages/better-sqlite3` 驱动下的 `workspace.db + authority.db` 双库底座（强制 `WAL + busy_timeout + foreign_keys=ON`）、`media_public/` 与 `artifacts_principal/<principal_id>/` 双产物池驱动（含路径穿越拒绝）、`_erasure_gate` 门闩契约与测试夹具，以及 `oc-guard` 域四单向依赖与零旧包引用门禁（承重墙 1、7）。
- **P0-2｜域四 L1 知识资产分槽底座 + L2 被动因果账本与归一化同步判分**
  落地 L1 `entities`、`entity_components`（`public` 与 `restricted` 物理分槽）、写时强制 `Derives | Assesses` 无环校验的 `knowledge_edges`、`entity_revisions` 与带 `errata_epoch` 及跨空间物化的 `snapshot_locks`；升级 `@tutor/md-dsl` 编译输出直接拆槽并加公开槽零答案残留门禁；同事务安装 L2 只追加 `causal_events` 与 `_erasure_gate` 触发器（首日起固化脱敏 `concept_ids` 与双时态时间戳），并将 `@tutor/grading` 10 种题型算法封装为 `0..10000` 基点无状态判分内核（承重墙 2、3）。
- **P0-3｜域四 L3 写事务编排、6 规则双层状态机、受限读取视图与集合级仲裁**
  落地 `3.1` 单一写命令事务编排（服务端强制签章现场信封前 4 维 + 弱网重复提交幂等防重）、`Cohort Session + Participant Run` 6 规则同步状态机（含 `LOCKED_EXPIRED -> IN_PROGRESS` 延期电平重算、放榜后勘误 `Govern.RunUnpublished -> 二次 RunReleased`）与四图层私有交互工作区；落地写命令提交后单进程 `4A` 同步步进钩子与进程异常重启后的游标启动追平（严守 `L4` 读入口零写库）；落地 `3.2` 第一期防泄密裁剪视图与 `3.3` 四阶段集合级 DAG 确定性仲裁器（`2A` 放行旧纪元人工分并标 `stale_epoch -> needs_human_recheck`），配套有界 BFS 状态机穷举与乱序全排列属性测试（承重墙 4、5、6）。
- **P0-4｜域二单一身份空间网关（独立服务入口 + 反代协议识别 + 独立 Cookie）+ 域三 AI 提案隔离 + L4 既有业务最小视图集**
  建立与旧 V3 入口隔离的 `v2.2` 独立服务端组装入口及同进程测试 Harness（保持 `tests/harness/in-process-v3-server.mjs` 原样不动供 `P1-2` 黄金对照）；落地域二单一 `Principal` 会话（全局凭证 + 班级空间凭证分离）与 `Space`（个人书房 / 班级 / 共享题库）权限网关、统一 MCP 鉴权及 `artifacts_principal/` 严格主体鉴权（实测跨主体 IDOR 越权、未登录与 `../` 路径穿越一律 `401/403/404` 拒绝）；兼容 `TRUST_PROXY` + `X-Forwarded-Proto: https` 启用专属会话 Cookie（HTTPS 下 `__Host-ownclass_v22_sid`，本地 HTTP 下 `ownclass_v22_sid`，严禁读写或清除 V2 的 `tutor_session / tutor_student_session`）；将现有 AI 伴学与主观题批阅辅助接入 `3.2` 受限视图与 `staging_proposals` 提案隔离（`INV-AI-8`）；点亮承接现网顶层功能所需的三个投影——**`4.5` 实时场次交互视图**、**`4.1` 课程目录与班级教务花名册（含离线学习包 ZIP 导出）**、**`4.2` 收敛错题本（Gap 轨 + 共享无状态提取情境分类器 + `pending_release_keys` 放榜重折叠）**。

### 阶段二：既有顶层功能 1:1 等价接管、三档夹具洗库对账与旧代码清零

- **P1-1｜前端四端（`/t` · `/s` · `/p` · `/a`）无感换源与手写底座收口**
  保持现网 UI 视觉与手写手感不变，将随手记旧画布统一收口至 `@ownclass/ink-kit`；前端请求层全面切换至 `v2.2` 独立服务入口、域二专属单会话 Cookie 与 `4.5 / 4.1 / 4.2` 标准 DTO（顶层业务 E2E 同步接入 `v2.2` 测试 Harness，保持 `in-process-v3-server.mjs` 纯后端写入与读快照能力完好）；植入旧 IndexedDB 四表联动只读抢救探针（先水合 `STORE_TOMBSTONES` 过滤、联查 `STORE_BASE_IMAGES` 还原共享底图、扫描 `STORE_DRAFTS` 与 `STORE_VAULT_KV` 含 4 元组红笔订正）与 `localStorage` `legacyFallbackKeys`，双栈更新手写坐标门禁并跑通四端业务与手写套件。
- **P1-2｜编写 `migrate-v3-to-v2_2` 单向洗库器并通过三档分层夹具（Tier A/B/C）100% 对账压测**
  完整实现死规矩四中的 9 条迁移规则、源目录与源附件全程只读（禁 `mv`）、`--dry-run`、空目录保护与脏数据分级审计；按三档夹具分责实测：
  1. **Tier A 保真黄金夹具（黑盒差分）**：100% 通过 `tests/harness/in-process-v3-server.mjs` 驱动未改动的真实旧 V3 业务写入接口（结合 `samples/{qm,v2}`）生成覆盖全部业务截面的旧四库与附件快照，先调旧 V3 读接口导出 Golden Snapshot，执行单向洗库与备份恢复重放后，再调 `v2.2` 读接口逐项黑盒差分对账（差异与复活数必须全为 `0`）；
  2. **Tier B 脏数据与历史态注入夹具（容错与遗留兼容）**：基于 Tier A 真实旧库克隆副本做受控最小注入（置历史遗留 `change_count = NULL`、制造孤儿缓存、模拟外键损坏与缺失源文件），专门验证历史空值保持、孤儿隔离报告与核心损坏 Fail-fast 回滚；
  3. **Tier C `10x` 规模克隆压测夹具（流式内存斜率）**：按真实旧库 Schema 将 Tier A 合法记录批量克隆放大至数万行事件/作答规模，实测洗库峰值 RSS `< 512 MB` 且相对 `1x` 呈近常数内存占用。
- **P1-3｜物理清零旧代码（含撤回全部过渡豁免）后的纯净新内核总验收 + 交付线上 `:8787` 切流运维包**
  在开发分支上按第三节死规矩三及裁决清单 §5.2 执行 `git rm`，彻底物理清零旧三平面 5 个包、`@ownclass/web-sdk`、52 张 `host_*` 表服务、`portal-compat-routes.ts`、`in-process-v3-server.mjs` 旧入口、ID 伪装胶水、12 个 `scripts/migrate-v2-*.mjs` 脚本及被替代的旧脚手架门禁，**100% 清零共存期临时门禁白名单/豁免**，同步更新 `AGENTS.md` / `README.md` 与 `ops/*.mjs`；在**全仓彻底无旧代码兜底、零回读旧表**的纯净状态下冷启动通过全套构建、门禁、四端顶层业务 E2E 与备份恢复测试，并输出线上 `:8787` 停写冷备、磁盘空间预检（`> 3×`）、洗库对账、切流与 1 分钟回滚命令清单。

### 逐关实测放行卡（缺证据即停，不得用回读旧表或弱化断言凑绿灯）

每行以上一行为硬依赖，漏测、跳过、零样本均不通过。

| 门 | 拦截的工程风险 | 必过实测放行试验 |
|---|---|---|
| G1 · P0-1 | 先装触发器后建表依赖倒置；删旧包后门禁扫空目录假绿 | 先立接口、包图及双库双池（`WAL + busy_timeout + foreign_keys=ON`）。注入 L2 反向依赖、旧包引用、空扫描、`../` 路径穿越与跨池引用，均须失败；恢复后通过。 |
| G2 · P0-2 | 保密答案残留公开槽；改母题污染历史考卷快照 | 建表和 `_erasure_gate` 触发器同事务交付；门闩关闭时改删均失败，打开也不能改骨架，异常回滚后仍关闭。公开槽查答案残留为零；改母题后旧卷快照不变，跨空间撤源仍可回放，细则合计 `10000` 基点。 |
| G3 · P0-3 | 客户端伪造签章；弱网重发双记；撤榜后读接口漏旧分或崩溃失步 | 服务端拒绝伪造前四维；重复提交同一写命令幂等不双记；模拟写完事件未步进即重启，启动自动追平游标；六规则 BFS 覆盖过期延期、交卷与勘误竞态；同组裁决乱序重复输入结果相同；跑通下方撤榜事务试验。 |
| G4 · P0-4 | 跨主体越权读私池；反代下 `__Host-` Cookie 失效；新旧入口混改破坏黄金基准 | `v2.2` 独立入口跑撤榜全试验（`in-process-v3-server.mjs` 零改动）；跨班同名、学生 A 读学生 B `artifacts_principal/`、学生取教师附件、AI 提案直写事实均拒绝；验证 `TRUST_PROXY + X-Forwarded-Proto: https` 正确签发 `__Host-ownclass_v22_sid`；完成墙 7 四范围（`run / subject / entity / space`）落账、穷举反序列化（未知 `scope_kind` 失败关闭）与 `restoreWithAuthority` 恢复重放；七墙逐项有正反例。 |
| G5 · P1-1 | UI 能开但业务细节退化；同域名双站 Cookie 互冲；手写坐标漂移 | 在 `v2.2` Harness 上对齐下方旧卷全链路、个人单会话、同主机不同端口双站 Cookie 并存（携带 `Path=/` 的 `tutor_session / tutor_student_session` 与 `v2.2` 新会话交叉登录、刷新、退出双向零干扰）、管理备份恢复、MCP 权限及离线导出；真实浏览器对每个手写容器比较缩放、旋转、重载后的逻辑坐标，差异零。 |
| G6 · P1-2 | 同源 SQL 盲区；原地 `mv` 附件毁掉回滚；小样本漏检全量内存驻留 | Tier A 真实旧 V3 黄金读快照 vs `v2.2` 黑盒差分比对下方九项（源目差集与业务差异均为 `0`），独立重建两次并做恢复演练，断言源四库与源 `blobs/` 文件零修改零丢失；Tier B 注入 `change_count=NULL` 与脏数据通过分级断言；Tier C `10x` 压测集峰值 RSS `< 512 MB` 且相对 `1x` 近常数；`--dry-run` 与非空目录拒写生效。 |
| G7 · P1-3 | 旧兼容代码或过渡豁免未删净暗中兜底；线上开写前污染 `authority.db` 阻断回退 | 代码仓候选分支完成旧代码 `git rm` 清零与过渡门禁豁免 100% 撤回，在零旧表回读下全量门禁与四端核心测试全绿；线上 `:8787` 部署时严格按下方切换与回退顺序逐关执行。 |

#### 撤榜：切断旧结果的时间是事务提交，不是后台任务完成

首次放榜会清空 `pending_release_keys[run_id]`。另建持久反查索引 `run → (principal_id, entity_ids, ancestor_concept_ids)`，依据 `snapshot_locks` 与 L2 `skeleton_json.concept_ids` 在撤榜事务内取新旧依赖并集，精确枚举 `(principal_id, target_key)`。同事务提交 phase、事件、索引更新、目标可见版本递增和持久失效记录。无关目标保持可读。

单场查权威 phase；跨场严守 L4 读路径零写副作用（`[READ_PATH_SYNC_MUTATION]`）：正常路径由应用层写命令边界在 L3 写事务提交后立即同步步进单进程 4A 消费者（含启动恢复排空），在本地同步 SQLite 事务内按剩余已放榜事实全量重折叠（严禁做增量减法逆推），原子发布结果、已应用版本和 Outbox，禁止旧版覆盖新版。L4 读入口、缓存命中、MCP、AI 上下文及离线 ZIP 即时流式输出均只读逐键校验 `applied_version == target_version`（发送前重验，在途响应版本变化则中止旧输出）；仅在消费者异常、并发在途窗口或故障注入显式暂停致 `applied_version < target_version` 时，读入口绝不写库，对落后键返回不可用（或纯内存只读现算不落盘），不能泄露旧分、计数、排序或提示。已下载副本无法远程收回。

验收：同一母题 A/B 两场均放榜并预热缓存。用可控步进消费者（Stepped Consumer）暂停消费，勘误 A 自动槽并提交；消费前逐出口读取、重放在途请求，断言旧值返回次数为 `0`、未受影响的目标仍可读。单步恢复后结果等于仅 B 全量重放。另测正常路径，写命令返回后立即只读请求已同步追平且不报不可用；用单调时钟记录提交至安全可读的 p95 和最大值，最大值须 `< 500ms`，不靠实睡轮询。再放榜 A，乱序、重复投递与中途重启后只计一次且等于全量重放。仅旧纪元人工分受影响且无待重判自动槽时不撤榜，标 `needs_human_recheck = true`；放榜后直接人工改判也须同步递增版本并重折叠。

#### 旧卷：从造卷到再次学习，而非只对总分

依据 `apps/server/src/learning-question-origin.ts`、`host-question-learning.ts` 的 `readQuestionLearning` / `recordDraftLearning`、`packages/kernel-core/src/rollup-policy.ts` 的节点首答/最优/末次聚合策略以及 `tests/e2e/ordering-grading-and-self-review.test.mjs`。后者明确区分排序题自评、人工分与选择题自动分；`scoreAuto=null` 不能变零。按空间、原 run、原节点、修订及尝试序号关联，母题归一不合并尝试。

1. 教师编排课程、发卷、改母题与评分政策；核原顺序、零可移动项、配分、答案隔离、首答/末次/揭晓前首答（`first_attempt / latest_attempt / best_attempt / first_pre_reveal`）聚合策略与到期放榜策略。保留未开、作答中（含“仅标存疑未首答 `answered_once=0`”与“已首答待续改 `answered_once=1`”两类子截面）、已交未放、已放四类迁移截面。
2. 学生断网写笔迹、标存疑、用提示、补传、并发保存旧版本；重启续答，验证迁移前 `answered_once=0` 续答首次落笔 `changeCount` 保持 `0`、`answered_once=1` 续答改动精确 `+1` 且采集前 `change_count=NULL` 维持 `null`；过期后延期再交，旧 CAS 拒绝、重复提交仅一次。逐题比对耗时、修改次数、首答状态、反思、原笔迹和附件。
3. 自动判分、教师批注及人工改判、学生自评、放榜、勘误重判、复盘、红笔订正、错题重练后再次重启。每步比较师生可见字段、错误结果、首答定格判定及 `hadPostRevealOnly` 状态、单题分及总分、未判空值、错题去留与母题链。原版无对应的新内部转移按蓝图断言，不借此增加前端功能。

#### 九项迁移的对账口径（逐号对应第三节死规矩四）

先封存一致快照，建立仅含标识映射的隔离清单，再应用最新墓碑，最后按依赖导入存活载荷。逐表以真实主键流式分页，记录源键 → 目标键集合、变换类型或批准的剔除理由。源集与清单双向差集为空，目标反查无孤儿；按组比较规范化载荷摘要，不以行数抵消。校验 SQLite `PRAGMA integrity_check`、`foreign_key_check` 和文件摘要。核心冲突、未知键、缺文件立即中止回滚。

| 项 | 必测反例与通过条件 |
|---|---|
| ① | 取删除前备份恢复，按最新 authority 重放双侧历史键、单删随手记墓碑及开写后 `run / subject / entity / space` 四范围墓碑；旧设备再同步，复活数零、水位不降。 |
| ② | 跨班重名不合并，个人非一对一即停；合法双号并集无缺项，免密、原凭证及权限矩阵一致。 |
| ③ | 逐键清单覆盖 16 类，比较树路径与发布时间；原客户端验证 MCP，报告只记通过与否。 |
| ④ | 草稿与已交分别查存疑、`answered_once` 首答状态位、可空 `change_count`、提示、耗时、首答聚合结果、反思、订正，逐题与旧读取及续答行为相等。 |
| ⑤ | 同母题多次作业与重练保留各自快照、尝试、讲义边；未解析来源零。 |
| ⑥ | 按权属核文件摘要和引用（源 `blobs/` 与 `shared/` 全程零修改零 `mv`）；学生读受限材料或他人私池失败，删主体后私池无残留，公共课件仍可读。 |
| ⑦ | 四路对话逐条唯一归类，未放榜批阅不可见，核跳过记录；废表非空即停。 |
| ⑧ | 用旧浏览器档案覆盖 `ownclass_plane3_offline_v2` 四表（预置 `STORE_TOMBSTONES` 的 `run / subject` 墓碑及带 `sharedBaseImageId` 的 `STORE_BASE_IMAGES` 底图 + `STORE_DRAFTS` + `STORE_VAULT_KV` 五前缀）、换号与重复启动：命中本地墓碑的草稿补传与导出均为零（零复活），存活草稿底图字节摘要完整无损，四元组 `local_only` 不出设备。 |
| ⑨ | 擦除中断再启动，门闩关闭、骨架摘要不变、共享载荷已脱敏或保持封锁待继续；重放两次结果一致。 |

#### 线上 `:8787` 真机停写切流与回退操作规程（`G7` 部署期由人工/运维执行）

依据 `apps/server/src/host-backup-service.ts` 的围栏外打包与 `restoreWithAuthority`，以及 `tests/recovery/partial-restore-rollback.test.mjs`。代码开发期仅须交付支撑下列步骤的洗库/对账/健康巡检 CLI 与隔离恢复测试，无需连接线上机器。

1. 在第二节等额环境预演，脚本断言洗库与运行期 Node 峰值 RSS 均 `< 512 MB`，**强制预检目标磁盘剩余可用空间 `> 3×` 源数据目录（含 `blobs/` 与 `shared/`）总体积**，核对 `443` 主站健康基准与 Nginx 反代 `X-Forwarded-Proto: https` / `TRUST_PROXY` 配置。
2. 仅围住 `:8787`，停 HTTP/MCP 写、队列、定时任务与离线回放，排空事务并执行 `PRAGMA wal_checkpoint(TRUNCATE)` 确认 `busy == 0` 且水位不再变化。在运行目录外独立冷备保全 `/opt/ownclass-v3/releases/` 下的旧发布归档包、配置、密钥引用、四库和文件的一致快照，核签名及实例身份。原位保留实时 `authority.db`（因旧版 `authority-store.ts` 建表 `CHECK` 仅允许 `('run', 'subject')` 且 `listAllErasures()` 会把非 `'run'` 行一律映射为 `'subject'`，**首次开新写前严禁改写实时 `erasure_ledger` 枚举或插入 `entity / space` 新枚举数据行**，旧随手记墓碑原位只读过滤）。以只读源快照（含只读 `blobs/ + shared/`，严禁原地 `mv`）向全新空目录执行 `migrate-v3-to-v2_2` 并跑 G6 对账与 `PRAGMA integrity_check / foreign_key_check`。
3. 停旧进程，以单一发布指针绑定候选发布包和新数据路径，核 `tutor:tutor` 属主、权限、健康检查、四端只读抽测，并实测 `:8787` 响应头正确签发 `__Host-ownclass_v22_sid` 且零写入/零清除 `tutor_session` 与 `tutor_student_session`（`443` 同浏览器已登录会话零受影响）。写入冒烟只在隔离副本做。首次新写前任一检查失败：1 分钟内停候选进程，切回旧发布指针与原位未改动的旧四库及旧附件目录，按最新 `authority.db` 重放删除并验账健康后恢复旧站服务。
4. 确认所有开写前检查退出 `0` 后，开放新写、启用四范围擦除账本扩展、记录首写序号，并同步将含物理删除提交的候选分支合入 `v3`。开放新写后若出现异常立即冻写前向修复，禁止覆盖实时 `authority.db`、回灌旧快照或启双写。运行目录外保全的旧四库快照与旧回退包在度过保留期后按合规擦除规则退役销毁。

### 阶段三：增量新能力扩展预留（切流收官后开启，本次换心冻结不实施）

待阶段二收官、全仓仅剩一套干净的 `v2.2` 内核在线稳定运行后，再按 `ownclass_v2.2.md` §5.1 顺序分批点亮：常青阅读三层认知剥离界面 $\rightarrow$ 按 `(watermark, dirty_facet_keys)` Outbox 挂接 `4.3` 六态扎根度、`4.2` 好奇心重力池、`4.4` 三通道激活调度器（配 `3.1` 席位守卫） $\rightarrow$ `4.6` 两级混合检索与 AI 语境总线 $\rightarrow$ 域二外部本地 Markdown / Obsidian 文件仓双向桥接器。本次 `P0–P1` 仅确保底层表结构与契约不堵死上述插槽，不编写阶段三业务代码。
