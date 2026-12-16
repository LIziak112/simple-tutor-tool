# OwnClass `v2.2` 跨代迭代总方案与外部 Agent 详细设计任务书

> **使用说明**：本文档既是本次 OwnClass 从 `v3` 测试基线迈向 `v2.2` 终态底座的**顶层迭代实施方案**，也是一份**可直接连同两份基准 `.md` 一并发给外部架构/编码 Agent 的完整任务指令书**。文档已将线上双站端口拓扑、同域名跨端口 Cookie 隔离边界、云服务器硬件限制、仓库内旧文档排雷警告、「承重墙先行 + 等价平替收口」纪律以及 9 条防丢数/防复活源码级红线全部一次性交底，杜绝方案编制者再次写出“迁就旧表、双写打补丁”的变形方案。

执行前用脚本核对第二节的版本、数据目录、限额与站点隔离，任一漂移先重建基准。下列门槛均为待验收条件，不是实测结果。

## 一、必须随本任务书一并提供给方案编制 Agent 的唯一权威基准

在让对方出具详细代码级实施方案前，请以仓库 `docs/architecture/` 下以下两份权威 `.md` 文档作为**最高且唯一的目标架构依据**：

1. **唯一终态架构上位法**：`docs/architecture/ownclass_v2.2.md`（《OwnClass 整体系统边界与「内容·练习·认知引擎」完整理论架构蓝图（v2.2 终审定稿版）》，定义五大正交宏域、域四 `L4 -> L3 -> L2 -> L1 -> L0` 严格单向分层、四条第一性公理、第一期/第二期严格分界及 **7 根永恒承重墙**）。
2. **存量去留与防丢数强制红线**：`docs/architecture/v3_to_v2_2_triage_manifesto.md`（《OwnClass v3@04236d5 → v2.2 跨代架构裁决清单（经独立对抗复审定稿版）》，定义现网 4 库 88 张活跃 SQLite 表、16 项 `host_kv_prefs` 业务键、物理目录、15 个 Workspace 包及 Go/Node 双栈门禁的精确去留裁决）。

### 双基线分列与仓库现有旧文档排雷警告（务必明确区分，防止切错起点或被旧文档误导）

- **线上 `:8787` 运行与存量表盘点快照基线（`v3 @ 04236d5`，发布号 `20261216-04236d58`）**：线上 `:8787` 当前实际服役进程及《跨代架构裁决清单》盘点的 4 库 88 张活跃表、磁盘目录截面均锚定于 `04236d5`。
- **代码仓开发与门禁起点基线（`LIziak112/simple-tutor-tool` 远端 `origin/v3` 最新 `HEAD`）**：在 `04236d5` 之后，`v3` 分支仅增量合入了 CI 冷构建顺序门禁（`a4d20e7`）、I16 题型收口（`b5126f3`）、前端并发测试窗口隔离（`876e7fd`）及 `docs/architecture/` 定稿文档，业务数据库 Schema 与 `04236d5` 零差异。**方案编制、门禁核对与切出候选分支一律以远端 `origin/v3` 最新 `HEAD` 为准，严禁回退切回 `04236d5`**。
- **旧根文档排雷**：当前 `origin/v3` 根目录仍保留的旧版 `README.md` 与 `AGENTS.md` 中的“三平面架构流向（`kernel-core` / `kernel-runtime` / `ownclass-plugins` / `annotation-store` / `cognitive-core`）”，**只是对当前 `:8787` 待退役 `v3` 存量代码的现状描述，绝不是本次迭代要保留的目标架构**。任何与 `ownclass_v2.2.md` 及《跨代架构裁决清单》冲突的旧三平面划分、52 张 `host_*` 宿主表或旧擦除表清单，一律以 `docs/architecture/` 三份 `v2.2` 权威文档为准。

## 二、线上服务器与多站点真实运行拓扑交底（严禁误判生产影响面）

方案编制者必须基于以下**真实线上拓扑与硬件边界**设计迁移与切流策略，既不能鲁莽触碰 `443` 正式主站，也绝不能误以为 `:8787` 需要背负“新老表运行时长期双写”的包袱：

| 站点与访问入口 | 当前运行版本与系统服务 | 物理目录与内部端口 | 本次迭代的边界指令 |
| :--- | :--- | :--- | :--- |
| **正式生产主站**<br>`https://www.ownclass.top`（`443` HTTPS） | **OwnClass V2 正式生产版**（正在线上正式服役）<br>`simple-tutor-tool.service` | `/opt/simple-tutor-tool`<br>Nginx 反代 `127.0.0.1:8081` | **严禁触碰或抢占**。在 `:8787` 完成 `v2.2` 换代并经真实使用彻底稳定、人工拍板正式切换前，`443` 主站保持原样独立运行，且其同域名下的 `tutor_session / tutor_student_session` 会话 Cookie 严禁被 `:8787` 覆盖或清除。 |
| **独立测试/先行验证站**<br>`https://www.ownclass.top:8787`（`8787` HTTPS） | **OwnClass V3 测试版**（现网运行快照 `v3 @ 04236d5`，发布号 `20261216-04236d58`；代码开发基线见第一节 `origin/v3` 最新 `HEAD`）<br>`ownclass-v3.service`（运行用户 `tutor`） | 代码 `/opt/ownclass-v3/releases/*`<br>数据 `/opt/ownclass-v3/shared/data-v3`<br>环境 `/opt/ownclass-v3/shared/env/ownclass-v3.env`<br>Nginx 反代 `127.0.0.1:18787` | **本次净室换心与原子切流目标环境**。因端口不同拥有独立浏览器 Web Origin（`IndexedDB` / `Web Storage` / `Service Worker` 与 `443` 主站隔离），**但按 RFC 6265 §8.5 同主机名 `www.ownclass.top` 下不同端口共享浏览器 Cookie 池（端口不隔离 Cookie；旧 `portal-compat-routes.ts` 读写清除均用 `Path=/`）**——`v2.2` 必须启用全新独立会话 Cookie 名并彻底忽略/禁清 V2 旧 Cookie。`:8787` 存量数据通过**停机短窗口一次性单向洗库脚本**无损迁入 `v2.2`，**严禁设计运行时双写或保留旧表兼容壳**。 |
| **数学互动探究子站**<br>`https://math.ownclass.top`（`443` HTTPS） | 初一数学一元一次方程互动实验室（纯静态站点） | `/var/www/math-lab/index.html` | **完全物理独立**，与本次架构重构零交叉。 |

### 云服务器硬件与部署刚性约束（方案必须正面适配）

1. **物理内存硬上限（`2 vCPU / 2 GiB RAM + 2 GiB Swap`，阿里云华东上海轻量服务器，Node `v24.19.0`）**：
   旧 `v3` `SqliteKernelStore` 启动时把全库 `runs / attempts / facts` 一次性读进 Node 进程内存 `Map` 的做法在 `2 GiB` 机器上是致命内存炸弹——**`v2.2` 新底座必须 100% 采用 SQLite 索引流式读写与事务查询，严禁在进程内存中维护全库状态镜像**。
2. **国内网络零外部公网 CDN 铁律**：
   服务器位于上海，客户端面向国内师生平板与电脑，生产前端代码与导出包**严禁引用任何外部公网 CDN 脚本、样式或字体**（已有 `oc-guard` Rule 17 硬拦截）。
3. **部署与 SQLite 运维细节**：
   发布包构建必须同时产出服务端编译产物与前端 Vite 静态产物（`npm run build && npm run build --workspace web`）；线上云助手默认以 `/bin/sh`（`set -eu`，不支持 `-o pipefail`）执行；部分 SQLite 表为 `WITHOUT ROWID`（严禁依赖隐式 `rowid`）；任何以 `root` 触碰 `data-v3`（含 `-wal / -shm`）的迁移或备份脚本执行完毕后，重启服务前必须执行 `chown -R tutor:tutor /opt/ownclass-v3/shared/data-v3 /opt/ownclass-v3/shared/ops-data`。

## 三、核心迭代方法论与 6 条死规矩（「承重墙先行 + 等价平替收口」）

背景痛点说明：本项目此前从 `V2` 演进到 `V3` 时，为兼容老结构在刷题内核外裹了 52 张 `host_*` 表、`/p` 双账号垫片与 `runIdToUuid` 混淆胶水；在 `V3` 尚未彻底收干净时，发现旧刷题内核无法支撑开放式终身学习，因此启动本次向 `v2.2` 的架构迭代。为**彻底防止“三代残骸叠罗汉”、“换底期功能蔓延烂尾”以及“新架构被迫扭曲自身去适配旧脚手架约束”**，方案设计必须无条件遵守以下 **6 条死规矩**：

1. **死规矩一｜严禁“旧脚手架反客为主”（门禁随新架构换代，绝不让新架构迁就旧门禁）**
   - 严禁在现有 52 张 `host_*` 表或旧 `@learning-kernel/{core,runtime}` 上通过 `ALTER TABLE` / 增量补丁缝合 `v2.2`；
   - 严禁保留 `/p` 个人端“影子老师号 + 影子学生号”双会话双 Cookie 兼容垫片（`portal-compat-routes.ts`、`use-personal-pair.ts`），且新域二单会话 Cookie 严禁复用或清除同域名 `:443` V2 仍在使用的 `tutor_session` 与 `tutor_student_session`；
   - 严禁为了讨好旧 `HOST_RUN_ERASURE_TABLES / HOST_SUBJECT_ERASURE_TABLES` 硬编码 `student_id` 数组、旧 `SpecCompiler`“无答题槽不准建节点”断言、或 `v2 -> v3` 的 `1:1` 旧表行数脚本而扭曲 `v2.2` 数据模型。旧脚手架门禁随旧代码一同退役，新代码直接挂载守护 `v2.2` **7 根承重墙**的新门禁。
2. **死规矩二｜严守“换底期新功能冻结令”（先 1:1 等价平替收口，再谈第二期新功能）**
   - 在新底座完成 `:8787` 切流并删光旧 `v3` 包袱之前，**严禁在阶段一和阶段二混入任何现网 `:8787` 尚未上线的新功能**；
   - 严格遵循 `ownclass_v2.2.md` 第 `5.1` 节分期红线：**第一期绝不抢跑建设 `4.6` 全文/向量混合检索分片、`4.3` 六态认知扎根度、`4.2` 好奇心重力池、`4.4` 三通道调度器、`3.1` 通用命名席位令牌表、`2.1` 高频遥测缓冲池或外部真实文件仓双向桥接器**；
   - 换底期的唯一验收标尺是：**用纯净的 `v2.2` 底座 100% 等价承接现网 `/t`（教师）、`/s`（学生）、`/p`（个人）、`/a`（管理与热备恢复）及 MCP 的全部既有功能，用户界面体感零退化、双端触控笔手写坐标零漂移**。
3. **死规矩三｜净室新建 + 零运行时双写 + 区分“候选构建前删旧代码”与“切流稳定后退役旧数据载体”**
   - `v2.2` 核心层在全新包/目录中净室构建，从第一行代码起只读写 `v2.2` 原生双库（`workspace.db` + `authority.db`）与物理双产物池（`media_public/` + `artifacts_principal/<principal_id>/`），并用 `oc-guard` 静态锁死**新模块对旧 `host_*` 及旧三平面包的引用数为 `0`**；
   - 运行时绝不双写新旧表、绝不兼容回读旧表。严格区分两类生命周期：**① 源码层在 P1-3 候选分支构建前即包含删除提交**，整块 `git rm` 物理删除 52 张 `host_*` 表服务、`portal-compat-routes.ts`、旧三平面 5 个包、多余的 `@ownclass/web-sdk`、全部 `runIdToUuid / publicStudentId` ID 伪装层及 **12 个 `scripts/migrate-v2-*.mjs` 脚本**（`migrate-v2-to-v3.mjs` 入口 + 11 个子模块），确保候选发布包构建产物只含纯正的一代 `v2.2` 代码，并在 G7 开放新写时合入 `v3`；**② 数据载体层在运行目录外独立冷备保全**旧发布归档包与旧四库文件快照（供首次开新写前回退），待切流稳定度过保留期并按合规擦除规则核验后再退役销毁。
4. **死规矩四｜一次性单向洗库器（`migrate-v3-to-v2_2`）必须逐条落实 9 项源码级防丢数/防复活协议**
   方案中的单向迁移设计必须完整覆盖《跨代架构裁决清单》经实证核实的 9 个高危点，缺一不可：
   - **① 合规棘轮与随手记删除墓碑防复活**：原位保留 `authority.db` 绝不重置水位；迁移任何业务载荷前按下文映射重放 `erasure_ledger` 及 `host_memo_client_keys` 中 `state IN ('deleted', 'erased')` 的单删随手记墓碑；在 `v2.2` 为迁移主体建立无明文**历史墓碑匹配键索引**（同时收录 `/p` 合并前双侧 `learner_opaque_id` 与 **NUL `\0` 分隔**的 `sha256(legacy_ns + '\0' + legacy_id)`），确保未来恢复旧备份重放旧墓碑 100% 命中合并后主体。
   - **② 身份主体与空间凭证分表（防跨班重名炸库与防串号）**：`principals` 以 UUID 为主键（兼容仅开免密链接无口令的班级学生），`principal_credentials` 分离“全局唯一登录凭证（教师/个人）”与“`(space_id, local_login_name)` / `login_token_hash` 班级空间凭证”，**严禁靠猜测同名自动把不同老师班级的学生合并为同一自然人**；`/p` 个人双号先校验 `1:1` 基数再合并为单一 `Principal` 与个人私有书房 `Space(kind='personal')`，并将双侧 `ink_profiles`（对象 `{profiles}`）与 `student_ink_profiles`（裸数组 `profiles`）、`ai_prompts_slots`、`registered_devices` 归一化无损并集归并。
   - **③ `host_kv_prefs` 全部 16 个业务键逐键定向拆解**：严禁笼统当成 UI 偏好丢弃——必须消费 `course_item_parents` + `course_item_publish_at` + `course_meta` 完整还原课程章节父子树（`host_course_items` 表自身无父列！）与定时发布规则写入 L1 课程容器 `Manifest` 槽；保留原 `secret.key` 不变，无损迁移 `api_token`（教师 MCP 令牌）与 `host_student_ai_connections`（个人/学生 MCP 与大模型密钥），确保外部已配置的 Claude/Cursor MCP 客户端切流零中断；迁移 `student_meta / login_name`、`ai_settings / ai_policy_override / practice_feedback / capability_profile` 及 `__system__/__admin__` `settings`。
   - **④ 元认知“存疑”旗标、首答状态位与旧卷提示/反思零丢失**：`host_question_learning` 中的 `student_flag = 'unsure'` 从未写入旧内核 `facts`，必须无损注入对应 L2 `Attempt` 现场信封第 6 维（未交卷草稿连同 **`answered_once`（`0 | 1` 首答落位标记）与可空 `change_count`** 一并迁入 L3 草稿元数据——精确区分“仅标存疑尚未首答 `answered_once=0`”与“已完成首答 `answered_once=1`”，确保切流后续答首次落笔不误计修改次数、后续改动精确累加且采集前历史 `change_count = NULL` 保持 `null` 不强转 `0`），已交卷 `active_sec / change_count` 与旧内核 `first_attempt / first_pre_reveal` 首答定格聚合状态（含 `hadPostRevealOnly`）无损迁入事件指标与场次聚合策略；`host_legacy_response_metadata` 中的 `hints_used` 注入现场信封第 2 维「本实例参考暴露水位」，`reflections[]` 与 `host_question_corrections` 洗入 L2 `Synthesize` / 红笔订正记录。
   - **⑤ 历史作业/错题重练向题库母题 `Entity` 溯源归一**：复用 `learning-question-origin.ts` 消解算法消费 `host_assignment_question_origins` + `host_wrong_practice_sources` + `host_assignment_units`，将每次发卷/重练生成的合成节点（`an_<sha256>`、`wrong_*`）历史事件统一归并锚定回同一道 L1 母题 `Entity` 及对应历史 `entity_revisions` 快照；将 `host_library_unit_companions(unit_id, lecture_id)` 显式转为 L1.2 `Explains` 知识图谱边。
   - **⑥ 物理双产物池精确按权属分流（防教师课件错划与伴学截图漏删）**：`host_attachments`（`blobs/attachments/*`）是教师上传的课程资料，班级下须归入 **L1 资料 `Entity` + `media_public/`**（按 `teacher_only / students` 分入 `restricted / public` 槽），连同 `blobs/media/*` 题干配图一并入 `media_public/`（同步改写 Markdown `blobs/media/...` 引用或配网关只读路由防 404），`shared/` 共享讲义迁入 `Space(kind='shared_library')`；而学生私有的 `blobs/*.r<rev>.*`、`blobs/memos/*`（已分享给班级的随手记媒体独立复制脱敏副本）及 **`blobs/ai-task-materials/*`（AI 伴学上传的手写截图）** 必须全量归入 **`artifacts_principal/<principal_id>/`**。
   - **⑦ `cognitive.db` 多态表四路分流与主体校准落账**：`chat_session_transcripts` 必须按前缀拆分为四路——`learning-report:*`（教师正式签发学情报告 $\rightarrow$ 空间报告资产，保教师署名权限）、`attempt_review_*`（整卷复盘）、`ai_task_*` 且 `purpose='rubric_opinion'`（教师主观题批阅 AI 提案归档，严禁对未放榜学生泄露）、普通学生伴学 `ai_task_*` / `v2-history:*`（域三伴学对话 + L2 `Observe Aid`）；`memory_user_overrides` 与非空 `study_schedule_records`（如显式 `skipped`）洗为 L2 `Calibrate` 事件；0 调用死表 `experiment_assignments` 断言空表后直接废除。
   - **⑧ 客户端离线笔迹四表联动只读抢救与本地偏好无感承接**：保留 `@ownclass/ink-kit` 并将随手记遗留的旧 `PaperEditor` 统一收口；首版新前端内置只读探针**完整联动读取旧 IndexedDB `ownclass_plane3_offline_v2` 全部 4 张 ObjectStore（`tombstones`、`drafts`、`base_images`、`ink_vault_kv`）**——① **必先水合 `STORE_TOMBSTONES`（`run_erased` 与 `subject_erased` `originErasureSeq <= erasedThroughSeq`，缺元数据的旧结构化键命中主体墓碑时失败关闭）**，严禁本地已擦除的残留草稿借探针复活或被导出；② 扫描 `STORE_DRAFTS` 时**按 `sharedBaseImageId` 联查 `STORE_BASE_IMAGES` 完整还原共享底图**，并扫描 `STORE_VAULT_KV` 全部 5 类前缀（必须兼容 4 元组 `ownclass:correction-pad:v1:[ns, accountId, runId, nodeId]` 的 `local_only` 纯本地红笔订正笔迹！）；仅对未命中墓碑、允许同步且已验证归属的草稿支持幂等补传，纯本地项只允许本人确认后本地导出 PNG/JSON；复用 `scoped-web-storage.ts` 的 `legacyFallbackKeys` 承接本机笔感档位与格子纸/背景偏好。
   - **⑨ `causal_events` 单事务受控擦除门闩触发器**：`causal_events` 物理分列 `space_id`、执行者/归属主体列、`redactable_payload_json` 与零 PII 的 `skeleton_json`；通过单行门闩表 `_erasure_gate(active_erase_op_id)` 配合 SQLite 触发器——常规态（`IS NULL`）封死一切 `UPDATE / DELETE`；域五擦除事务态（`IS NOT NULL`）允许硬删私有独占空间行、以及假名化跨主体共享事件主体列并置空 `redactable_payload_json`；**在任何状态下永久禁止修改 `skeleton_json`、`event_seq`、`occurred_at` 与 `recorded_at`**。
5. **死规矩五｜Go `oc-guard` 与 Node 门禁双栈同步重定向（杜绝“空跑假绿”）**
   方案必须包含对保留门禁的锚点同步更新：防止删掉 `kernel-core/runtime` 后 `check-purity` 扫空目录返回假绿（须加扫描文件数 `> 0` 断言）；同步更新 `check-ink-redlines` 手写宿主容器清单、`check-structural-redlines` 目标组件与 `workspacePath` 拷库保护；去除 `test-harness-hygiene` 写死的 `103 / 67 / 64` 固定测试文件数常数改为动态集合全覆盖断言；守住 GitHub Actions 中 `npm run build` 先于 `sqlite-workspace-smoke.test.mjs` 的冷启动顺序门禁（已在 `v3` 基线 `a4d20e7` 修妥并加结构自测，换代严禁回退）；同步升级 `run-mutant-audit.mjs`、`ops/*.mjs` 与离线学习包导出 `learning-pack-*.ts` 对接双库双池。
6. **死规矩六｜按可独立验证的小切片编排（两级验证漏斗）**
   每个 PR / 切片必须在独立工作树中闭环，中间切片通过 `npm run test:changed -- --base=<prev_sha> --slice` + 对应有界 BFS 状态机校验（`< 2s`），全部分支合入前跑通 `npm run verify` + 真实 Chromium 手写回归套件。

## 四、三阶段 7 步标准迭代优先级路线（方案必须按此骨架拆解）

### 阶段一：底层换心（净室立好 `v2.2` 第一期底座与 7 道承重墙门禁，`:8787` 现网零触碰）

- **P0-1｜L0 零依赖契约破耦 + 域五物理双库与双产物池地基**
  建立零依赖 L0 基础契约包（品牌 ID 原语、`ImmutableCausalSkeleton / RedactablePayload` 注册表），将 `packages/authority-store` 与 `packages/workspace-shell` 从旧 `@learning-kernel/core` 彻底解绑；升级 `authority-store` 支持开新写后的四范围（`run | subject | entity | space`）穷举反序列化（未知 `scope_kind` 失败关闭，废除旧 `listAllErasures()` 非 `run` 一律落入 `subject` 的二元兜底，同时保留兼容只读模式供开写前校验）；搭好 `packages/better-sqlite3` 驱动下的 `workspace.db + authority.db` 双库底座、`media_public/` 与 `artifacts_principal/<principal_id>/` 双产物池驱动、`_erasure_gate` 门闩契约与测试夹具（真实触发器随 P0-2 建表同事务安装），以及 `oc-guard` 域四单向依赖与零旧包引用门禁（承重墙 1、7）。
- **P0-2｜域四 L1 知识资产分槽底座 + L2 被动因果账本与归一化同步判分**
  落地 L1 `entities`、`entity_components`（`public` 与 `restricted` 物理分槽）、写时强制 `Derives | Assesses` 无环校验的 `knowledge_edges`、`entity_revisions` 与带 `errata_epoch` 及跨空间物化的 `snapshot_locks`；升级 `@tutor/md-dsl` 编译输出直接拆槽并加公开槽零答案残留门禁；落地 L2 只追加 `causal_events`（首日起固化脱敏 `concept_ids` 与双时态时间戳），并将 `@tutor/grading` 10 种题型算法封装为 `0..10000` 基点无状态判分内核（承重墙 2、3）。
- **P0-3｜域四 L3 写事务编排、6 规则双层状态机、受限读取视图与集合级仲裁**
  落地 `3.1` 单一写命令事务编排（服务端强制签章现场信封前 4 维）、`Cohort Session + Participant Run` 6 规则同步状态机（含 `LOCKED_EXPIRED -> IN_PROGRESS` 延期电平重算、放榜后勘误 `Govern.RunUnpublished -> 二次 RunReleased`）与四图层私有交互工作区；落地 `3.2` 第一期防泄密裁剪视图与 `3.3` 四阶段集合级 DAG 确定性仲裁器（`2A` 放行旧纪元人工分并标 `stale_epoch -> needs_human_recheck`），配套有界 BFS 状态机穷举与乱序全排列属性测试（承重墙 4、5、6）。
- **P0-4｜域二单一身份空间网关（独立 Cookie 防跨端口串扰）+ 域三 AI 提案隔离 + L4 既有业务最小视图集**
  落地域二单一 `Principal` 会话（全局凭证 + 班级空间凭证分离）与 `Space`（个人书房 / 班级 / 共享题库）权限网关及统一 MCP 鉴权——**强制启用与 `:443` V2 零重名的专属会话 Cookie（HTTPS 生产下用 `__Host-ownclass_v22_sid`、`Secure; HttpOnly; SameSite=Lax; Path=/` 且无 `Domain` 属性，本地 HTTP 测试回落 `ownclass_v22_sid`），请求解析与退出登录严禁读取、覆盖或 `Max-Age=0` 清除 V2 的 `tutor_session` 与 `tutor_student_session`**；将现有 AI 伴学与主观题批阅辅助接入 `3.2` 受限视图与 `staging_proposals` 提案隔离（`INV-AI-8`）；点亮承接现网全部功能所需的三个投影——**`4.5` 实时场次交互视图**、**`4.1` 课程目录与班级教务花名册（含离线学习包 ZIP 导出）**、**`4.2` 收敛错题本（Gap 轨 + 共享无状态提取情境分类器 + `pending_release_keys` 放榜重折叠）**。

### 阶段二：既有功能 1:1 等价接管、`:8787` 真库洗库对账与旧债一次性清零

- **P1-1｜前端四端（`/t` · `/s` · `/p` · `/a`）无感换源与手写底座收口**
  保持现网 UI 视觉与手写手感不变，将随手记旧画布统一收口至 `@ownclass/ink-kit`；前端请求层全面切换至域二专属单会话 Cookie（与 `:443` V2 Cookie 异名隔离）与 `4.5 / 4.1 / 4.2` 标准 DTO；植入旧 IndexedDB 四表联动只读抢救探针（先读 `STORE_TOMBSTONES` 过滤、联查 `STORE_BASE_IMAGES` 还原共享底图、扫描 `STORE_DRAFTS` 与 `STORE_VAULT_KV` 含 4 元组红笔订正）与 `localStorage` `legacyFallbackKeys`，双栈更新 21 容器手写坐标门禁并跑通真实 Chromium 套件。
- **P1-2｜编写 `migrate-v3-to-v2_2` 单向洗库器并拿 `:8787` 真实快照镜像 100% 对账**
  完整实现死规矩四中的 9 条迁移规则，拉取 `:8787` 真实 `data-v3` 备份在隔离沙箱演练洗库与备份恢复重放，输出自动化对账报告（账号/空间合并数、章节树节点数、母题归一数、每份历史考卷总分与首答聚合/单题评语/笔迹回放、存疑旗标与首答状态位/提示水位、墓碑零复活差异全部必须为 `0`）。
- **P1-3｜`:8787` 原子切流上线 + 候选构建前旧代码清零与切流后旧数据载体按保留期退役**
  按下方 G7 冻写与放行流程切换。候选构建包在打包前已在分支内 `git rm` 清零旧运行路径与 12 个旧迁移脚本；删除范围以第三节规则三及裁决清单 §5.2 为准。旧门禁只退役被替代部分；新旧断言映射、扫描非空及负例通过后才可删除。旧发布归档包与旧四库快照独立保全于运行目录外，切流稳定过保留期后按擦除规则退役。

### 执行卡：缺证据即停，不以 PR 数代替放行

每行以上一行为硬依赖。记录版本、输入摘要、用例数、反例、差异和脚本退出码；漏测、跳过、零样本均不通过。G1–G4 失败撤该切片、废弃隔离库，不部署；G5–G6 失败保持旧站唯一写入，撤候选包，从干净副本重演。不得用回读旧表补齐差异。

| 门 | 原方案出处与审核判定 | 修订与放行试验 |
|---|---|---|
| G1 · P0-1 | 原 P0-1/2 若先装触发器后建表则依赖倒置；墙 1/7 也不能在首步宣布完成 | 先立接口、包图及双库双池隔离。注入 L2 反向依赖、旧包引用、空扫描、跨池引用，均须失败；恢复后通过。 |
| G2 · P0-2 | 裁决 §5.1 墙 2–4；只测新题判分无法证明历史快照正确 | 建表和触发器一起交付；门闩关闭时改删均失败，打开也不能改骨架，异常回滚后仍关闭。公开槽查答案残留为零；改母题后旧卷快照不变，跨空间撤源仍可回放，细则合计 10000 基点。 |
| G3 · P0-3 | 蓝图 3.1–3.3、4A：同步状态不等于异步视图已撤回 | 服务端拒绝伪造前四维；六规则 BFS 覆盖过期延期、交卷与勘误竞态；同组裁决乱序重复输入结果相同。执行下方撤榜试验的事务部分。 |
| G4 · P0-4 | 原 P0-4 仅列投影；不能证明所有出口都执行权限，且缺开写后四范围擦除恢复闭环 | 以真实网关跑撤榜全试验；跨班同名、学生取教师附件、AI 提案直写事实均拒绝。完成墙 1 AI 隔离、墙 6 视图、墙 7 四范围（`run / subject / entity / space`）落账、穷举反序列化（未知 `scope_kind` 必失败关闭）与 `restoreWithAuthority` 备份恢复重放；七墙逐项有正反例才出阶段一。 |
| G5 · P1-1 | 原 P1-1 侧重 UI，缺端到端业务判据与同域名双站 Cookie 共存实测 | 在相同夹具上分别跑旧版与候选版，对齐下方旧卷链、个人单会话、同主机不同端口双站并存（同一浏览器携带 `Path=/` 的 `tutor_session / tutor_student_session` 与 `v2.2` 新会话交叉登录、刷新、退出，双向零覆盖零掉线）、管理备份恢复、MCP 权限及离线导出；Chromium 对每个手写容器比较缩放、旋转、重载后的逻辑坐标，差异零。 |
| G6 · P1-2 | 原“100% 对账”未定义合并、拆分、墓碑的分母 | 在授权隔离快照上跑下方九项，独立重建两次并做恢复演练；所有源键有去向、业务差异零、满足 G7 资源阈值、对账脚本退出码为 `0` 且映射归一后源目双向差集均为 `0` 才能进入切换。 |
| G7 · P1-3 | 原第三节规则三、裁决 §5.2 未区分候选删代码与旧数据载体退役及首次新写前后边界 | 候选分支构建前预先 `git rm` 清零旧代码，运行目录外独立保全离线旧包与旧四库快照。按下方切换步骤逐关自动校验；开放写入后合入 `v3`，不得简单换回旧库。 |

#### 撤榜：切断旧结果的时间是事务提交，不是后台任务完成

首次放榜会清空 `pending_release_keys[run_id]`。另建持久反查索引 `run → (principal_id, entity_ids, ancestor_concept_ids)`，依据 `snapshot_locks` 与 L2 `skeleton_json.concept_ids` 在撤榜事务内取新旧依赖并集，精确枚举 `(principal_id, target_key)`。同事务提交 phase、事件、索引更新、目标可见版本递增和持久失效记录。无关目标保持可读。

单场查权威 phase；跨场严守 L4 读路径零写副作用（`[READ_PATH_SYNC_MUTATION]`）：正常路径由应用层写命令边界在 L3 写事务提交后立即同步步进单进程 4A 消费者（含启动恢复排空），在本地同步 SQLite 事务内按剩余已放榜事实全量重折叠（严禁做增量减法逆推），原子发布结果、已应用版本和 Outbox，禁止旧版覆盖新版。L4 读入口、缓存命中、MCP、AI 上下文及离线 ZIP 即时流式输出均只读逐键校验 `applied_version == target_version`（发送前重验，在途响应版本变化则中止旧输出）；仅在消费者异常、并发在途窗口或故障注入显式暂停致 `applied_version < target_version` 时，读入口绝不写库，对落后键返回不可用（或纯内存只读现算不落盘），不能泄露旧分、计数、排序或提示。已下载副本无法远程收回。

验收：同一母题 A/B 两场均放榜并预热缓存。用可控步进消费者（Stepped Consumer）暂停消费，勘误 A 自动槽并提交；消费前逐出口读取、重放在途请求，断言旧值返回次数为 `0`、未受影响的目标仍可读。单步恢复后结果等于仅 B 全量重放。另测正常路径，写命令返回后立即只读请求已同步追平且不报不可用；用单调时钟记录提交至安全可读的 p95 和最大值，最大值须 `< 500ms`，不靠实睡轮询。再放榜 A，乱序、重复投递与中途重启后只计一次且等于全量重放。仅旧纪元人工分受影响且无待重判自动槽时不撤榜，标 `needs_human_recheck = true`；放榜后直接人工改判也须同步递增版本并重折叠。

#### 旧卷：从造卷到再次学习，而非对总分

依据 `apps/server/src/learning-question-origin.ts`、`host-question-learning.ts` 的 `readQuestionLearning` / `recordDraftLearning`、`packages/kernel-core/src/rollup-policy.ts` 的节点首答/最优/末次聚合策略以及 `tests/e2e/ordering-grading-and-self-review.test.mjs`。后者明确区分排序题自评、人工分与选择题自动分；`scoreAuto=null` 不能变零。按空间、原 run、原节点、修订及尝试序号关联，母题归一不合并尝试。

1. 教师编排课程、发卷、改母题与评分政策；核原顺序、零可移动项、配分、答案隔离、首答/末次/揭晓前首答（`first_attempt / latest_attempt / best_attempt / first_pre_reveal`）聚合策略与到期放榜策略。保留未开、作答中（含“仅标存疑未首答 `answered_once=0`”与“已首答待续改 `answered_once=1`”两类子截面）、已交未放、已放四类迁移截面。
2. 学生断网写笔迹、标存疑、用提示、补传、并发保存旧版本；重启续答，验证迁移前 `answered_once=0` 续答首次落笔 `changeCount` 保持 `0`、`answered_once=1` 续答改动精确 `+1` 且采集前 `change_count=NULL` 维持 `null`；过期后延期再交，旧 CAS 拒绝、重复提交仅一次。逐题比对耗时、修改次数、首答状态、反思、原笔迹和附件。
3. 自动判分、教师批注及人工改判、学生自评、放榜、勘误重判、复盘、红笔订正、错题重练后再次重启。每步比较师生可见字段、错误结果、首答定格判定及 `hadPostRevealOnly` 状态、单题分及总分、未判空值、错题去留与母题链。原版无对应的新内部转移按蓝图断言，不借此增加前端功能。

#### 九项迁移的对账口径（逐号对应第三节规则四）

先封存一致快照，建立仅含标识映射的隔离清单，再应用最新墓碑，最后按依赖导入存活载荷。逐表以真实主键流式分页，记录源键 → 目标键集合、变换类型或批准的剔除理由。源集与清单双向差集为空，目标反查无孤儿；按组比较规范化载荷摘要，不以行数抵消。校验 SQLite 完整性、外键和文件摘要。冲突、未知键、缺文件立即中止；失败批次回滚并从干净目录重建。

| 项 | 必测反例与通过条件 |
|---|---|
| ① | 取删除前备份恢复，按最新 authority 重放双侧历史键、单删随手记墓碑及开写后 `run / subject / entity / space` 四范围墓碑；旧设备再同步，复活数零、水位不降。 |
| ② | 跨班重名不合并，个人非一对一即停；合法双号并集无缺项，免密、原凭证及权限矩阵一致。 |
| ③ | 逐键清单覆盖 16 类，比较树路径与发布时间；原客户端验证 MCP，报告只记通过与否。 |
| ④ | 草稿与已交分别查存疑、`answered_once` 首答状态位、可空 `change_count`、提示、耗时、首答聚合结果、反思、订正，逐题与旧读取及续答行为相等。 |
| ⑤ | 同母题多次作业与重练保留各自快照、尝试、讲义边；未解析来源零。 |
| ⑥ | 按权属核文件摘要和引用；学生读受限材料失败，删主体后私池无残留，公共课件仍可读。 |
| ⑦ | 四路对话逐条唯一归类，未放榜批阅不可见，核跳过记录；废表非空即停。 |
| ⑧ | 服务端快照不能证明终端无草稿。用旧浏览器档案覆盖 `ownclass_plane3_offline_v2` 四表（预置 `STORE_TOMBSTONES` 的 `run / subject` 墓碑及带 `sharedBaseImageId` 的 `STORE_BASE_IMAGES` 底图 + `STORE_DRAFTS` + `STORE_VAULT_KV` 五前缀）、换号与重复启动：命中本地墓碑的草稿补传与导出均为零（零复活），存活草稿底图字节摘要完整无损，四元组 `local_only` 不出设备。保留只读救援，未联网设备另列未知。 |
| ⑨ | 擦除中断再启动，门闩关闭、骨架摘要不变、共享载荷已脱敏或保持封锁待继续；重放两次结果一致。 |

#### G7 切换与回退操作顺序

依据 `apps/server/src/host-backup-service.ts` 的四库暂存、围栏外打包与 `restoreWithAuthority`，以及 `tests/recovery/partial-restore-rollback.test.mjs`。热备不是最终写入边界，旧恢复器也不能推定支持新库。

1. 在第二节等额环境预演，脚本断言洗库与运行期 Node 峰值 RSS 均 `< 512 MB`，预演及切流前可用磁盘均 `> 3×` 数据目录体积。记录停写与恢复耗时、资源峰值及 443 健康基准；缺测、超限或主站健康回归均停止。验证旧包冷启、候选包双库双池恢复以及新版上一稳定构建可读性；无兼容构建时须演练同版修复恢复。
2. 仅围住 8787，停 HTTP/MCP 写、队列、定时任务与离线回放，排空事务并核水位不再变化。在当前运行目录外保全 `/opt/ownclass-v3/releases/` 下的旧发布归档包及对应 Git tag、配置、密钥引用、四库和文件的一致快照，核签名及实例身份。保留实时 `authority.db`，扩展须向后兼容（因旧版 `authority-store.ts` 建表 `CHECK` 仅允许 `('run', 'subject')` 且 `listAllErasures()` 会把非 `'run'` 行一律映射为 `'subject'`，首次开新写前仅允许外键安全新增独立扩展表，**严禁在洗库阶段改写实时 `erasure_ledger` 枚举或插入 `entity / space` 新枚举数据行**，旧随手记墓碑原位留存只读过滤；四范围 `erasure_ledger` 表扩充仅在步骤 4 正式开放新写后生效）；不兼容则禁止切换。最终快照重新跑 G6，保持围栏。
3. 停旧进程，以单一发布指针绑定候选代码和新数据路径，核属主、权限、健康检查、四端只读抽测，并实测 `:8787` 响应头零写入/零清除 `tutor_session` 与 `tutor_student_session`（`443` 同浏览器已登录会话零受影响）。写入冒烟只在隔离副本做。首次新写前失败：停候选，恢复旧指针与旧数据，按最新 authority 重放删除并验账，健康后才开旧写。任何部分恢复失败保持全站点 8787 暂停。
4. 确认 G1–G7 所有开写前检查（含 `:8787` 切流后健康检查、四端只读抽测、同域名双站 Cookie 互不干扰抽测与隔离副本写入冒烟脚本均退出 `0`）全部通过后，开放新写、启用四范围擦除账本扩展、记录首写序号，并同步将含物理删除提交的候选分支合入 `v3`。开放后异常立即冻写，保全新库、日志和文件；仅前向修复，逐笔核已确认写入与最新删除账本，不能证明零丢失则保持维护。禁止覆盖实时 `authority.db`、回灌旧快照或启双写。
5. 持续监测教学、放榜与备份恢复，断言无积压、无越权、无差异；运行目录外保全的旧四库快照与旧回退包在度过保留期后按合规擦除规则退役销毁。

### 阶段三：新版本增量能力按需生长（切流收官后开启，本次方案仅需预留标准插槽，不展开实现代码）

待阶段二收官、全仓仅剩一套干净的 `v2.2` 架构在线稳定运行后，再按 `ownclass_v2.2.md` 第 `5.1` 节分批点亮：个人开放式免交卷常青阅读批注与三层认知剥离笔记界面 $\rightarrow$ 按 `(watermark, dirty_facet_keys)` Outbox 挂接 `4.3` 六态扎根度与图谱证据上卷、`4.2` 好奇心重力池、`4.4` 三通道激活与微实践调度器（配 `3.1` 席位守卫） $\rightarrow$ `4.6` 两级混合检索与 AI 语境总线 $\rightarrow$ 域二外部本地 Markdown / Obsidian 真实文件仓双向桥接器。

阶段三按上列顺序逐切片交付。基础笔记存取属于平替，新增交互才在此开放。每个切片在隔离沙箱使用授权真库快照，清空对应 4A 派生刻面，从 L2 真源确定性重算并对账；差异为零且 G4/G5 回归通过后直接交付。失败则阻断该切片、隔离派生数据并修正重算，不改写历史事实、不回退到 v3。

## 五、要求方案编制 Agent 输出的交付物结构清单

请严格按上述三阶段（重点详细展开 **P0-1 至 P1-3**，阶段三仅验证扩展插槽无死胡同），输出一份可直接按框勾选执行的工程实施方案，必须包含：

1. **新旧包拓扑总图与每个新包的职责/依赖矩阵**（证明 100% 满足 `L4 -> L3 -> L2 -> L1 -> L0` 单向无环且与 `2 GiB` 内存流式运行匹配）；
2. **`workspace.db` 第一期完整 SQLite DDL 草案与 `authority.db` 分阶段扩展 DDL**（明确区分“开新写前向后兼容只读期”与“开新写后四范围 `run | subject | entity | space` 生效期”，含主键、索引、`WITHOUT ROWID` 取舍说明、`_erasure_gate` 触发器 SQL、以及物理双产物池目录结构规范）；
3. **P0-1 至 P1-3 共 7 个 PR 切片的逐切片执行卡**：每张卡明确【前置依赖 / 新建与修改的精确文件路径 / 核心类型与接口签名 / 同步更新的 Go `oc-guard` + Node 门禁与 BFS 状态机 / 当步验收命令与通过判据】；
4. **`migrate-v3-to-v2_2` 单向洗库器的分步事务流水线与自动化对账断言表**（逐项对应死规矩四的 9 条源码级陷阱，给出具体 SQL / 哈希核对逻辑）；
5. **P1-3 候选分支物理删除清单与运行目录外旧数据载体退役清单**（分列两张表：① 候选构建前被彻底 `git rm` 的旧包、旧 `host-*.ts` 服务、12 个 `scripts/migrate-v2-*.mjs` 脚本与旧门禁测试精确路径；② 运行目录外冷备保全的旧四库快照与回退包在切流稳定过保留期后的退役销毁核验清单）。
