import { adminPersonalInviteCodeSchema } from "@tutor/contract";
import { KeyRound, Loader2, TriangleAlert } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAdminSettings, useUpdateAdminSettings } from "./admin-queries";

/**
 * 个人学习邀请码卡（模块 0，Q7 定案 b）：管理端概览页就地配置。
 * - 有邀请码 = 个人学习注册开放（登录页出现「用邀请码注册」）；清空 = 关闭；
 * - 邀请码明文可见（管理员要念给人听 / 发给人），不是机密凭据，但也不在站外展示；
 * - 三态齐全：加载中骨架 / 失败重试 / 正常表单；保存成功后以服务端回显为准。
 */
export function PersonalInviteCodeCard() {
  const settingsQuery = useAdminSettings();
  const update = useUpdateAdminSettings();
  const [draft, setDraft] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const current = settingsQuery.data?.personalInviteCode ?? null;
  const baseUpdatedAt = settingsQuery.data?.updatedAt;
  // 服务端值落定 / 变化时同步到输入框（保存成功后回显 trim 后的值）
  useEffect(() => {
    setDraft(current ?? "");
  }, [current]);

  if (settingsQuery.isPending) {
    return (
      <div
        role="status"
        aria-label="正在加载个人学习邀请码"
        className="min-h-44 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/40"
      />
    );
  }
  if (settingsQuery.isError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
      >
        <p className="flex items-center gap-2 text-sm text-destructive">
          <TriangleAlert aria-hidden className="size-4 shrink-0" />
          个人学习邀请码加载失败：
          {settingsQuery.error instanceof Error
            ? settingsQuery.error.message
            : "网络异常，请稍后重试"}
        </p>
        <Button
          variant="outline"
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={() => void settingsQuery.refetch()}
        >
          重试
        </Button>
      </div>
    );
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = adminPersonalInviteCodeSchema.safeParse(draft);
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? "邀请码格式不正确");
      return;
    }
    setFormError(null);
    update.mutate({ personalInviteCode: parsed.data,
      ...(baseUpdatedAt && { baseUpdatedAt }),
    });
  }
  function handleClose() {
    setFormError(null);
    update.mutate({ personalInviteCode: null,
      ...(baseUpdatedAt && { baseUpdatedAt }),
    });
  }

  const open = current !== null;
  const shownError =
    formError ?? (update.error instanceof Error ? update.error.message : null);

  return (
    <form
      onSubmit={handleSave}
      noValidate
      className="flex flex-col justify-between gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-card-foreground shadow-[var(--card-shadow)]"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
            <KeyRound aria-hidden className="size-4 shrink-0 text-primary" />
            个人学习注册（邀请码）
          </h2>
          <span
            data-testid="personal-registration-state"
            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${
              open
                ? "border-emerald-600/20 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400"
                : "border-[var(--border-hairline)] bg-muted text-muted-foreground"
            }`}
          >
            {open ? "开放中" : "已关闭"}
          </span>
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          配置邀请码后，自学者可在登录页凭邀请码自助注册（同一账号兼具专注做题视角与题库管理视角）；关闭后仅暂停新注册，已注册账号不受影响。
        </p>
      </div>

      <div className="space-y-2.5 border-t border-[var(--border-hairline)] pt-3.5">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-44 flex-1 flex-col gap-1.5">
            <label
              htmlFor="personal-invite-code"
              className="text-xs font-medium text-muted-foreground"
            >
              邀请码
            </label>
            <Input
              id="personal-invite-code"
              type="text"
              name="personalInviteCode"
              autoComplete="off"
              placeholder="1–64 个字符，发给需要注册的自学者"
              value={draft}
              aria-invalid={shownError != null}
              onChange={(e) => setDraft(e.target.value)}
              disabled={update.isPending}
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 font-mono text-[13px]"
            />
          </div>
          <Button
            type="submit"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-4"
            disabled={update.isPending || draft.trim().length === 0}
          >
            {update.isPending ? (
              <>
                <Loader2 aria-hidden className="animate-spin" />
                正在保存…
              </>
            ) : open ? (
              "更新邀请码"
            ) : (
              "保存并开放个人注册"
            )}
          </Button>
          {open && (
            <Button
              type="button"
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-3.5"
              disabled={update.isPending}
              onClick={handleClose}
            >
              关闭个人注册
            </Button>
          )}
        </div>
        {shownError != null && (
          <p role="alert" className="text-xs text-destructive">
            {shownError}
          </p>
        )}
      </div>
    </form>
  );
}
