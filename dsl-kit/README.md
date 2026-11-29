# 内容 DSL 工具包

把整个 `dsl-kit/` 文件夹复制到需要制作材料的环境。规范与校验器来自同一套源码；独立校验器只需要 Node.js ≥20，不需要安装依赖、不访问网络，也不会导入或发布内容。

## 三种用法

### 1. 直接把资料交给 AI

把 `规范.md`、`完整样例.md`、`提示词模板.md` 和待整理材料一同提供给工具，替换模板中的占位符。要求输出符合规范的 Markdown 文件，再用下面的命令实际校验。仅有“已自查”的文字不是校验通过。

### 2. 安装材料整理技能

把本目录放到所用工具支持的技能目录，保留 `SKILL.md` 及其相邻资源，技能名为 `material-to-dsl`。技能要求先读规范、忠实整理原材料、再执行校验循环。没有技能系统的工具也可直接阅读 `SKILL.md`，无需安装插件。

### 3. 独立命令行校验

```sh
node /path/to/dsl-kit/tutor-lint.mjs /path/to/材料.md
node /path/to/dsl-kit/tutor-lint.mjs /path/to/材料目录
```

路径有空格时加引号。支持多个文件或目录；目录递归检查 Markdown，忽略隐藏目录与 `node_modules`。输出包含文件、行、列、规则码和修正建议。退出码：`0` 无 error（仍可能有 warning），`1` 存在 error，`2` 参数或文件读取错误。管道输出不带颜色；`NO_COLOR` 可禁用终端颜色。

如果已连接提供 `lint_markdown` 的 MCP 服务，可以用它校验，但应确认服务与本包版本一致。这个离线包本身不启动 MCP 服务、不提供发布权限；没有该工具时直接运行上面的命令。

## 仓库内用法与维护

生成规范中的 `pnpm tutor-lint` / `pnpm gen:spec` 是原工具链命令名；本 checkout 使用 npm 工作区，实际命令为：

```sh
npm run tutor-lint --workspace @tutor/md-dsl -- ../../samples/v2
npm run gen-spec --workspace @tutor/md-dsl
npm run bundle-standalone --workspace @tutor/md-dsl
node packages/md-dsl/scripts/check-ai-reply.ts 回信.md --json
```

仓库源码脚本需要支持原生 TypeScript 和同步模块解析钩子的 Node.js（≥22.18；本次恢复验证使用 Node.js 24）。它们直接读取当前 contract 源码，不依赖预先构建 workspace `dist`；`gen-spec` 同时生成文档、JSON Schema、镜像文件与独立校验器。

- `规范.md`、`提示词模板.md`、`capabilities.json`、`schema/content.json`、`tutor-lint.mjs` 都是生成产物，**请勿手改**。修改 `packages/contract/src` 中的契约/指令注册表、`packages/md-dsl/src/spec/gen.ts` 或 lint 源码后重新生成。
- `完整样例.md` 的权威手写源在 `docs/dsl/完整样例.md`，本目录只有同步副本，**请勿手改**副本。
- `README.md`、`SKILL.md` 是手写使用说明，生成过程不会覆盖。
- `schema/content.json` 描述解析后的内容结构，不是 Markdown 语法校验器；Markdown 仍须运行 `tutor-lint.mjs`。JSON Schema 不能替代 Zod 的跨字段验证。

本目录的使用说明按当前实现重新编写；不代表缺失的历史题源或讲义已被恢复。
