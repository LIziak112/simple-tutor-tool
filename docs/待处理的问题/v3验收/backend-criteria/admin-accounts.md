# 教师账号已创建或已启停，管理员页面仍无法消费回执

v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`，首次设置创建的合成管理员及其管理的普通合成教师。以[教师管理页](../../../../apps/web/src/pages/admin/AdminTeachersPage.tsx)使用的[客户端](../../../../apps/web/src/portals/clients/administration-client.ts#L34)和[共享契约](../../../../packages/contract/src/admin-api.ts#L63)作为判据。不操作真实账号或打印任何密码。

| 操作 | 实得 | 通过标准 |
| --- | --- | --- |
| 创建教师 | 让系统生成初始密码返回 400；自备密码返回 201，名单已有目标，但当前消费者不能解析回执。 | 两种合法请求均成功且名单只增一人；返回 `teacher` 及正确的 `initialPassword` 语义（生成：仅当次可见；自备：null）。不能靠重复提交“修复”回执。 |
| 禁用、启用 | 两次都是 200；分别在已禁用、活动名单中找到同一目标，但两次回执都不是页面所需的教师概要。 | 操作结果、对应筛选名单与界面状态一致；同一教师稳定 ID 不变，页面不因解析错误提示“未保存”。 |
| 改登录名、重设密码 | 两项均 404。 | 合法改名后读回新名；在临时账号上重设后通过正常登录验证新凭据有效。只在规定的单次操作显示结果，不写到日志、读接口或本验收报告。 |

[管理路由](../../../../apps/server/src/advanced-portal-routes.ts#L1021)负责命令、校验与事务，再用共享类型返回实际持久化的摘要。保持现有管理员授权及账号状态规则，不给普通用户增加能力，不在浏览器生成一次性口令或容忍任意成功壳。此处证明的是授权管理工作的功能和 DTO，不是已发现越权或证明旧会话的安全效果。

**手动复验：** 在新的测试库中通过管理页做上述两种创建、启停、改名、重设；用独立的名单读取和重开后的正常登录对照实际效果。`probe.mjs --strict group:admin-accounts` 检查创建、状态回执和账号操作 3 条，不把名单变化代替回执解析。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
