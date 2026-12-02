# Learning Kernel v2.7 · Phase 0 基座

本目录为《学习平台内核参考架构 v2.7》与《可验证工程开发指南》的 **Phase 0 锁定基座**，包含：

- `packages/kernel-core/src/contracts.ts`：完整 v2.7 第 3–4.1 章强类型契约 + 可注入 `Clock` 接口（零 I/O、零 `outboxSeq`、19 原子能力位）
- `packages/kernel-core/tests/type-isolation.test-d.ts`：编译期隔离断言（阻断 `PublicContentItem` 暴露 `restrictedAssets`、阻断 `outboxSeq` 与已裁剪能力位）
- `scripts/check-purity.mjs`：零依赖静态门禁（Layer 0 零 I/O、零 `outboxSeq`、零业务词、全内核禁裸 `Date.now()` / `new Date()` / `Math.random()`）
- `scripts/check-locked-manifest.mjs` + `LOCKED_MANIFEST.sha256`：机器级 SHA-256 契约与测试锁
- `.github/CODEOWNERS` + `.github/workflows/kernel-phase0-gates.yml` + `docs/CCR_TEMPLATE.md`：CI 阻断与正规契约变更通道

## 快速验证

```bash
# 1. 无需 npm install 即可直接跑静态纯洁度与锁清单门禁
npm run gate:phase0

# 2. 安装 TypeScript 后运行严格类型与编译期隔离检查
npm install
npm run typecheck
```
