# 教师 AI 策略读写不符合设置页契约，单独改提示词会丢掉已选模式

基线 v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`。教师设置页读取缺省配置；先只写 `defaultMode=guided_only`，再只写 `promptsGuided=请分两步讲解`。初读、第一写回执和重启后读回三次均不符合正式 DTO；最终保留了提示词，却没有之前的模式。对本教师所教学生读取与设置覆盖，两次结果也不能由当前消费者解析。普通练习反馈设置能保存并在服务重开后逐值读回，是同账号的对照，而非 AI 策略成功的证明。

[策略契约](../../../../packages/contract/src/student-ai-policy.ts#L108)要求设置完整返回、请求缺省字段不改；覆盖有 `mode` 和生效裁决 `resolution`。[教师设置区](../../../../apps/web/src/features/student-ai/TeacherAiSettingsSection.tsx)、[覆盖选择器](../../../../apps/web/src/features/student-ai/AiPolicyOverrideField.tsx)与[宿主 AI 设置路由](../../../../apps/server/src/teacher-portal-routes.ts#L1486)需对照。

**通过标准与手工复验：**

1. 教师初次进入即可读到合法缺省值；只改模式、再只改模板，页面两次均能消费完整回执，重启保留 `guided_only` 与新模板。显式恢复默认与省略字段要有不同效果；现行设置版本冲突规则仍成立。
2. 给一名学生设置覆盖，在教师界面看到保存值和生效来源；切为继承，重新显示正确的继承结果。另一未设置的学生不能被连带改写，不把教师模板全文给普通学生。
3. 宿主在有权限的配置服务中合并部分更新并调用已有策略裁决；不把授权判断放到浏览器、不让无效 DTO 自动回退为最宽模式。创建/领取/交付仍按当下策略，**管理读写失败不是已经未经授权外发的证据**。本验收无真实供应商调用。

`probe.mjs --strict group:ai-policy` 比较 `ai-settings` 与 `ai-override`。修复后除 DTO 外，需给出受控替身里实际生效的允许/禁止对照，不以 HTTP 成功代替策略正确。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
