# 有真实交卷的课程显示为无作答，成员预览和可见性操作也不能完成

基线 v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`，全新库。教师建课并加一名学生、一个三题单元；同一学生既完成独立作业，又完成课程练习。教师学情矩阵准确列出该课程 **1 次、首次 33 分、graded**，学生也读到该单元。不应修改作答证据来使课程页“有数据”。

| 当前消费者 | 实得 | 必须通过 |
| --- | --- | --- |
| 课程详情 | 有作答时仍 `hasAttempts=false`，单元题数 1。 | 未开卷与已开卷可区分，交卷后为 true；已有单元为 3 题，不给所有单元填常数。 |
| 课程进度 | 成员数、单元数都是 1，`cells=[]`。 | 对应格有 1 次课程作答、1 次已交、首次 33 分，唯一历史指向课程轮；不混入用同一单元的独立作业。 |
| 按成员预览 | 已加入、未归档的学生真实目录可读；教师预览 404。 | 预览包含正确成员/归档状态，条目与该成员此刻的公开目录按顺序相等；没有资格的成员不能变成已加入。 |
| 目录可见性 | 修改已挂讲义为隐藏返回 404；教师重读仍可见。 | 教师可隐藏/重新开放，回执和重读一致；成员预览和真实成员端同步变化，重开仍成立。基线未声称已成功写入后才失效。 |
| 同一门课内的条目排序 | **通过**：两条目对调后，师生读到同一新顺序，重开不变。 | 保留该正对照。它不证明[不同课程的历史排序](https://github.com/LIziak112/simple-tutor-tool/pull/224)正确。 |

[课程详情/进度的宿主构造器](../../../../apps/server/src/teacher-portal-routes.ts#L699)当前有固定布尔值和单元题数。[成员预览](../../../../apps/web/src/features/courses/CourseCatalogTab.tsx#L239)、[进度页](../../../../apps/web/src/features/courses/CourseProgressTab.tsx)应消费宿主的成员、来源、目录和授权投影；课程成绩读已有服务端结论。不能在页面拼学情矩阵、伪造一次作答或通过换成学生身份实现教师预览。

**手动复验：** 建上述课程，记录“未做 → 交卷”，并对比教师进度、成员预览、学生账号的目录；隐藏、恢复及调换两个条目，刷新、重开各看一次。`probe.mjs --strict group:course-projections` 对应 `course-progress / course-detail / course-preview / course-item-visibility / catalog-item-order`，基线 1/5 通过。

[共享证据与复跑命令](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/README.md) · [冻结的逐项实测](https://github.com/LIziak112/simple-tutor-tool/blob/f96876925aa60aad56bc4c08049a28473ff3ece1/docs/%E5%BE%85%E5%A4%84%E7%90%86%E7%9A%84%E9%97%AE%E9%A2%98/v3%E9%AA%8C%E6%94%B6/backend-surface/observed-c0b7528b.json)。验收分支只交本单；无需先合并证据分支。
