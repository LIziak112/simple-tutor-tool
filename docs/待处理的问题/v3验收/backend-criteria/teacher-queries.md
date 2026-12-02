# 教师看到的错题、存疑、订正和作答列表不是所选范围

在 v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8` 的空库，给同一学生同一三题单元先发独立作业，再挂入课程。两轮均逐题提交并交卷：作业错「同题再错、作业独错」，课程错「同题再错、课程独错」。学生记录、教师逐题详情都找得到两轮及各自错题。失败在[学生主页](../../../../apps/web/src/pages/teacher/StudentHomePage.tsx#L246)和[作答列表](../../../../apps/web/src/pages/teacher/DataPage.tsx#L77)所读的服务端查询，不是少交了卷。

| 独立验收点 | 基线实得 | 通过标准 |
| --- | --- | --- |
| `review-representative` | 3 道源题列成 4 行，同题两轮均报重做 0。 | 先筛可见作答行，再按源题分组。同题取较新课程轮，`redoCount=1`；总数 3。打开代表行回到相应轮次。 |
| `review-kind` | 没有存疑标记或订正笔记，两种列表仍各列 4 行。 | 无事实时均空。答错不是存疑，答过也不是订正。 |
| `review-scope` | 课程、时间下界、时间上界三次都给全部 4 行。 | 按课程只剩课程轮的两道错题；以第一轮整卷交卷时刻 `02:00:13Z` 为分界，`from` 仅课程两题、`to` 仅作业两题。筛选字段是**单题提交**时刻；夹具在每轮最后一题后又前进 10 秒才交整卷。 |
| `review-pages` | `limit=1` 返回 4 行且无游标，无法实测第二页。 | 总数是筛后不同题数 3；用服务端签发的游标连续取得三页，每页 1 行、不重不漏，最后无游标。 |
| `record-pages` | `limit=1,offset=0/1`、只给 `unitId` 三次均返回课程和独立作业两行。 | 两页依次为较新的课程轮、较旧的作业轮；`unitId` 只命中课程来源，不因独立作业也含此单元就算入。列表时间用整卷最近活动，不共用逐题时间谓词。 |
| `review-positive-facts` | 另一卷第一题确实答对、第二题确实答错。向第一题标记存疑、给第二题创建订正各 404，读回均无正确对应。 | 用正式的学生入口写事实；第一题单独出现在存疑、第二题单独出现在订正。取消标记和无订正卷不入相应列，重开后不串题或轮次。先证写入成功，再判非空读取；本次**没有**证明已存的非空事实被漏读。 |

**修复责任。** [逐题契约](../../../../packages/contract/src/question-review-api.ts#L7)与[逐卷契约](../../../../packages/contract/src/teacher-attempt-api.ts#L83)定义不同统计单位；核对[宿主查询](../../../../apps/server/src/teacher-portal-routes.ts#L1223)及[投影构造器](../../../../apps/server/src/contract-dto-builders.ts#L516)。宿主将公开作答、冻结题和独立学习事实关联；学生标记/订正由有权限的学习写入口产生，评分来自既有服务端投影。禁止页面去重截页、把错误都标存疑、伪造笔记或重算历史成绩。保留查询授权与行摘要边界。

**手动复验。** 从教师学生主页依次切错题、存疑、订正、时间和课程筛选；逐页点进代表卷，在“数据”的两页再查同一学生和课程单元。用第二卷夹具建立两个不同的非空正例后重开服务再看。自动对照：`probe.mjs --strict group:teacher-queries`，6 条。与[已有学情八项](https://github.com/LIziak112/simple-tutor-tool/pull/228)共用事实，不代替其画像/总览验收；[历史标记迁入](https://github.com/LIziak112/simple-tutor-tool/pull/222)亦需另外通过。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
