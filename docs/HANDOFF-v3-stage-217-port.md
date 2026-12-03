# v3 #217 配对题合流交接

隔离分支 `fix/v3-stage-217-port`，父提交 `1f7499fd0fcb13325fe849414c244ce2d838fc38`。授权 `Sentinel_b9dec9bed51481918f2df5af044f46c0`。正式阶段仍指向 `70a94c49667033070ed19747caade6b6bf5de356`。

原 PR `65e538e1029e7d109af57234d950bf62e153b745` 的 `docs/待处理的问题/v3验收/{combined-structured-input,matching-input,ordering-input}.md` 分别列出合并范围、配对和排序原单。配对实现来自 `3f1f7b1a2881ba55c0b5269c1a65a258adae3265`。原稿配对与排序各三例的独立 Chromium 证据见 `/tmp/legacy-seven-d17hp4wv/browser2.log`。本轮只移植 #217 配对。

学生入口从冻结公开题面读取配对选项和声明的槽位。缺少已展开槽位的快照按题面声明和本题已授权材料展开，沿用材料面板编号。注册控件经现有 `ctx.onChange` 保存字符串草稿，现有提交日志把同一标量交给 `submit_delivery`。教师经现有交付投影和共享契约按题目、槽位与选项 ID 显示学生和参考答案。评判仍依冻结的人工批阅策略。

同一合成库的定向 Chromium 测试先在父提交看到通用输入框和零候选，候选构建上看到 7 个候选和 5 个选择框。实测部分配对刷新、禁重复、完成并交卷、重开服务后精确读回、教师看到有意选错的对应项与只读旧圈画。正式草稿端点的原有修订值和历史圈画 PNG／笔迹逐值保持，学生页无旧草稿路由请求。

复跑使用本地 Chromium、临时合成 SQLite、动态回环端口和共享重载锁：

```bash
flock /workspace/shared/ownclass-v3-parity-yUdrJyZq/parallel-229/heavy.lock \
  env CHROMIUM=/tmp/legacy-seven-d17hp4wv/chromium-pkg/chromium \
  node --test tests/e2e/stage-217-matching.test.mjs
```

根构建、Web 构建、32 锁、纯度、依赖方向和受影响 Web 文件定向类型检查通过。证据索引在 `.audit/logs/stage-217-worker.log`。测试范围为单一合成 Chromium 流程，原六例、#218、Safari／触控设备和真实生产数据未纳入本轮实测。

候选原样执行 `npm run gate:all` 在 Web 全量 TypeScript 退出 137。底座和正式阶段已有相同资源阻塞。
