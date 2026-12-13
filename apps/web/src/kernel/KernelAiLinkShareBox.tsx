import type { AiTaskPublic, AiTaskShareData } from '@tutor/contract';
import { Copy, Download, Edit3, Eye, Link2, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { requestErrorMessage } from '@/lib/api-response';
import {
  buildLocalQuestionFallbackPrompt,
  copyTextToClipboard,
  downloadSelectedQuestionMaterials,
  formatShareExpiryLabel,
} from './ai-question-local-fallback.js';
import type { AiMaterialSelection } from './capture-ai-question-materials.js';

export interface ShareViewStatusInfo {
  readonly viewCount: number;
  readonly lastViewedAt: string | null;
}

export interface KernelAiLinkShareBoxProps {
  readonly runId: string;
  readonly questionId: string;
  readonly accountId?: string | null | undefined;
  readonly task: AiTaskPublic | null;
  readonly draftQuestionText: string;
  readonly materialSelection: AiMaterialSelection;
  readonly shareInfo: AiTaskShareData | null;
  readonly shareStatus: ShareViewStatusInfo | null;
  readonly shareRevoked?: boolean | undefined;
  readonly busy: boolean;
  readonly onGenerateOrRegenerateShare?: (() => Promise<void>) | undefined;
  readonly onRevokeShare?: (() => Promise<void>) | undefined;
  readonly onRefreshShareStatus?: (() => Promise<void>) | undefined;
  readonly onUpdatePendingQuestion?: ((nextQuestion: string) => Promise<void>) | undefined;
}

const ACTION_BTN_CLS =
  'inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 rounded-md border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50';

/**
 * 分享链接通道、外部 MCP 待领取任务管理与本地复制/下载兜底面板：
 * - 支持一键复制提问与分享链接、查看有效期与隐私说明、重新生成链接、撤销分享链接、查询访问次数；
 * - 支持待处理任务（`status === 'created'`）在线修改问题文本（`POST /update-pending`）；
 * - 提供始终可用的本地「复制提问全文」与「下载所选图片材料」兜底能力。
 */
export function KernelAiLinkShareBox({
  runId,
  questionId,
  accountId,
  task,
  draftQuestionText,
  materialSelection,
  shareInfo,
  shareStatus,
  shareRevoked = false,
  busy,
  onGenerateOrRegenerateShare,
  onRevokeShare,
  onRefreshShareStatus,
  onUpdatePendingQuestion,
}: KernelAiLinkShareBoxProps) {
  const [editingPending, setEditingPending] = useState(false);
  const [pendingText, setPendingText] = useState(task?.question ?? '');
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    setEditingPending(false);
    setPendingText(task?.question ?? '');
    setLocalNotice(null);
  }, [task?.id, task?.question]);

  const canShare = Boolean(task && task.allowedActions.includes('share'));
  const canEditPending = Boolean(
    task && task.status === 'created' && task.archivedAt === null && onUpdatePendingQuestion,
  );
  const isMcpTask = task?.channel === 'mcp';
  const isLinkTask = task?.channel === 'link' || shareInfo !== null;
  const hasActiveServerLinkShare = Boolean(
    task?.channel === 'link' &&
      task.status !== 'created' &&
      task.status !== 'cancelled' &&
      !shareRevoked,
  );
  const effectiveQuestion = task?.question ?? draftQuestionText;

  const handleCopyLinkAndPrompt = async () => {
    if (!shareInfo) return;
    const combined = buildLocalQuestionFallbackPrompt({
      questionId,
      studentQuestion: effectiveQuestion,
      shareTicketUrl: shareInfo.ticketUrl,
      expiresAt: shareInfo.expiresAt,
    });
    const ok = await copyTextToClipboard(combined);
    setLocalNotice(ok ? '已复制提问与分享链接' : '复制失败，请手动选中链接复制');
  };

  const handleCopyFullPromptFallback = async () => {
    const promptText = buildLocalQuestionFallbackPrompt({
      questionId,
      studentQuestion: effectiveQuestion,
      shareTicketUrl: shareInfo?.ticketUrl,
      expiresAt: shareInfo?.expiresAt,
    });
    const ok = await copyTextToClipboard(promptText);
    setLocalNotice(ok ? '已复制提问全文到剪贴板' : '复制失败，请检查浏览器剪贴板权限');
  };

  const handleDownloadMaterialsFallback = async () => {
    if (downloading) return;
    setDownloading(true);
    setLocalNotice(null);
    try {
      const count = await downloadSelectedQuestionMaterials({
        runId,
        questionId,
        accountId,
        activeTask: task,
        selection: materialSelection,
      });
      setLocalNotice(
        count > 0
          ? `已触发下载 ${count} 张手写材料图片`
          : '当前未检测到可导出的手写笔画快照',
      );
    } catch (err) {
      setLocalNotice(requestErrorMessage(err, '下载手写图片材料失败'));
    } finally {
      setDownloading(false);
    }
  };

  const handleSavePendingEdit = async () => {
    const trimmed = pendingText.trim();
    if (!trimmed || !onUpdatePendingQuestion || busy) return;
    await onUpdatePendingQuestion(trimmed);
    setEditingPending(false);
    setLocalNotice('已更新待处理问题内容');
  };

  return (
    <div
      data-slot="ai-link-share-box"
      data-ai-capture-exclude="true"
      className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-card/85 p-3 text-[11px]"
    >
      {isMcpTask && task ? (
        <p className="leading-relaxed text-muted-foreground">
          {task.status === 'created'
            ? '当前任务已进入外部工具待领取队列，请在已配置 MCP 凭证的外部 AI 客户端中领取本题上下文与手写附件。'
            : task.status === 'claimed'
              ? '外部 AI 工具已领取本题任务，正在生成回复…'
              : '外部 MCP 通道任务记录。'}
        </p>
      ) : null}

      {isLinkTask && (shareInfo !== null || hasActiveServerLinkShare) ? (
        <div className="space-y-2">
          {shareInfo ? (
            <div className="space-y-1">
              <label className="block font-medium text-muted-foreground">
                只读分享链接（有效期至 {formatShareExpiryLabel(shareInfo.expiresAt)}）
              </label>
              <input
                type="text"
                readOnly
                aria-label="分享链接"
                value={shareInfo.ticketUrl}
                className="min-h-8 w-full rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] text-foreground"
              />
            </div>
          ) : (
            <p className="text-muted-foreground">
              当前分享链接仍在有效期内；如需再次复制完整链接可点击重新生成，或随时刷新查看状态与撤销分享链接。
            </p>
          )}

          <p className="flex items-start gap-1.5 rounded-lg bg-[var(--surface-subtle)]/65 px-2.5 py-1.5 leading-relaxed text-muted-foreground">
            <ShieldAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-amber-600" />
            <span>
              隐私提示：链接仅包含本题快照与已附带的手写截图，不含账号信息或其他题目记录；有效期内任何持有链接者均可只读查看，不用时可随时撤销。
            </span>
          </p>

          <div className="flex flex-wrap items-center gap-1.5">
            {shareInfo ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCopyLinkAndPrompt()}
                className={ACTION_BTN_CLS}
              >
                <Copy aria-hidden className="size-3" />
                <span>一键复制提问与链接</span>
              </button>
            ) : null}
            {(canShare || hasActiveServerLinkShare) && onGenerateOrRegenerateShare ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onGenerateOrRegenerateShare()}
                className={ACTION_BTN_CLS}
              >
                <RefreshCw aria-hidden className="size-3" />
                <span>重新生成链接</span>
              </button>
            ) : null}
            {onRevokeShare ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onRevokeShare()}
                className={ACTION_BTN_CLS}
              >
                <Trash2 aria-hidden className="size-3" />
                <span>撤销分享链接</span>
              </button>
            ) : null}
            {onRefreshShareStatus ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onRefreshShareStatus()}
                className={ACTION_BTN_CLS}
              >
                <Eye aria-hidden className="size-3" />
                <span>刷新查看状态</span>
              </button>
            ) : null}
          </div>

          {shareStatus ? (
            <p role="status" className="text-muted-foreground">
              {shareStatus.viewCount > 0
                ? `外部链接已被打开 ${shareStatus.viewCount} 次${
                    shareStatus.lastViewedAt
                      ? `（最近一次：${formatShareExpiryLabel(shareStatus.lastViewedAt)}）`
                      : ''
                  }`
                : '当前分享链接暂未被外部打开'}
            </p>
          ) : null}
        </div>
      ) : canShare && onGenerateOrRegenerateShare ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">
            生成本题只读快照链接后可粘贴至任意外部 AI 工具辅导。
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onGenerateOrRegenerateShare()}
            className={ACTION_BTN_CLS}
          >
            <Link2 aria-hidden className="size-3" />
            <span>生成分享链接</span>
          </button>
        </div>
      ) : null}

      {canEditPending ? (
        <div className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2">
          {!editingPending ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setPendingText(task?.question ?? '');
                setEditingPending(true);
              }}
              className={ACTION_BTN_CLS}
            >
              <Edit3 aria-hidden className="size-3" />
              <span>修改待处理问题</span>
            </button>
          ) : (
            <div className="space-y-1.5">
              <label htmlFor={`pending-q-${questionId}`} className="block font-medium text-muted-foreground">
                修改待处理问题内容
              </label>
              <div className="flex flex-wrap gap-1.5">
                <input
                  id={`pending-q-${questionId}`}
                  type="text"
                  aria-label="修改待处理问题内容"
                  disabled={busy}
                  value={pendingText}
                  onChange={(e) => setPendingText(e.target.value)}
                  className="min-h-8 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] text-foreground"
                />
                <button
                  type="button"
                  disabled={busy || !pendingText.trim()}
                  onClick={() => void handleSavePendingEdit()}
                  className="inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
                >
                  保存修改
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setEditingPending(false)}
                  className={ACTION_BTN_CLS}
                >
                  取消修改
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)] pt-2">
        <span className="mr-1 text-muted-foreground">本地兜底：</span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleCopyFullPromptFallback()}
          className={ACTION_BTN_CLS}
        >
          <Copy aria-hidden className="size-3" />
          <span>复制提问全文</span>
        </button>
        <button
          type="button"
          disabled={busy || downloading}
          onClick={() => void handleDownloadMaterialsFallback()}
          className={ACTION_BTN_CLS}
        >
          <Download aria-hidden className="size-3" />
          <span>{downloading ? '正在导出图片…' : '下载所选图片材料'}</span>
        </button>
      </div>

      {localNotice ? (
        <p role="status" className="text-[11px] font-medium text-primary">
          {localNotice}
        </p>
      ) : null}
    </div>
  );
}
