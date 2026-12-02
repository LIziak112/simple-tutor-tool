/**
 * Pluggable Document / Content Structure Compiler Registry
 */
import type {
  ContentItem,
  NamespaceId,
  PrincipalId,
  Result,
  SpecDocument,
} from '@learning-kernel/core';
import type { SpecPreset, SpecPresetOptions } from '../presets/spec-presets.js';

export interface CompileDocumentInput {
  readonly namespaceId: NamespaceId;
  readonly ownerPrincipalId: PrincipalId;
  readonly specId: string;
  readonly specVersion: string;
  readonly source: unknown;
  readonly preset: SpecPreset;
  readonly presetOptions?: SpecPresetOptions;
  readonly nowIso: string;
}

export interface CompiledDocumentBundle {
  readonly items: readonly ContentItem[];
  readonly spec: SpecDocument;
}

export interface ContentCompiler {
  readonly documentKind: string;
  readonly version: string;
  compile(input: CompileDocumentInput): Result<CompiledDocumentBundle>;
}

export class ContentCompilerRegistry {
  private readonly compilers = new Map<string, ContentCompiler>();

  register(compiler: ContentCompiler): void {
    this.compilers.set(compiler.documentKind, compiler);
  }

  get(documentKind: string): Result<ContentCompiler> {
    const c = this.compilers.get(documentKind);
    if (!c) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `No ContentCompiler registered for kind "${documentKind}".`, retryable: false },
      };
    }
    return { ok: true, value: c };
  }

  listKinds(): readonly string[] {
    return Array.from(this.compilers.keys());
  }
}
