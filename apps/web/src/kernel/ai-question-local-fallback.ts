import type { AiTaskPublic } from '@tutor/contract';
import {
  extractVisibleQuestionStemContext,
  FORBIDDEN_CONTEXT_SELECTORS,
} from './ai-material-png-encoder.js';
import {
  type AiMaterialSelection,
  captureAiQuestionMaterialItems,
} from './capture-ai-question-materials.js';

export { FORBIDDEN_CONTEXT_SELECTORS };

export interface BuildLocalFallbackPromptInput {
  readonly questionId: string;
  readonly studentQuestion: string;
  readonly shareTicketUrl?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
}

export function formatShareExpiryLabel(isoString: string): string {
  const parsed = Date.parse(isoString);
  if (Number.isNaN(parsed)) return isoString;
  const d = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 组装本地兜底复制的完整提问文本（仅读取当前页面 `[data-slot="question-stem"]` 公开题干摘要与学生问题，
 * 排除所有 `FORBIDDEN_CONTEXT_SELECTORS` 反馈/答案/提示容器，绝不泄露参考答案或解析）。
 */
export function buildLocalQuestionFallbackPrompt({
  questionId,
  studentQuestion,
  shareTicketUrl,
  expiresAt,
}: BuildLocalFallbackPromptInput): string {
  const stemCtx = extractVisibleQuestionStemContext(questionId);
  const sections: string[] = [];

  if (shareTicketUrl) {
    sections.push('请打开以下只读题目快照链接，结合其中的题干与手写快照辅导我的问题：');
    sections.push(`题目链接：${shareTicketUrl}`);
    if (expiresAt) {
      sections.push(`链接有效期至：${formatShareExpiryLabel(expiresAt)}`);
    }
  } else {
    sections.push('请围绕以下题目辅导我的问题（先启发思路与排查方向）：');
  }

  if (stemCtx) {
    const titlePart = stemCtx.headerTitle ? `【${stemCtx.headerTitle}】` : '';
    const stemBody = stemCtx.stemText ? `\n${stemCtx.stemText}` : '';
    sections.push(`题目信息：${titlePart}${stemBody}`.trim());
  }

  const trimmedQuestion = studentQuestion.trim();
  sections.push(`我的问题：${trimmedQuestion || '（请帮我梳理本题切入点与下一步思路）'}`);
  return sections.join('\n\n');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to hidden textarea copy below
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

function base64PngToBlob(base64Body: string): Blob {
  const binary = atob(base64Body.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'image/png' });
}

function triggerBrowserBlobDownload(blob: Blob, filename: string): boolean {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } finally {
    setTimeout(() => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    }, 1000);
  }
}

export interface DownloadQuestionMaterialsInput {
  readonly runId: string;
  readonly questionId: string;
  readonly accountId?: string | null | undefined;
  readonly activeTask?: AiTaskPublic | null | undefined;
  readonly selection: AiMaterialSelection;
  readonly fetchImpl?: typeof fetch | undefined;
}

/**
 * 本地兜底下载已选或已上传的手写材料 PNG：
 * - 若当前任务已有服务端就绪材料（`state === 'ready'`），逐张拉取并触发浏览器下载；
 * - 否则直接本地离线栅格化当前勾选的三层手写笔迹并逐张导出 PNG。
 */
export async function downloadSelectedQuestionMaterials({
  runId,
  questionId,
  accountId,
  activeTask,
  selection,
  fetchImpl,
}: DownloadQuestionMaterialsInput): Promise<number> {
  const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const readyMaterials = activeTask?.materials.filter((m) => m.state === 'ready') ?? [];

  if (activeTask && readyMaterials.length > 0) {
    let downloaded = 0;
    for (const mat of readyMaterials) {
      const url = `/api/student/ai/tasks/${encodeURIComponent(activeTask.id)}/materials/${encodeURIComponent(mat.id)}.png`;
      const res = await fetchFn(url, {
        method: 'GET',
        credentials: 'include',
        headers: { 'x-portal': 'student' },
      });
      if (!res.ok) continue;
      const blob = await res.blob();
      const filename = `${questionId}-${mat.kind}-p${mat.pageIndex + 1}.png`;
      if (triggerBrowserBlobDownload(blob, filename)) {
        downloaded += 1;
      }
    }
    return downloaded;
  }

  const anySelected = selection.annotation || selection.draft || selection.formalInk;
  const effectiveSelection: AiMaterialSelection = anySelected
    ? selection
    : { annotation: true, draft: true, formalInk: true };

  const localItems = await captureAiQuestionMaterialItems({
    runId,
    questionId,
    accountId,
    selection: effectiveSelection,
    fetchImpl: fetchFn,
  });

  let downloaded = 0;
  for (const item of localItems) {
    const blob = base64PngToBlob(item.pngBase64);
    const filename = `${questionId}-${item.kind}-p${item.pageIndex + 1}.png`;
    if (triggerBrowserBlobDownload(blob, filename)) {
      downloaded += 1;
    }
  }
  return downloaded;
}
