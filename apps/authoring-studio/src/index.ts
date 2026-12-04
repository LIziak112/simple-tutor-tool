import {
  computeJcsDigest,
  type ContentItem,
  type GroundingSnapshot,
  type ItemId,
  type ItemVersion,
  type NamespaceId,
  type PrincipalId,
} from '@learning-kernel/core';
import { InkCanvasEngine, type InkKitStroke } from '@ownclass/ink-kit';

export interface AuthoringDraftInput {
  readonly namespaceId: NamespaceId;
  readonly ownerPrincipalId: PrincipalId;
  readonly itemId: ItemId;
  readonly version: ItemVersion;
  readonly stemMarkdown: string;
  readonly referenceSolutionMarkdown?: string;
  readonly diagramStrokes?: readonly InkKitStroke[];
  readonly groundingExcerpt?: string;
  readonly nowIso: string;
}

export interface AuthoringLintIssue {
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly message: string;
}

export interface CompiledAuthoringPackage {
  readonly ok: boolean;
  readonly issues: readonly AuthoringLintIssue[];
  readonly item?: ContentItem;
  readonly contentDigest?: string;
}

function buildAuthoredItem(
  input: AuthoringDraftInput,
  trimmedStem: string,
  strokes: readonly InkKitStroke[],
): ContentItem {
  const grounding: GroundingSnapshot | undefined = input.groundingExcerpt
    ? {
        authoringSource: 'human',
        frozenExcerpt: input.groundingExcerpt,
      }
    : undefined;

  const restrictedAssets = input.referenceSolutionMarkdown
    ? { reference_solution: input.referenceSolutionMarkdown }
    : undefined;

  return {
    schemaVersion: 1,
    namespaceId: input.namespaceId,
    itemId: input.itemId,
    version: input.version,
    kind: 'ownclass.question.authored',
    visibility: 'owner_only',
    ownerPrincipalId: input.ownerPrincipalId,
    publicPayload: {
      stemMd: trimmedStem,
      diagramStrokes: strokes,
    },
    ...(restrictedAssets ? { restrictedAssetKeys: Object.keys(restrictedAssets), restrictedAssets } : {}),
    ...(grounding ? { grounding } : {}),
    createdAt: input.nowIso,
  };
}

/**
 * Independent Authoring Studio Host App (`apps/authoring-studio`):
 * Physically decoupled from `apps/web` student/teacher runtime; composes `@ownclass/ink-kit`
 * for diagram authoring and produces frozen, grounded `ContentItem` artifacts for Plane 1.
 */
export class AuthoringStudioSession {
  public readonly diagramEngine: InkCanvasEngine;

  constructor(initialStrokes?: readonly InkKitStroke[]) {
    this.diagramEngine = new InkCanvasEngine({ ...(initialStrokes ? { initialStrokes } : {}) });
  }

  compileAndLint(input: AuthoringDraftInput): CompiledAuthoringPackage {
    const issues: AuthoringLintIssue[] = [];
    const trimmedStem = input.stemMarkdown.trim();
    if (trimmedStem.length === 0) {
      issues.push({ severity: 'error', code: 'EMPTY_STEM', message: 'Stem markdown must not be empty.' });
    }
    const UNSAFE_HTML_RE = /<script\b|javascript:|\bon(?:error|load|click|mouseover)\s*=/i;
    if (UNSAFE_HTML_RE.test(trimmedStem)) {
      issues.push({ severity: 'error', code: 'UNSAFE_RAW_SCRIPT', message: 'Raw <script>, javascript:, or inline event handlers are forbidden in item stems.' });
    }
    if (input.referenceSolutionMarkdown && UNSAFE_HTML_RE.test(input.referenceSolutionMarkdown)) {
      issues.push({ severity: 'error', code: 'UNSAFE_RAW_SCRIPT', message: 'Unsafe script/event handler in referenceSolutionMarkdown.' });
    }

    const strokes = input.diagramStrokes ?? this.diagramEngine.getVisibleStrokes();
    if (issues.some((i) => i.severity === 'error')) {
      return { ok: false, issues };
    }

    const item = buildAuthoredItem(input, trimmedStem, strokes);
    return {
      ok: true,
      issues,
      item,
      contentDigest: computeJcsDigest(item),
    };
  }
}
