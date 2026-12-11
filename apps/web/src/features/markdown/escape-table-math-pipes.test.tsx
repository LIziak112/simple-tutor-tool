// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { InlineMarkdown } from './InlineMarkdown';
import { RichMarkdown } from './RichMarkdown';

afterEach(() => {
  cleanup();
});

describe('RichMarkdown & InlineMarkdown GFM table inline-math vertical bar protection (L-1)', () => {
  it('renders unescaped absolute-value bars inside GFM table cells as single bars without splitting the cell', () => {
    const md = [
      '| 易错表现 | 根因诊断 | 破局对策 |',
      '| :--- | :--- | :--- |',
      '| 仅写出一个答案 $16$ | 小学算术思维定势，潜意识认为字母就是正数，忽视负数 | 牢记“绝对值方程双解性”：$|x|=m(m>0) \\iff x=\\pm m$ |',
    ].join('\n');

    const { container } = render(<RichMarkdown source={md} />);
    const cells = container.querySelectorAll('tbody td');
    expect(cells).toHaveLength(3);
    const thirdCell = cells[2];
    expect(thirdCell?.textContent).toContain('牢记“绝对值方程双解性”：');
    expect(thirdCell?.textContent).not.toContain('$');
    expect(thirdCell?.textContent).not.toContain('∥');
    expect(thirdCell?.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);
  });

  it('preserves already-escaped pipes in table cells (\\|a\\|=5) and handles nested bars (||a|-|b||)', () => {
    const md = [
      '| 约束类型 | 条件 | 说明（以 $\\|a\\|=5, \\|b\\|=11$ 为例） |',
      '| --- | --- | --- |',
      '| 绝对值不等式 | $||a| - |b|| \\le |a + b|$ | 保持 $\\|a + b\\| = -(a + b)$ 不被二次转义 |',
    ].join('\n');

    const { container } = render(<RichMarkdown source={md} />);
    const ths = container.querySelectorAll('thead th');
    const tds = container.querySelectorAll('tbody td');
    expect(ths).toHaveLength(3);
    expect(tds).toHaveLength(3);
    expect(tds[1]?.textContent).not.toContain('$');
    expect(tds[1]?.textContent).not.toContain('∥');
    expect(tds[1]?.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);
    expect(tds[2]?.textContent).not.toContain('$');
    expect(tds[2]?.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);
  });

  it('does not corrupt currency tables or rows mixing currency $10 with $|x|=5$', () => {
    const currencyOnly = [
      '| 商品 | 现价 | 原价 |',
      '| --- | --- | --- |',
      '| 练习册 | $10 | $20 |',
    ].join('\n');
    const r1 = render(<RichMarkdown source={currencyOnly} />);
    const tds1 = r1.container.querySelectorAll('tbody td');
    expect(tds1).toHaveLength(3);
    expect(tds1[1]?.textContent?.trim()).toBe('$10');
    expect(tds1[2]?.textContent?.trim()).toBe('$20');

    cleanup();

    const mixed = [
      '| 价格 | 条件 |',
      '| --- | --- |',
      '| 价格 $10 | $|x|=5$ |',
    ].join('\n');
    const r2 = render(<RichMarkdown source={mixed} />);
    const tds2 = r2.container.querySelectorAll('tbody td');
    expect(tds2).toHaveLength(2);
    expect(tds2[0]?.textContent?.trim()).toBe('价格 $10');
    expect(tds2[1]?.textContent).not.toContain('$');
    expect(tds2[1]?.textContent).not.toContain('∥');
    expect(tds2[1]?.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);
  });

  it('handles short GFM rows, blockquote-nested tables, and InlineMarkdown header math pipes', () => {
    const shortRow = [
      '| A | B | C | D |',
      '| --- | --- | --- | --- |',
      '| 1 | $|x|=5$ |',
    ].join('\n');
    const r1 = render(<RichMarkdown source={shortRow} />);
    const tds1 = r1.container.querySelectorAll('tbody td');
    expect(tds1[1]?.textContent).not.toContain('$');
    expect(tds1[1]?.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);

    cleanup();

    const quoted = [
      '> | 题目 | 公式 |',
      '> | --- | --- |',
      '> | 绝对值 | $|x|=5$ |',
    ].join('\n');
    const r2 = render(<RichMarkdown source={quoted} />);
    const tds2 = r2.container.querySelectorAll('blockquote tbody td');
    expect(tds2).toHaveLength(2);
    expect(tds2[1]?.textContent).not.toContain('$');
    expect(tds2[1]?.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(1);

    cleanup();

    const headerMath = [
      '| 题目 | $|x|=5$ |',
      '| --- | --- |',
      '| 绝对值 | $x=\\pm 5$ |',
    ].join('\n');
    const r3 = render(<InlineMarkdown source={headerMath} />);
    expect(r3.container.textContent?.trim()).toBe('[表格]');
  });
});
