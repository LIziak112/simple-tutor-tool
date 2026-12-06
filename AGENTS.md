# OwnClass v3 研发与架构宪章（`AGENTS.md`）

本文件仅保留静态门禁无法替代的研发判断、业务语义红线与验收底线；分层依赖、内核纯净度、锁定清单、零桶文件、类型/日志卫生、外链封禁与手写祖先链坐标锁已全部固化进 `npm run gate:fast` / `npm run gate:all`，违例时按门禁返回的 `文件:行:列` 与 `Fix:` 指引直接修复。

## 一、协作节奏与三平面流向

```text
apps/server → packages/ownclass-plugins → packages/kernel-runtime → packages/kernel-core
apps/web    → packages/ownclass-web-sdk / packages/workspace-shell / packages/kits/ink-kit → packages/kernel-core
Plane 2 存储 → packages/authority-store / packages/annotation-store / packages/cognitive-core（经桥接守卫交互）
共享领域契约 → packages/contract / packages/grading / packages/md-dsl
```

- **价值排序**：`准确性 > 完整性 > 速度 > 成本`。无实证推断必须注明“推测”，宁可少做，不可编造或软化门禁换绿灯。
- **先对齐再动刀**：涉及交互行为、数据结构，或跨包/契约/多步改动先落盘含源码锚点与边界反例的施工底稿并过门禁审校，再在聊天框列出精简摘要确认后连续执行；单点明确缺陷直接定位根因修复。
- **先找后写**：优先复用现有契约（`packages/contract`）、前端公共原语（`apps/web/src/features/markdown/RichMarkdown.tsx`、`apps/web/src/features/ink/engine`、`apps/web/src/features/ink/replay`）与工具函数，保持单一事实源。
- **隔离区与受控清单**：`extensions` 与 `apps/authoring-studio` 为横向隔离验证区，未经明确指令不得对其做刷分式翻修；`LOCKED_MANIFEST.sha256` 中的 32 个受控文件用于防无意漂移，开发迭代确需调整时须同步运行 `npm run gate:lock:update` 更新校验和并跑通受影响验证。

## 二、业务语义与教学交互红线

- **契约优先与服务端唯一真相**：数据结构改动先改 `packages/contract` 的 Zod schema，外部 HTTP 与存储边界必做校验，多态分支做穷尽检查；TypeScript 严禁盲目单层 `as` 强转；竞争指针输入的工具统一经 `ToolActivationController`（`exclusiveGroup: 'pointer-capture'`）互斥协调，严禁跨工具读写内部 React 状态。前端以服务端 `ProjectedView`（`summary`、`allowedCommands`、`feedback`）为唯一状态源，严禁本地算分或私自解锁动作。
- **防答案泄露与 DSL 兼容**：普通学生端接口严禁泄露未公布答案与盲评结果（新增或修改学生端接口必补防泄露测试）；已发布 Content DSL v2 指令只增不改（新属性可选且带默认值）；嵌套块渲染统一经 `BlockRendererRegistry` 的 `ctx.renderBlock` 递归。
- **双端触控笔平权与中文人话体验**：**iPad Apple Pencil 与安卓触控笔同等作为一等公民支持**，粗指针设备触控热区不少于 `44×44px`，数据视图须齐备加载、空态与错误态。代码注释与师生界面文案一律用平实中文（核心微文案收口至 `apps/web/src/lib/copy.ts`）。

## 三、真实测试与完成判据

```bash
npm run build && npm run gate:all
```

- 日常提交前可运行 `npm run hooks:install` 挂载本地秒级钩子，或手动执行 `npm run gate:fast`；日常增量快验用 `npm run test:changed`，并行隔离工作树用 `npm run worktree:prepare -- --path <dir> --branch <name>` 预热构建与包隔离（收尾 `--cleanup`），全量流式验证用 `npm run verify`。
- 修改业务逻辑、契约、判分、迁移或前端交互后，**必须实跑并通过受影响的单元测试、Vitest 组件测试或 E2E 用例**（如 `npm run test:unit:nobuild`、`npm run test:vitest`、`npm run test:browser`、`npm run test:gates`、`npm test --workspace web` 或定向测试文件；内核与三平面状态机改动加跑 `npm run gate:models`、`npm run gate:statechart` 与 `npm run verify:statechart`，入口为 `specs/statechart/cli.mjs`，维护规程见 [skills/verify-ownclass-statecharts/SKILL.md](skills/verify-ownclass-statecharts/SKILL.md)），空跑 0 个用例或未接通真实业务路径一律视作未完成。
- 共享迁移快照与同进程服务底座统一位于 `tests/harness/`；需浏览器环境的 `.test.ts` 首行标 `// @vitest-environment jsdom`（由 `npm run test:gates` 自动防退化校验）。
