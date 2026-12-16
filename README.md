# OwnClass（`simple-tutor-tool`）

面向教学评测与个人终身学习的认知协同与手写工作台平台（Node.js `24.x` / npm `11.x` Monorepo）。

- **唯一目标终态架构宪章（`v2.2`）**：[`docs/architecture/ownclass_v2.2.md`](./docs/architecture/ownclass_v2.2.md)
- **跨代架构去留与单向迁移裁决清单**：[`docs/architecture/v3_to_v2_2_triage_manifesto.md`](./docs/architecture/v3_to_v2_2_triage_manifesto.md)
- **跨代迭代总方案与方案编制任务书**：[`docs/architecture/v2_2_iteration_plan_and_agent_brief.md`](./docs/architecture/v2_2_iteration_plan_and_agent_brief.md)
- **研发协作纪律与现行验收红线**：[`AGENTS.md`](./AGENTS.md)
- **线上站点拓扑**：主域名 `https://www.ownclass.top`（`443`）运行 V2 正式生产服；独立端口 `https://www.ownclass.top:8787` 运行本仓库测试版（`math.ownclass.top` 为独立静态数学探究实验室）。

## 核心入口

- **启动可视化运维控制台**：`npm run ops`（云端监听：`npm run ops:cloud`；健康巡检：`npm run ops:check`）
- **安装提交前秒级静态钩子**：`npm run hooks:install`（自动预热 Go `tools/oc-guard` 原生守卫）
- **日常秒级静态门禁**：`npm run gate:fast`
- **收口构建与全量门禁**：`npm run build && npm run gate:all`
- **无构建快跑核心单测与门禁自测**：`npm run test:unit:nobuild && npm run test:gates`
