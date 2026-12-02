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

## 证据边界与代码定位

本项使用隔离的 v3 原生导入及学生开卷，无须旧库；未使用真实教学数据。 此文档定义如何验收，不代表以下问题已经修复。

- [`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:247`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L247)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:1084`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L1084)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
