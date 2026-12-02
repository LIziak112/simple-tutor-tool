# 干净检出无法用 npm ci 安装锁定依赖

工程验证 · 工程阻断 · **已复现，未修复**（2026-12-02）

npm 返回 EUSAGE：Missing: better-sqlite3@13.2.0 from lock file。源中存在同名同版本 workspace，而锁文件记录的是 registry 包，没有对应的 workspace 条目。失败发生在验证安装计划时；复用已有依赖能构建，不等于干净安装通过。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)。

1. 在固定 v3 的全新 LF 检出、没有 node_modules 的环境，使用 Node 24.19.0、npm 11.17.0 运行 npm ci --offline --no-audit --no-fund。对照实际 workspace 和锁文件中的 better-sqlite3 来源。
2. 在未装本仓依赖的干净隔离检出记录 Node/npm 版本和 npm ci 的完整错误类型；检查 package-lock.json 的 packages 记录与根 workspaces 声明。

**对照：** 复用既有依赖的 LF 检出可以构建并通过 gate:all。另一次离线安装的缺缓存错误 ENOTCACHED 不是本项所说的 EUSAGE。

## 通过标准

- [ ] 在项目声明支持的 Node/npm 和 CI 实际使用的工具链上从空 node_modules 运行 npm ci 成功，锁文件不产生 diff；不能依赖相邻工作树或预装包。
- [ ] 明确并验证解析到的 SQLite 实现。新建临时库、写读一行、重启再读均成功；不以跳过 SQLite 检查来消除安装错误。
- [ ] 在该干净安装上执行根构建和 gate:all；报告实际 Node/npm 版本。本次只实测上述 Windows 工具链，不把它外推为已实测 Linux CI。

## 架构验收（与功能标准同时满足）

**适用范围：** 工程门禁。验收对象是实际使用的检出、安装和校验链，不是学生功能。

- [ ] **责任与接口：** SQLite 实现归工作区包与运行时存储适配层；根清单、workspace 与锁文件必须描述同一个可解析的依赖图，CI 与开发构建使用同一安装契约。
- [ ] **拒绝的补丁：** 不得跳过 npm ci、依赖邻仓 junction 或预装包过关，不得为解决包解析把 SQLite 或 Node I/O 引进纯 kernel-core，也不能取消 CI 校验。
- [ ] **验收证据：** 在无 node_modules 的支持平台运行按锁安装并核对解析到的包来源；用实际适配层写入、关闭、重开临时库再读，然后执行原门禁，锁文件无漂移。

仅改负责该问题的工程层，不动业务策略或削弱保护。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`package.json:6`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/package.json#L6)、[`packages/kernel-runtime/src/sqlite-port.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/kernel-runtime/src/sqlite-port.ts#L1)、[`packages/better-sqlite3/package.json:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/better-sqlite3/package.json#L1)。

## 证据边界与代码定位

观测环境为 Windows；Linux CI 的实际结果不在本次观测范围内。 此文档定义如何验收，不代表以下问题已经修复。

- [`package.json:6`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/package.json#L6)
- [`packages/better-sqlite3/package.json:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/better-sqlite3/package.json#L1)
- [`.github/workflows/kernel-phase0-gates.yml:15`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/.github/workflows/kernel-phase0-gates.yml#L15)
