# 题组声明的共享材料没有出现在学生开卷中

内容与题型 · 重要 · **已复现，未修复**（2026-12-02）

两份教师库都有材料；只在组级声明时学生 bootstrap 不含材料正文，题内直接引用时含相同正文。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 绕开迁移，直接导入完整的材料、组和子题；材料只在组级声明。再做一份仅改为子题直接引用的对照，用学生身份分别开卷。
2. 新建一个独立 `material` 块、一个同时 `::ref{material=…}` 和 `::ref{question=…}` 的 `group` 块，以及一题不含直接材料引用的 `question`。 以同一学生分别开卷，再取 `GET /api/kernel/runs/:runId/bootstrap`，查找材料的唯一文本及其与子题的关联。

**对照：** 同一份原文在子题增加直接引用后，bootstrap 里出现材料正文；只有组级引用时没有。两份教师原文均保留材料。

## 通过标准

- [ ] 组内每个子题都能从公开投影读到所属材料及正确顺序，无须作者逐题重复声明。
- [ ] 题内与组级同时引用同一版本时不重复；未引用的材料不混入，独立题行为不变。
- [ ] 在真实开卷页能读到材料，且普通学生载荷只含授权的公开切段，不以整份含题 Markdown 替代。

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** 组和题的材料引用在 DSL 编译阶段解析、去重并写入冻结 spec；获准公开的材料从 bootstrap 交给块渲染注册表，嵌套块经宿主注入的 renderBlock 展开。
- [ ] **拒绝的补丁：** 不得让 React 回查教师原文、让一个块直接导入另一个业务块，或把整份含题 Markdown 作为学生缺材料时的后备内容。
- [ ] **验收证据：** 先断言冻结节点的材料 ID/version 和公开投影，再用学生页面核对组级、题级及两者并存三种引用；未公开答案、详解、提示不在载荷。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)、[`packages/ownclass-web-sdk/src/registries/block-renderer-registry.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-web-sdk/src/registries/block-renderer-registry.ts#L1)。

## 证据边界与代码定位

本项使用隔离的 v3 原生导入及学生开卷，无须旧库；未使用真实教学数据。 此文档定义如何验收，不代表以下问题已经修复。

- [`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:247`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L247)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:1084`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L1084)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
