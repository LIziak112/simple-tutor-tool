import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import "./source-contract.ts";

const {
  learningPackJsonSchema,
  learningPackV2JsonSchema,
  listDirectives,
  parsedDocumentSchema,
  reviewPackJsonSchema,
} = await import("@tutor/contract");
const { LINT_RULES } = await import("../src/lint/rules.ts");
const {
  renderCapabilitiesManifest,
  renderPromptTemplateMarkdown,
  renderSpecMarkdown,
} = await import("../src/spec/gen.ts");

const root = fileURLToPath(new URL("../../../", import.meta.url));
const docs = join(root, "docs", "dsl");
const kit = join(root, "dsl-kit");
const directives = listDirectives();
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const outputs = new Map([
  ["规范.md", renderSpecMarkdown({ directives, rules: LINT_RULES })],
  ["提示词模板.md", renderPromptTemplateMarkdown(directives)],
  ["schema/capabilities.json", renderCapabilitiesManifest(directives)],
  ["schema/content.json", json(z.toJSONSchema(parsedDocumentSchema))],
  ["schema/learning-pack.json", json(learningPackJsonSchema())],
  ["schema/learning-pack-v2.json", json(learningPackV2JsonSchema())],
  ["schema/review-pack.json", json(reviewPackJsonSchema())],
]);

for (const [relative, content] of outputs) {
  const path = join(docs, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

// README/SKILL and the canonical complete example are hand-maintained. Only
// published mirrors are overwritten, always by copying their canonical bytes.
for (const relative of [
  "规范.md",
  "完整样例.md",
  "提示词模板.md",
  "schema/content.json",
]) {
  const target = join(kit, relative);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(docs, relative), target);
}
copyFileSync(
  join(docs, "schema", "capabilities.json"),
  join(kit, "capabilities.json"),
);

await import("./bundle-standalone.ts");
process.stdout.write("已从源码生成 docs/dsl 与 dsl-kit（未改写 workspace dist）。\n");
