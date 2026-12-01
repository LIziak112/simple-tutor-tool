import { teacherLoginNameSchema, teacherPasswordSchema } from "@tutor/contract";
import { Loader2, LockKeyhole, TriangleAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthScreenError, AuthScreenLoading } from "@/features/auth/AuthScreen";
import { LoginShell } from "@/features/auth/LoginShell";
import {
  useSetupTeacher,
  useTeacherStatus,
} from "@/features/auth/teacher-auth";
import { ApiError } from "@/lib/api-response";
import { loginPathWithReturnTo, safeReturnTo } from "@/portals/registry";

export function SetupPage() {
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  const statusQuery = useTeacherStatus();
  const setupMutation = useSetupTeacher();
  const navigate = useNavigate();

  const [loginName, setLoginName] = useState("teacher");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  if (statusQuery.isPending) {
    return (
      <LoginShell portal="teacher">
        <AuthScreenLoading text="正在检查初始状态…" />
      </LoginShell>
    );
  }
  if (statusQuery.isError) {
    return (
      <LoginShell portal="teacher">
        <AuthScreenError
          message={
            statusQuery.error instanceof Error
              ? statusQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void statusQuery.refetch()}
        />
      </LoginShell>
    );
  }
  if (
    statusQuery.data.hasTeacher &&
    !setupMutation.isPending &&
    !setupMutation.isSuccess
  ) {
    return (
      <Navigate to={loginPathWithReturnTo("/t/login", returnTo)} replace />
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsedName = teacherLoginNameSchema.safeParse(loginName);
    if (!parsedName.success) {
      setFormError(parsedName.error.issues[0]?.message ?? "登录名格式不正确");
      return;
    }
    const parsedPassword = teacherPasswordSchema.safeParse(password);
    if (!parsedPassword.success) {
      setFormError(parsedPassword.error.issues[0]?.message ?? "密码格式不正确");
      return;
    }
    if (password !== confirmPassword) {
      setFormError("两次输入的密码不一致");
      return;
    }
    setFormError(null);
    setupMutation.mutate(
      { loginName: parsedName.data, password },
      {
        onSuccess: (_data, _request, confirmation) =>
          confirmation.confirm(() =>
            navigate(safeReturnTo(returnTo, "teacher"), { replace: true }),
          ),
      },
    );
  }

  const serverError =
    setupMutation.error instanceof ApiError
      ? setupMutation.error.message
      : setupMutation.error instanceof Error
        ? setupMutation.error.message
        : null;
  const shownError = formError ?? serverError;

  return (
    <LoginShell portal="teacher">
      <AuthCardShell
        icon={LockKeyhole}
        title="初始化教师账号"
        subtitle="首次启动，请创建首位教师暨系统管理员账号"
        footer="密码加密保存在本机数据库中，请妥善保管；如遗忘可通过本地运维面板重置。"
      >
        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="setup-login-name" className="text-sm font-medium">
              登录名
            </label>
            <Input
              id="setup-login-name"
              type="text"
              name="loginName"
              autoComplete="username"
              placeholder="默认 teacher，可修改"
              value={loginName}
              aria-invalid={shownError != null}
              onChange={(e) => setLoginName(e.target.value)}
              disabled={setupMutation.isPending}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
            <p className="text-xs leading-relaxed text-muted-foreground">
              2–32 个字符，可用中文、字母、数字、下划线或连字符；创建后自动获得系统管理员权限。
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="setup-password" className="text-sm font-medium">
              密码
            </label>
            <Input
              id="setup-password"
              type="password"
              name="password"
              autoComplete="new-password"
              placeholder="至少 8 个字符"
              value={password}
              aria-invalid={shownError != null}
              onChange={(e) => setPassword(e.target.value)}
              disabled={setupMutation.isPending}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="setup-confirm" className="text-sm font-medium">
              确认密码
            </label>
            <Input
              id="setup-confirm"
              type="password"
              name="confirm-password"
              autoComplete="new-password"
              placeholder="再输入一次"
              value={confirmPassword}
              aria-invalid={shownError != null}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={setupMutation.isPending}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>

          {shownError != null ? (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3 py-2.5 text-sm text-[var(--status-danger-fg)]"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>{shownError}</span>
            </p>
          ) : null}

          <Button
            type="submit"
            className="mt-1 h-11 w-full text-sm font-semibold"
            disabled={setupMutation.isPending}
          >
            {setupMutation.isPending ? (
              <>
                <Loader2 aria-hidden className="size-4 animate-spin" />
                正在创建…
              </>
            ) : (
              "创建账号并进入"
            )}
          </Button>

          {setupMutation.error instanceof ApiError &&
          setupMutation.error.code === "TEACHER_EXISTS" ? (
            <p className="text-center text-sm text-muted-foreground">
              教师已设置，可
              <Link
                to={loginPathWithReturnTo("/t/login", returnTo)}
                className="mx-1 font-medium text-primary underline-offset-4 hover:underline"
              >
                直接登录
              </Link>
            </p>
          ) : null}
        </form>
      </AuthCardShell>
    </LoginShell>
  );
}

export { AuthScreenError, AuthScreenLoading } from "@/features/auth/AuthScreen";

export default SetupPage;
