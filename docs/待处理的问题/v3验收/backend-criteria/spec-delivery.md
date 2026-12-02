# 导入页出题助手拿不到三份 DSL 文档，但相同版本的规范能生成

产品基线 v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`。教师已导入并在资源库看到两题单元和普通讲义。教师导入页展开“AI 出题助手”时，[实际查询](../../../../apps/web/src/features/content/spec-queries.ts#L20)会并行读取 `rules.md`、`example.md`、`prompt.md`；在进程内按该消费者逐份请求，**三个都返回 404**，不是模型超时。独立的合成教师以正常 MCP 身份实际调用 `get_dsl_spec`，三份文件名均正确、内容均非空。这里是两个交付面的对照，**没有声称逐字相同**。

**通过标准：** 以教师身份打开导入页出题助手，三份文档都可读且非空，页面能按当前契约拼装并复制材料；分别对照同一次构建的规范生成器、官方样例和 MCP 的文本内容。发布版离线也能提供本站随版本交付的材料，失败时明确报错而非显示空白“成功”。此功能不需要学生数据，也不需要实际调用模型。

[生成/取样例的位置](../../../../apps/server/src/mcp-content-tools.ts#L51)与[面板](../../../../apps/web/src/features/content/AiPromptPanel.tsx#L44)应使用同一来源；公开资源交付与 MCP 传输可以不同，不能在 UI 复制规范、用 CDN 替代、让浏览器拿教师 MCP 凭证或改动 DSL 语义。若改从构建产物读取，不要求保留旧 HTTP 路径；须在生产构建的真实面板验证同样三份材料。

**手动与自动复验：** 打开导入页的助手，对照规约、样例、提示词并分别取回；教师 MCP 对这三个文件重复读取。`probe.mjs --strict group:spec-delivery` 比较页面所需的三个结果；`probe.mjs --baseline settings` 同时执行 MCP 三份正对照，未连真实 AI。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
