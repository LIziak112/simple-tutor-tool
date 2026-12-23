# OwnClass 研发与架构宪章（`AGENTS.md`）

本文件仅保留静态门禁无法替代的研发判断、跨代演进纪律与业务语义红线；现行代码静态门禁已固化进 `npm run gate:fast` / `npm run gate:all`，违例时按门禁返回的 `文件:行:列` 与 `Fix:` 指引直接修复。

## 一、架构上位法与跨代演进铁律（`v3` 测试基线 → `v2.2` 终态底座）

- **唯一架构基准**：一切架构迭代、表结构设计与门禁换代均以 [`docs/architecture/ownclass_v2.2.md`](docs/architecture/ownclass_v2.2.md)（五大正交宏域 + 域四 `L4 -> L3 -> L2 -> L1 -> L0` 严格单向分层 + 7 根永恒承重墙）为最高上位法；存量资产去留与防丢数迁移规则严格遵循 [`docs/architecture/v3_to_v2_2_triage_manifesto.md`](docs/architecture/v3_to_v2_2_triage_manifesto.md)。
- **线上拓扑与反脚手架倒挂原则**：主站 `https://www.ownclass.top`（`443`）运行 V2 正式生产服；`https://www.ownclass.top:8787` 运行本仓当前 `v3` 测试基线。推进 `v2.2` 时严守**「承重墙先行 + 等价平替收口」**：净室构建 `v2.2` 原生底座（换底期冻结新功能、运行时零双写、零 `host_*` 旧表回读），门禁随新架构换代而绝不扭曲 `v2.2` 去迁就旧脚手架；待一次性单向洗库对账切流 `:8787` 后，整块物理删除下方待退役旧三平面包与 `host_*` 兼容层。
- **现行 `v2.2` 净室核心目录与切流运维入口**：

```text
域四五层单向内核 → packages/ownclass-l4 → packages/ownclass-l3 → packages/ownclass-l2 → packages/ownclass-l1 → packages/ownclass-l0
双库双池与工作台 → packages/authority-store/v22/storage.mjs / packages/workspace-shell / packages/kits/ink-kit / packages/better-sqlite3
四端网关与适配器 → apps/server/v22/server.mjs / apps/server/v22/portal-routes.mjs / apps/web/src/portals/PortalHost.tsx / apps/web/src/portals/clients/v22-client-services.ts
洗库与切流运维包 → scripts/migrate-v3-to-v2_2.mjs / ops/v22-cutover.mjs / ops/cutover-8787.sh
```

- **当前存量 `v3` 目录流向（仅作切流对账黄金基准参照，待 `:8787` 开放新写后按裁决清单退役）**：

```text
apps/server → packages/ownclass-plugins → packages/kernel-runtime → packages/kernel-core
apps/web    → packages/ownclass-web-sdk / packages/workspace-shell / packages/kits/ink-kit → packages/kernel-core
存量分库存储 → packages/authority-store / packages/annotation-store / packages/cognitive-core
共享领域契约 → packages/contract / packages/grading / packages/md-dsl
```

- **价值排序与节奏**：`准确性 > 完整性 > 速度 > 成本`。无实证推断必须注明“推测”，宁可少做，不可编造或软化门禁换绿灯。涉及交互行为、数据结构或跨包改动先理清源码锚点与边界反例对齐后再连续执行；优先复用前端公共原语（`apps/web/src/features/markdown/RichMarkdown.tsx`、`apps/web/src/features/ink/engine`、`apps/web/src/features/ink/replay`、`packages/kits/ink-kit`）与底层 SQLite 驱动 `packages/better-sqlite3`。

## 二、跨代恒定业务语义与交互真底线

- **契约优先与服务端唯一真相**：数据结构改动先定契约 Zod schema，外部 HTTP 与存储边界必做校验，多态分支做穷尽检查；TypeScript 严禁盲目单层 `as` 强转；竞争指针输入的工具统一互斥协调，严禁跨工具读写内部 React 状态。前端以服务端下发的结构化组件与同步交互视图为唯一状态源，严禁本地算分或私自解锁动作，现场信封权威维度必须由服务端强制签章。
- **防答案泄露、单调合规棘轮与 DSL 兼容**：学生受测视角严禁泄露未达披露条件的受控保密槽、关联图谱边与未放榜结果；备份恢复必须先重放 `authority.db` 单调合规棘轮杜绝已删隐私复活；已发布 Content DSL v2 语法保持向后兼容，嵌套块渲染统一经 `BlockRendererRegistry` 的 `ctx.renderBlock` 递归。
- **双端触控笔平权与中文人话体验**：**iPad Apple Pencil 与安卓触控笔同等作为一等公民支持**，手写祖先链零坐标变换污染，粗指针设备触控热区不少于 `44×44px`，生产前端严禁引入外部公网 CDN，数据视图须齐备加载、空态与错误态。代码注释与师生界面文案一律用平实中文（核心微文案收口至 `apps/web/src/lib/copy.ts`）。

## 三、真实测试与完成判据

```bash
npm run build && npm run gate:all
```

- 日常提交前可运行 `npm run hooks:install` 挂载本地秒级钩子，或手动执行 `npm run gate:fast`；日常增量快验用 `npm run test:changed`（多步特性分支的中间切片用 `npm run test:changed -- --base=<sha> --slice` 将全量服务端 E2E 延后至合入收敛，避免中间步重复全扫），并行隔离工作树用 `npm run worktree:prepare -- --path <dir> --branch <name>` 预热构建与包隔离（收尾 `--cleanup`），合入主干前全量流式收敛验证用 `npm run verify`。
- 修改业务逻辑、契约、判分、迁移或前端交互后，**必须实跑并通过受影响的单元测试、Vitest 组件测试或 E2E 用例**（如 `npm run test:unit:nobuild`、`npm run test:vitest`、`npm run test:browser`、`npm run test:gates`、`npm test --workspace web` 或定向测试文件；状态机与形式化模型改动加跑 `npm run gate:models`、`npm run gate:statechart` 与 `npm run verify:statechart`，入口为 `specs/statechart/cli.mjs`，维护规程见 [skills/verify-ownclass-statecharts/SKILL.md](skills/verify-ownclass-statecharts/SKILL.md)），空跑 0 个用例或未接通真实业务路径一律视作未完成。
- 共享迁移快照与同进程服务底座统一位于 `tests/harness/`；需浏览器环境的 `.test.ts` 首行标 `// @vitest-environment jsdom`（由 `npm run test:gates` 自动防退化校验）。
