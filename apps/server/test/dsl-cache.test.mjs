import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { lintDocument, parseDocument } from '@tutor/md-dsl';
import {
  cachedLintDocument,
  cachedParseDocument,
  clearDslCachesForTest,
  extractFrontmatterFast,
  getDslCacheStatsForTest,
  sliceFrontmatterBlock,
} from '../dist/dsl-cache.js';

const SAMPLE_MD = `---
kind: practice
unit: u_demo
topic: 导数
practice:
  feedback: per_question
---

# 示例练习

::::question{#u_demo-q1 type=choice difficulty=2 knowledge=导数}
已知 $f(x) = x^2$，求 $f'(1)$。

- [x] $2$
- [ ] $1$

:::solution
求导得 $f'(x) = 2x$，代入得 $2$。
:::
::::
`;

const NO_UNIT_MD = `---
kind: practice
title: 无显式单元名练习
---

::::question{type=choice difficulty=2}
$1+1=$ ？

- [x] $2$
- [ ] $3$
::::
`;

describe('dsl-cache', () => {
  beforeEach(() => {
    clearDslCachesForTest();
  });

  it('cachedParseDocument 与原 parseDocument 语义一致并命中缓存且防原地修改', () => {
    const raw = parseDocument(SAMPLE_MD, { fallbackUnitId: 'fb1' });
    const first = cachedParseDocument(SAMPLE_MD, { fallbackUnitId: 'fb1' });
    const second = cachedParseDocument(SAMPLE_MD, { fallbackUnitId: 'fb1' });

    assert.deepEqual(first, raw);
    assert.equal(second, first);
    assert.equal(getDslCacheStatsForTest().parseSize, 1);
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(first.units), true);
    assert.throws(() => {
      first.units.push({});
    }, TypeError);
  });

  it('显式声明 unit 的文档归一化 fallbackUnitId 并由 cachedLintDocument 自动回填 parseCache', () => {
    const raw = lintDocument(SAMPLE_MD, { fallbackUnitId: 'fb1' });
    const first = cachedLintDocument(SAMPLE_MD, { fallbackUnitId: 'fb1' });
    const sameNormalized = cachedLintDocument(SAMPLE_MD, { fallbackUnitId: 'fb2' });
    const parsedFromCrossWarm = cachedParseDocument(SAMPLE_MD, { fallbackUnitId: 'row-uuid' });
    const parsedNoOpt = cachedParseDocument(SAMPLE_MD);

    assert.deepEqual(first, raw);
    assert.equal(sameNormalized, first);
    assert.equal(getDslCacheStatsForTest().lintSize, 1);
    assert.equal(parsedFromCrossWarm, first.parsed);
    assert.equal(parsedNoOpt, first.parsed);
    assert.equal(getDslCacheStatsForTest().parseSize, 1);
  });

  it('缺失 frontmatter.unit 的文档严格区分 fallbackUnitId', () => {
    const first = cachedLintDocument(NO_UNIT_MD, { fallbackUnitId: 'fb1' });
    const otherOpt = cachedLintDocument(NO_UNIT_MD, { fallbackUnitId: 'fb2' });

    assert.notEqual(otherOpt, first);
    assert.equal(first.parsed.units[0]?.id, 'fb1');
    assert.equal(otherOpt.parsed.units[0]?.id, 'fb2');
    assert.equal(getDslCacheStatsForTest().lintSize, 2);
  });

  it('extractFrontmatterFast 与全量 parseDocument().frontmatter 完全等价且兼容 BOM/CRLF/围栏尾随空白', () => {
    const expected = parseDocument(SAMPLE_MD).frontmatter;
    assert.deepEqual(extractFrontmatterFast(SAMPLE_MD), expected);
    assert.deepEqual(extractFrontmatterFast(`\uFEFF${SAMPLE_MD.replaceAll('\n', '\r\n')}`), expected);

    const trailingSpaceMd = '---   \t\nkind: lesson\nunit: u_space\ntopic: 函数\n---  \t\n\n# 标题\n';
    const dotClosingSpaceMd = '--- \nkind: lesson\ntopic: 导数\n...   \n\n# 标题\n';
    assert.deepEqual(extractFrontmatterFast(trailingSpaceMd), parseDocument(trailingSpaceMd).frontmatter);
    assert.deepEqual(extractFrontmatterFast(dotClosingSpaceMd), parseDocument(dotClosingSpaceMd).frontmatter);

    assert.equal(extractFrontmatterFast('# 无 frontmatter 标题\n正文'), undefined);
    assert.equal(sliceFrontmatterBlock('---\nkind: practice\n未闭合'), null);
  });

  it('cachedLintDocument 严格区分 enabledCapabilities: undefined（全开）与 []（全禁用）', () => {
    const lectureWithSteps = `---
kind: lecture
title: 导数逐步推导
---

# 第一讲 导数定义

:::steps
1. 先求增量 $\\Delta y$
2. 再取极限 $\\lim_{\\Delta x \\to 0} \\frac{\\Delta y}{\\Delta x}$
:::
`;
    const expectedDefault = lintDocument(lectureWithSteps).issues.map((i) => i.code);
    const expectedAllDisabled = lintDocument(lectureWithSteps, { enabledCapabilities: [] }).issues.map((i) => i.code);

    const warmDefault = cachedLintDocument(lectureWithSteps);
    const afterDefaultAllDisabled = cachedLintDocument(lectureWithSteps, { enabledCapabilities: [] });
    assert.deepEqual(warmDefault.issues.map((i) => i.code), expectedDefault);
    assert.deepEqual(afterDefaultAllDisabled.issues.map((i) => i.code), expectedAllDisabled);

    clearDslCachesForTest();
    const warmDisabled = cachedLintDocument(lectureWithSteps, { enabledCapabilities: [] });
    const afterDisabledDefault = cachedLintDocument(lectureWithSteps);
    assert.deepEqual(warmDisabled.issues.map((i) => i.code), expectedAllDisabled);
    assert.deepEqual(afterDisabledDefault.issues.map((i) => i.code), expectedDefault);
  });
});
