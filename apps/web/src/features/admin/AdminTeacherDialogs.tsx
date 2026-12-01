import type { AdminTeacherSummary } from "@tutor/contract";
import { teacherLoginNameSchema, teacherPasswordSchema } from "@tutor/contract";
import { Copy, Loader2, Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  useCreateAdminTeacher,
  useDisableAdminTeacher,
  useEnableAdminTeacher,
  useResetAdminTeacherPassword,
  useUpdateAdminTeacher,
} from "@/features/admin/admin-queries";
import { ApiError } from "@/lib/api-response";
import { copyText } from "@/lib/copy";

export interface ConfirmAction {
  kind: "disable" | "enable" | "grant" | "revoke";
  teacher: AdminTeacherSummary;
}

export interface OneTimeValue {
  title: string;
  description: string;
  value: string;
  copyLabel: string;
}

export function CreateTeacherDialog({
  onClose,
  onOneTime,
}: {
  onClose: () => void;
  onOneTime: (value: OneTimeValue) => void;
}) {
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const createMutation = useCreateAdminTeacher();

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const parsedName = teacherLoginNameSchema.safeParse(loginName);
    if (!parsedName.success) {
      setFormError(parsedName.error.issues[0]?.message ?? "登录名格式不正确");
      return;
    }
    if (password.length > 0) {
      const parsedPassword = teacherPasswordSchema.safeParse(password);
      if (!parsedPassword.success) {
        setFormError(
          parsedPassword.error.issues[0]?.message ?? "密码格式不正确",
        );
        return;
      }
    }
    setFormError(null);
    createMutation.mutate(
      {
        loginName: parsedName.data,
        ...(password.length > 0 ? { password } : {}),
      },
      {
        onSuccess: (data) => {
          if (data.initialPassword) {
            onOneTime({
              title: `${data.teacher.loginName} 的初始密码`,
              description:
                "初始密码只显示这一次，请复制后线下告知对方（关闭后无法再查看）。对方首次登录即可使用。",
              value: data.initialPassword,
              copyLabel: "复制初始密码",
            });
          }
          onClose();
        },
      },
    );
  }

  const serverError = createMutation.error
    ? createMutation.error instanceof Error
      ? createMutation.error.message
      : "创建失败，请稍后重试"
    : null;
  const shownError = formError ?? serverError;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>创建教师</DialogTitle>
          <DialogDescription>
            创建后老师用「登录名 + 密码」登录；密码可留空，系统自动生成 12
            位随机初始密码（仅显示一次）。
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3.5" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="admin-create-login-name"
              className="text-sm font-medium"
            >
              登录名
            </label>
            <Input
              id="admin-create-login-name"
              value={loginName}
              onChange={(e) => setLoginName(e.target.value)}
              placeholder="2–32 个字符，支持中文、字母、数字"
              autoComplete="off"
              aria-invalid={shownError != null}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="admin-create-password"
              className="text-sm font-medium"
            >
              初始密码（可选）
            </label>
            <Input
              id="admin-create-password"
              type="text"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="留空自动生成（12 位，创建后显示一次）"
              autoComplete="off"
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>
          {shownError != null && (
            <p role="alert" className="text-sm text-destructive">
              {shownError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={onClose}
              disabled={createMutation.isPending}
            >
              取消
            </Button>
            <Button
              type="submit"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
              disabled={createMutation.isPending}
            >
              {createMutation.isPending ? (
                <>
                  <Loader2 aria-hidden className="animate-spin" />
                  正在创建…
                </>
              ) : (
                <>
                  <Plus aria-hidden />
                  创建
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RenameTeacherDialog({
  teacher,
  onClose,
}: {
  teacher: AdminTeacherSummary;
  onClose: () => void;
}) {
  const [loginName, setLoginName] = useState(teacher.loginName);
  const [formError, setFormError] = useState<string | null>(null);
  const updateMutation = useUpdateAdminTeacher();

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = teacherLoginNameSchema.safeParse(loginName);
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? "登录名格式不正确");
      return;
    }
    if (parsed.data === teacher.loginName) {
      onClose();
      return;
    }
    setFormError(null);
    updateMutation.mutate(
      { id: teacher.id, request: { loginName: parsed.data } },
      { onSuccess: onClose },
    );
  }

  const serverError =
    updateMutation.error instanceof ApiError &&
    updateMutation.error.code === "TEACHER_LOGIN_EXISTS"
      ? "登录名已被使用，请换一个"
      : updateMutation.error instanceof Error
        ? updateMutation.error.message
        : null;
  const shownError = formError ?? serverError;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>修改「{teacher.loginName}」的登录名</DialogTitle>
          <DialogDescription>
            改名后老师需用新登录名登录（密码不变）。
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3.5" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="admin-rename-input" className="text-sm font-medium">
              新登录名
            </label>
            <Input
              id="admin-rename-input"
              value={loginName}
              onChange={(e) => setLoginName(e.target.value)}
              autoComplete="off"
              aria-invalid={shownError != null}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>
          {shownError != null && (
            <p role="alert" className="text-sm text-destructive">
              {shownError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={onClose}
              disabled={updateMutation.isPending}
            >
              取消
            </Button>
            <Button
              type="submit"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
              disabled={updateMutation.isPending}
            >
              {updateMutation.isPending ? "正在保存…" : "保存"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ResetPasswordDialog({
  teacher,
  onClose,
  onOneTime,
}: {
  teacher: AdminTeacherSummary;
  onClose: () => void;
  onOneTime: (value: OneTimeValue) => void;
}) {
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const resetMutation = useResetAdminTeacherPassword();

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (password.length > 0) {
      const parsed = teacherPasswordSchema.safeParse(password);
      if (!parsed.success) {
        setFormError(parsed.error.issues[0]?.message ?? "密码格式不正确");
        return;
      }
    }
    setFormError(null);
    resetMutation.mutate(
      { id: teacher.id, request: password.length > 0 ? { password } : {} },
      {
        onSuccess: (data) => {
          onOneTime({
            title: `${teacher.loginName} 的新密码`,
            description:
              "新密码只显示这一次，请复制后线下告知对方。旧密码已立即失效。",
            value: data.password,
            copyLabel: "复制新密码",
          });
          onClose();
        },
      },
    );
  }

  const shownError =
    formError ??
    (resetMutation.error instanceof Error ? resetMutation.error.message : null);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>重置「{teacher.loginName}」的密码</DialogTitle>
          <DialogDescription>
            新密码需线下告知对方。可留空由系统自动生成 12 位随机密码（仅显示一次）。
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3.5" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="admin-reset-password"
              className="text-sm font-medium"
            >
              新密码（可选）
            </label>
            <Input
              id="admin-reset-password"
              type="text"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="留空自动生成（12 位，重置后显示一次）"
              autoComplete="off"
              aria-invalid={shownError != null}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>
          {shownError != null && (
            <p role="alert" className="text-sm text-destructive">
              {shownError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={onClose}
              disabled={resetMutation.isPending}
            >
              取消
            </Button>
            <Button
              type="submit"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
              disabled={resetMutation.isPending}
            >
              {resetMutation.isPending ? "正在重置…" : "重置密码"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmActionDialog({
  action,
  onClose,
  onDone,
}: {
  action: ConfirmAction;
  onClose: () => void;
  onDone: (notice: string) => void;
}) {
  const { kind, teacher } = action;
  const disableMutation = useDisableAdminTeacher();
  const enableMutation = useEnableAdminTeacher();
  const updateMutation = useUpdateAdminTeacher();

  const pending =
    disableMutation.isPending ||
    enableMutation.isPending ||
    updateMutation.isPending;
  const error =
    disableMutation.error ??
    enableMutation.error ??
    updateMutation.error ??
    null;

  const config = confirmCopy(kind, teacher);

  function handleConfirm() {
    if (kind === "disable") {
      disableMutation.mutate(teacher.id, {
        onSuccess: () => {
          onDone(`已停用「${teacher.loginName}」`);
          onClose();
        },
      });
    } else if (kind === "enable") {
      enableMutation.mutate(teacher.id, {
        onSuccess: () => {
          onDone(`已启用「${teacher.loginName}」`);
          onClose();
        },
      });
    } else {
      updateMutation.mutate(
        { id: teacher.id, request: { isAdmin: kind === "grant" } },
        {
          onSuccess: () => {
            onDone(
              kind === "grant"
                ? `已授予「${teacher.loginName}」管理员权限`
                : `已撤销「${teacher.loginName}」的管理员权限`,
            );
            onClose();
          },
        },
      );
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{config.title}</DialogTitle>
          <DialogDescription>{config.description}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error instanceof Error ? error.message : "操作失败，请稍后重试"}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={onClose}
            disabled={pending}
          >
            取消
          </Button>
          <Button
            type="button"
            variant={kind === "disable" ? "destructive" : "default"}
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            disabled={pending}
            onClick={handleConfirm}
          >
            {pending ? "正在处理…" : config.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function confirmCopy(
  kind: ConfirmAction["kind"],
  teacher: AdminTeacherSummary,
): { title: string; description: string; confirmLabel: string } {
  switch (kind) {
    case "disable":
      return {
        title: `停用「${teacher.loginName}」？`,
        description: `该老师的登录将立即失效；其名下 ${teacher.studentCount} 名学生不受影响，历史数据全部保留；可随时重新启用。`,
        confirmLabel: "确认停用",
      };
    case "enable":
      return {
        title: `启用「${teacher.loginName}」？`,
        description:
          "重新启用后该老师可立即用原登录名与密码登录，数据完整恢复。",
        confirmLabel: "确认启用",
      };
    case "grant":
      return {
        title: `授予「${teacher.loginName}」管理员权限？`,
        description:
          "对方将能进入管理端：管理教师账号（含停用老师、重置密码）与注册开关。请谨慎授予。",
        confirmLabel: "授予管理员",
      };
    case "revoke":
      return {
        title: `撤销「${teacher.loginName}」的管理员权限？`,
        description:
          "对方将无法再进入管理端（教师功能不受影响）。系统必须保留至少一位可用管理员。",
        confirmLabel: "撤销管理员",
      };
  }
}

export function OneTimeValueDialog({
  value,
  onClose,
}: {
  value: OneTimeValue;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);

  async function handleCopy() {
    const ok = await copyText(value.value);
    setCopied(ok ? "ok" : "fail");
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{value.title}</DialogTitle>
          <DialogDescription>{value.description}</DialogDescription>
        </DialogHeader>
        <p
          data-testid="one-time-password"
          className="rounded-lg border border-[var(--border-hairline)] bg-muted/60 px-4 py-3 text-center font-mono text-lg break-all select-all"
        >
          {value.value}
        </p>
        <p aria-live="polite" className="min-h-5 text-sm text-muted-foreground">
          {copied === "ok" && "已复制"}
          {copied === "fail" && "复制失败，请长按上方内容手动复制"}
        </p>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            onClick={() => void handleCopy()}
          >
            <Copy aria-hidden />
            {value.copyLabel}
          </Button>
          <Button
            type="button"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            onClick={onClose}
          >
            完成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
