import { readFileSync } from 'node:fs';
import type { Hono } from 'hono';
import {
  listDirectives, parsedDocumentSchema, specFileContentTypes, specFileNameSchema, type SpecFileName,
} from '@tutor/contract';
import { LINT_RULES, renderCapabilitiesManifest, renderPromptTemplateMarkdown, renderSpecMarkdown } from '@tutor/md-dsl';
import { z } from 'zod';

const readSpec: Record<SpecFileName, () => string> = {
  'rules.md': () => renderSpecMarkdown({ directives: listDirectives(), rules: LINT_RULES }),
  'example.md': () => readFileSync(new URL('../../../docs/dsl/完整样例.md', import.meta.url), 'utf8'),
  'prompt.md': () => renderPromptTemplateMarkdown(listDirectives()),
  'schema.json': () => JSON.stringify(z.toJSONSchema(parsedDocumentSchema)),
  'capabilities.json': () => renderCapabilitiesManifest(listDirectives()),
};

export function readSpecDocument(file: SpecFileName): string {
  const content = readSpec[file]();
  if (!content.trim()) throw new Error('规范文档为空。');
  return content;
}

export function mountSpecDocumentRoutes(app: Hono): void {
  app.get('/api/public/spec/:file', c => {
    const file = specFileNameSchema.safeParse(c.req.param('file'));
    if (!file.success) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '规范文档不存在。' }, 404);
    }
    return c.body(readSpecDocument(file.data), 200, { 'Content-Type': specFileContentTypes[file.data] });
  });
}
