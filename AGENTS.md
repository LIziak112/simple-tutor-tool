# OwnClass v3 研发与架构宪章（`AGENTS.md`）

本文件是本仓研发纪律、产品底线与三平面架构红线的唯一正文，所有贡献者与 AI 编程助手必须严格遵守。

## 一、研发价值观与协作边界

- **价值排序**：`准确性 > 完整性 > 速度 > 成本`。宁可少做，不可做错、不可编造。
- **先对齐再动刀**：多步任务，或涉及产品交互行为、数据结构、跨包边界的改动，必须先列出精简方案（拟改文件、实现步骤、测试点）经确认后再连续执行；单点明确缺陷可直接定位根因修复。
- **先找后写（禁重复造轮子）**：动手前先检索现有契约、原语与工具函数，优先复用，保持单一事实源（SSOT），不在多处散落重复逻辑或硬编码。
- **证据纪律**：空跑 0 个用例、跳过断言、软化门禁换绿灯、或“未接通真实业务路径的半边墙”一律视作未完成；无实证推断必须注明“推测”；未经明确要求，不新建或追加 `docs/HANDOFF.md` 等交接流水账。

## 二、三平面架构分层与冻结禁区

```text
apps/server → packages/ownclass-plugins → packages/kernel-runtime → packages/kernel-core
apps/web    → packages/ownclass-web-sdk / packages/workspace-shell / packages/kits/ink-kit → packages/kernel-core
Plane 2 存储 → packages/authority-store / packages/annotation-store / packages/cognitive-core（经桥接守卫交互）
共享领域契约 → packages/contract / packages/grading / packages/md-dsl
```

- **单向依赖与同级隔离（`npm run gate:deps`）**：依赖严禁逆向回流；`packages/cognitive-core` 严禁绕过守卫直连 `packages/kernel-runtime` 内部实现；同级插件（`drivers`、`evaluators`、`compilers`、`presets`）严禁横向互引，跨插件仅经 Kernel SPI 或 SDK 注册表通信。
- **纯净度底线（`npm run gate:purity`）**：`packages/kernel-core/src` 与 `packages/workspace-shell/src/core` 保持零 I/O、零 DOM/React 与零业务角色耦合；`packages/kernel-core` 与 `packages/kernel-runtime` 严禁裸调 `Date.now()`、`new Date()` 或 `Math.random()`。
- **锁定清单保护（`npm run gate:lock`）**：未经人工明确批准 CCR，严禁修改 `LOCKED_MANIFEST.sha256` 中的 32 个受控文件。
- **隔离壳层冻结与旧胶水永久封禁**：`extensions` 与 `apps/authoring-studio` 为 Plane 3 横向隔离验证区，未经明确指令不得对其做刷分式翻修；已清退下线的三大历史胶水层（原 `attempt`、`answering`、`teacher-attempts`）由 `npm run gate:deps` 在全 `apps/web/src` 范围永久拦截回流。

## 三、产品、前端 v11 与手写引擎硬性红线

- **契约优先与服务端唯一真相**：涉及数据结构的改动先改 `packages/contract` 的 Zod schema，外部 HTTP 与存储边界必做类型校验；TypeScript 严禁 `any`、盲目 `as` 与生产 `console.log`，多态分支须做穷尽检查。前端以服务端 `ProjectedView`（`summary`、`allowedCommands`、`feedback`）为唯一状态源，严禁本地算分或私自解锁动作。
- **教学安全与兼容底线**：普通学生端接口必须防未公布答案与盲评结果泄露（新增接口必补防泄露测试）；已发布 Content DSL v2 指令只增不改（新属性可选且带默认值）；静态资源与字体全部本地打包，严禁引入外部 CDN。
- **前端四层边界与零桶文件**：`apps/web/src/components/ui`（L1）与 `apps/web/src/components/patterns`（L2）严禁反向依赖 `apps/web/src/features`（L3）；公共原语（含 `apps/web/src/features/markdown/RichMarkdown.tsx`、`apps/web/src/features/ink/engine`、`apps/web/src/features/ink/replay`）按契约复用；**全仓严禁新建目录聚合导出桶文件（Barrel Files）**；嵌套块统一走 `BlockRendererRegistry` 的 `ctx.renderBlock`；竞争指针输入的工具统一经 `ToolActivationController`（`exclusiveGroup: 'pointer-capture'`）互斥协调，严禁跨工具读写内部 React 状态。
- **手写视口防漂移与双端触控笔平权**：`apps/web/src/features/ink/PaperPresentation.tsx` 的整条祖先容器链（含 `apps/web/src/components/shell/UnifiedAppShell.tsx`、`apps/web/src/components/patterns/PageShellContainer.tsx`、`apps/web/src/components/shell/SplitWorkbench.tsx`、`apps/web/src/components/patterns/SectionCard.tsx`）**严禁设置 `transform`、`filter`、`backdrop-filter` 或 `contain`**，确保 `fixed` 笔迹视口零坐标偏移；深色模式下手写纸底恒保 `--paper-surface: #F1EFE9`。**iPad Apple Pencil 与安卓触控笔同等重要**，粗指针设备触控热区不小于 `44×44px`，数据视图须齐备加载、空态与错误态。
- **中文人话微文案**：代码注释与面向师生的界面文案一律用平实中文（文案统一收口至 `apps/web/src/lib/copy.ts`），标识符用英文，严禁向界面直接暴露底层工程术语。

## 四、真实测试与完成门禁

```bash
npm run build && npm run gate:all
```

- **静态与体量门禁**：`gate:all` 依次校验 `gate:lock`、`gate:purity`、`gate:deps`、`lint:file-size` 与全仓 `typecheck`（内存受限时为 `apps/web` 类型检查加 `NODE_OPTIONS="--max-old-space-size=4096"`）。单文件超过 500 行时，按 `lint:file-size` 输出的 `[Cohesion Self-Check]` 内聚判据自行评估保持单文件或按正交职责剥离（严禁为凑行数碎拆浅模块或透传层）；硬上限 1000 行；`scripts/file-size-baseline.json` 存量上限只降不升。
- **必跑真实测试（拒绝零测试绿灯）**：修改业务逻辑、契约、判分、迁移或前端交互组件后，**必须实跑并通过受影响的单元测试、Vitest 组件测试或 E2E 用例**（如 `npm run test:unit:nobuild`、`npm test --workspace web` 或定向测试文件）；涉及状态机与跨平面不变量时加跑 `npm run gate:models`。
- **Repowise 按需协作（禁覆写本文件）**：核心架构禁令同步沉淀于 `.repowise/decisions.yaml`。本地已配置 `repowise` 索引时，改动高风险模块前可用 `get_why` / `get_risk` 排查关联影响，提交后运行 `npm run gate:repowise -- v3 HEAD`（未安装 `repowise` 的云端或纯净环境说明原因后跳过）。本地请执行 `repowise config set editor_files.agents_md false`，禁止工具向本文件追加自动生成区块。
