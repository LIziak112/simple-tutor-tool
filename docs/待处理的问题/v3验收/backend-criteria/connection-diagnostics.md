# 学生可以保存 AI 连接，却不能列模型或测试连接

v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8` 的空库，学生用正式设置入口创建本人连接，重启能在列表找到，删除后不再出现。使用随机假密钥和 `example.invalid`，供应商在进程内替换；没有 DNS、真实模型或学习数据外发。

| [连接设置页](../../../../apps/web/src/pages/student/StudentAiConnectionPage.tsx)的操作 | 当前结果 | 必须可观察到的结果 |
| --- | --- | --- |
| 测试现有连接 | 在可控的离线场景为 404，页面拿不到诊断。 | 成功和离线失败分别返回契约定义的诊断状态、时间与可读消息。失败不冒报“已验证”，只更新属于该连接的诊断状态。 |
| 配置草稿：列模型 | 引用本人已存连接，内存替身能给出 `audit-model`，当前请求 404。 | 按契约返回模型标识和时间，测试列表能找到 `audit-model`，不透传供应商的原始响应或凭据。 |
| 配置草稿：测试 | 选取该模型并使用合法草稿，仍 404。 | 正向替身给成功和非负耗时，离线替身给可消费的失败；此操作**不保存草稿、不篡改现有连接**。 |

[客户端查询与动作](../../../../apps/web/src/features/student-ai/ai-connection-queries.ts#L112)和[已存/草稿诊断契约](../../../../packages/contract/src/student-ai-api.ts#L384)区分三项操作。归宿主连接管理与受控的供应商适配：仅在本人主动诊断中使用该连接的凭据与最小诊断请求；普通接口、浏览器缓存、日志和错误文本不包含密钥，不为测试送出题目、答案或会话上下文。不要通过浏览器直连或直接把“已保存”当作“已验证”。

**手动复验：** 在临时工作区对本地测试供应商分别模拟可用和离线，打开已保存连接测试，再在未保存的编辑表单列模型、试连、取消。重开确认原连接的保存配置没有跟着草稿改变。`probe.mjs --strict group:connection-diagnostics` 覆盖 `ai-connection-test / ai-draft-diagnostics`。未验证真实供应商连通性。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
