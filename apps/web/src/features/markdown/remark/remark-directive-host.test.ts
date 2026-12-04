import { expect, it } from "vitest";
import type { MdNode } from "./mdast-interop";
import { remarkDirectiveHost } from "./remark-directive-host";

it("keeps block numbering global and restarts hint and blank numbering for each question", () => {
  const outside: MdNode = { type: "leafDirective", name: "hint" };
  const firstHint: MdNode = { type: "leafDirective", name: "hint" };
  const secondHint: MdNode = { type: "leafDirective", name: "hint" };
  const firstBlank: MdNode = { type: "textDirective", name: "blank" };
  const secondBlank: MdNode = { type: "textDirective", name: "blank" };
  const first: MdNode = {
    type: "containerDirective", name: "question",
    children: [firstHint, { type: "paragraph", children: [firstBlank] }],
  };
  const second: MdNode = {
    type: "containerDirective", name: "question", children: [secondHint, secondBlank],
  };

  remarkDirectiveHost()({ type: "root", children: [outside, first, second] });

  expect([outside, first, firstHint, firstBlank, second, secondHint, secondBlank]
    .map(node => [node.data?.hProperties?.dindex, node.data?.hProperties?.index]))
    .toEqual([[1, undefined], [2, 1], [3, 1], [undefined, 1], [4, 2], [5, 1], [undefined, 1]]);
});
