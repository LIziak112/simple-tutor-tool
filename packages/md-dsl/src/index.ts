export type { LintOptions, LintResult } from "./lint/lint.ts";
export { lintDocument } from "./lint/lint.ts";
export { LINT_RULES } from "./lint/rules.ts";
export {
  renderCapabilitiesManifest,
  renderPromptTemplateMarkdown,
  renderSpecMarkdown,
} from "./spec/gen.ts";
export {
  type ChoiceStemOptionLike,
  extractChoiceOptionTexts,
  normalizeOptionTextForDedup,
  stripDuplicateChoiceOptionsFromStem,
  stripDuplicateTrailingChoiceOptions,
} from "./v2/choice-stem-dedup.ts";
export {
  LECTURE_PREFIX_LINES,
  SINGLE_QUESTION_PREFIX_LINES,
  shiftLintIssuesToFragment,
  wrapLectureMd,
  wrapSingleQuestionMd,
} from "./v2/edit-context.ts";
export { analyzeLectureStructure } from "./v2/lecture.ts";
export { parseRefAttrs, slotNumberedContentOf } from "./v2/materials.ts";
export {
  isStandaloneCurrencyDollarAt,
  mathifyAiReferenceAnswer,
  mathifyAnswerText,
  simplifySizedMathDelimiters,
  sizedMathDelimiters,
} from "./v2/math-delimiters.ts";
export type { ParseOptions } from "./v2/parse.ts";
export { parseDocument } from "./v2/parse.ts";
export {
  SlotCompilationError,
  compileParsedSlots,
  compileSlots,
  publicDocumentBody,
  publicQuestionFields,
} from "./v2/compile-slots.ts";
export {
  countStemBlankMarkers,
  displayStemMd,
  type StudentStemInput,
  stemMdLeaksAnswers,
  stripOptionListMd,
  studentStemMd,
} from "./v2/public-stem.ts";
export { hasExplicitQuestionId, withQuestionId } from "./v2/question.ts";
export type {
  QuestionBlockEntry,
  QuestionNodesInput,
} from "./v2/question-nodes.ts";
export {
  createQuestionBlockKeyer,
  questionNodesOf,
} from "./v2/question-nodes.ts";
export { expandSelectionIds } from "./v2/references.ts";
export { processor, QUESTION_FENCE_RE } from "./v2/shared.ts";
export type { SplitLessonBlocksOptions } from "./v2/split-lesson.ts";
export { splitLessonBlocks } from "./v2/split-lesson.ts";
export {
  type BlankMarkerHit,
  type ScanBlankMarkersOptions,
  scanBlankMarkers,
} from "./v2/stem-markers.ts";
