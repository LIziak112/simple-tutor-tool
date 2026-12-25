export const rubricDraft = `---
kind: practice
unit: 平行四边形
---

::::question{id=proof type=response difficulty=2 knowledge=几何}
说说平行四边形两条对角线的位置关系。

:::answer
两条对角线互相平分。
:::

:::rubric
- 结论：准确描述位置关系
- 说明：给出论证过程
:::
::::
`;

export const practice = `---
kind: practice
unit: 校园气象站
topic: 温度与数据分析
---

# 校园气象站

::::material{id=weather title="操场观测记录"}
:::seg{id=morning}
清晨北门的温度为负二摄氏度，中午升至四摄氏度。
:::

:::seg{id=afternoon}
午后在树荫和跑道分别放置一支温度计。树荫对应 {{slot-1}}，跑道对应 {{slot-2}}。
:::
::::

::::group{id=readings title="阅读记录后作答"}
::ref{material=weather}
::ref{question=q-choice}
::ref{question=q-response}
::ref{question=q-matching}
::::

::::question{id=q-judge type=judge difficulty=1 knowledge="温度"}
零下三度比零下一度高。[[错误]]

:::hint
私有提示甲，先在数轴上定位两个数。
:::

:::solution
私有解析甲，较小的数在左边。
:::
::::

::::question{id=q-choice type=choice difficulty=1 knowledge="数轴"}
北门中午比清晨升高几摄氏度？

- [ ] 两度
- [x] 六度
- [ ] 四度

:::hint
私有提示乙，温度的变化跨过了零点。
:::
::::

::::question{id=q-multi type=multi difficulty=1 knowledge="正负数"}
选出低于冰点的读数。

- [x] 零下一度
- [ ] 零度
- [x] 零下五度

:::solution
私有解析丙，冰点本身不计入。
:::
::::

::::question{id=q-fill type=fill difficulty=1 knowledge="相反数"}
零下五度记为 [[-5|负五]]，其相反数为 [[+5|正五]]。

:::hint
私有提示丁，交换数的符号。
:::
::::

::::question{id=q-solve type=solve difficulty=2 knowledge="方程"}
解方程 3x + 6 = 0，写出过程。

:::answer
x = -2
:::

:::solution
私有解析戊，两边先同时减去六。
:::
::::

::::question{id=q-apply type=apply difficulty=2 knowledge="应用"}
水温从五度开始，每小时下降三度，三小时后的水温是多少？

:::answer
零下四摄氏度
:::
::::

::::question{id=q-find-error type=find-error difficulty=2 knowledge="减法"}
同学写道 2 - (-3) = -1。请指出错误并改正。

:::answer
减负数等于加正数，结果为五。
:::
::::

::::question{id=q-response type=response difficulty=3 knowledge="表达" word-min=10 word-max=60}
::ref{material=weather segs=morning}
概括北门半天内的气温变化。

:::answer
气温从冰点以下升至冰点以上。
:::

:::variant
由早到午，北门气温逐渐回升。
:::

:::hint
私有提示辛，比较两次温度的符号。
:::
::::

:::::question{id=q-matching type=matching difficulty=2 knowledge="观测"}
把测量环境与温度计位置配对。

::ref{material=weather slots=slot-1..slot-2}

::::options
:::option{id=sun}
阳光直射
:::
:::option{id=shade}
树叶遮挡
:::
::::

:::answer
slot-1 = shade
slot-2 = sun
:::
:::::

::::question{id=q-ordering type=ordering difficulty=2 knowledge="实验"}
排列测温步骤，排除会干扰实验的操作。

:::item{id=record}
记录读数
:::
:::item{id=place}
放置仪器
:::
:::item{id=wait}
等待读数稳定
:::
:::item{id=heat distractor=true}
用手加热探头
:::

:::answer
place
wait
record
:::
::::
`;

export const questionIds = [
  'q-judge', 'q-choice', 'q-multi', 'q-fill', 'q-solve', 'q-apply', 'q-find-error', 'q-response', 'q-matching', 'q-ordering',
];

export const paper = {
  type: 'lecture',
  stemMd: '校园气象站测验',
  manifest: { items: questionIds.map((entityId, order) => ({ id: 's' + order, entityId, order, weightBp: 1000 })) },
};
