# OwnClass v3（`simple-tutor-tool`）

面向一对一数学教学场景的师生协同与手写批改平台（Node.js `24.x` / npm `11.x` Monorepo）。研发纪律、三平面架构分层与完成判据以根目录 [`AGENTS.md`](./AGENTS.md) 为唯一权威来源。

## 核心入口

- **启动可视化运维控制台**：`npm run ops`（云端监听：`npm run ops:cloud`；健康巡检：`npm run ops:check`）
- **安装提交前秒级静态钩子**：`npm run hooks:install`（自动预热 Go `tools/oc-guard` 原生守卫）
- **日常秒级静态门禁**：`npm run gate:fast`
- **收口构建与全量门禁**：`npm run build && npm run gate:all`
- **无构建快跑核心单测与门禁自测**：`npm run test:unit:nobuild && npm run test:gates`
