# 内容 DSL 工具包

把整个 `dsl-kit/` 文件夹复制到需要制作材料的环境。规范与校验器来自同一套源码；独立校验器只需要 Node.js 20 及以上，不需要安装依赖、不访问网络，也不会导入或发布内容。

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

## 仓库内用法与维护

生成规范中的 `pnpm tutor-lint` / `pnpm gen:spec` 是原工具链命令名；本仓库使用 npm 工作区，实际维护命令为：

```sh
# 在仓库根目录直接运行独立包校验
node dsl-kit/tutor-lint.mjs samples/v2

# 通过工作区源码入口校验（相对路径以 packages/md-dsl/ 为基准）
npm run tutor-lint --workspace @tutor/md-dsl -- ../../samples/v2

# 同步刷新 docs/dsl、dsl-kit 规范镜像并重新打包 dsl-kit/tutor-lint.mjs
npm run gen-spec --workspace @tutor/md-dsl

# 仅重新打包独立校验器 dsl-kit/tutor-lint.mjs
npm run bundle-standalone --workspace @tutor/md-dsl
```

- `规范.md`、`提示词模板.md`、`capabilities.json`、`schema/content.json`、`tutor-lint.mjs` 均为生成产物，**请勿手改**；修改 `packages/contract/src` 或 `packages/md-dsl/src` 后运行 `npm run gen-spec --workspace @tutor/md-dsl` 重新生成。
- `完整样例.md` 的权威源在 `docs/dsl/完整样例.md`，本目录为同步副本，**请勿手改副本**。
- `README.md`、`SKILL.md` 为手写说明，生成脚本不会覆盖。
- `schema/content.json` 描述解析后的内容结构，不是 Markdown 语法校验器；Markdown 仍须运行 `tutor-lint.mjs`。JSON Schema 不能替代 Zod 的跨字段验证。
