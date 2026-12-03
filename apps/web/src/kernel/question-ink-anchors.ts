import { computeJcsDigest } from '@learning-kernel/core';

export function questionInkAnchor(
  item: { readonly itemId: string },
  kind: 'stem' | 'option' | 'slot' | 'root',
  content: string,
  duplicate = 0,
): string {
  return computeJcsDigest([item.itemId, kind, content, duplicate]);
}

export function optionInkAnchor(
  item: Parameters<typeof questionInkAnchor>[0],
  options: readonly string[],
  index: number,
): string | undefined {
  const text = options[index];
  if (text === undefined) return undefined;
  const duplicate = options.slice(0, index).filter((option) => option === text).length;
  return questionInkAnchor(item, 'option', text, duplicate);
}
