import { useQueryClient } from "@tanstack/react-query";
import { teacherLoginNameSchema, teacherPasswordSchema } from "@tutor/contract";
import { Loader2, TriangleAlert, UserRoundPlus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthScreenError, AuthScreenLoading } from "@/features/auth/AuthScreen";
import { LoginShell } from "@/features/auth/LoginShell";
import {
  useRegisterTeacher,
  useTeacherStatus,
} from "@/features/auth/teacher-auth";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { loginPathWithReturnTo, safeReturnTo } from "@/portals/registry";

export function RegisterPage() {
  const { teacherLandingAfterAuth } = usePortalRuntime();
  const cache = useQueryClient();

  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  const statusQuery = useTeacherStatus();
  const registerMutation = useRegisterTeacher();
  const navigate = useNavigate();

  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  if (statusQuery.isPending) {
    return (
      <LoginShell portal="teacher">
        <AuthScreenLoading text="正在检查注册状态…" />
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
  if (!statusQuery.data.hasTeacher) {
    return (
      <Navigate to={loginPathWithReturnTo("/t/setup", returnTo)} replace />
    );
  }
  if (!statusQuery.data.registrationOpen) {
    return <RegistrationClosed />;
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
    setFormError(null);
    registerMutation.mutate(
      { loginName: parsedName.data, password },
      {
        onSuccess: async (teacher, _request, confirmation) => {
          const landing = await teacherLandingAfterAuth(
            teacher,
            cache,
            confirmation,
          );
          confirmation.confirm(() =>
            navigate(safeReturnTo(returnTo, "teacher", landing), {
              replace: true,
            }),
          );
        },
      },
    );
  }

  const serverError =
    registerMutation.error instanceof ApiError &&
    registerMutation.error.code === "TEACHER_NOT_EXISTS"
      ? null
      : registerMutation.error instanceof Error
        ? registerMutation.error.message
        : null;
  const shownError = formError ?? serverError;

  return (
    <LoginShell portal="teacher">
      <AuthCardShell
        icon={UserRoundPlus}
        title="注册教师账号"
        subtitle="创建独立的教学工作区，与其他老师的题库和学情数据互不干扰"
        footer={
          <span>
            已有账号？
            <Link
              to={loginPathWithReturnTo("/t/login", returnTo)}
              className="mx-1 font-medium text-primary underline-offset-4 hover:underline"
            >
              直接登录
            </Link>
          </span>
        }
      >
        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="register-login-name"
              className="text-sm font-medium"
            >
              登录名
            </label>
            <Input
              id="register-login-name"
              type="text"
              name="loginName"
              autoComplete="username"
              placeholder="2–32 个字符，可用中文、字母、数字"
              value={loginName}
              aria-invalid={shownError != null}
              onChange={(e) => setLoginName(e.target.value)}
              disabled={registerMutation.isPending}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="register-password" className="text-sm font-medium">
              密码
            </label>
            <Input
              id="register-password"
              type="password"
              name="password"
              autoComplete="new-password"
              placeholder="至少 8 个字符"
              value={password}
              aria-invalid={shownError != null}
              onChange={(e) => setPassword(e.target.value)}
              disabled={registerMutation.isPending}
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

          {registerMutation.error instanceof ApiError &&
          registerMutation.error.code === "TEACHER_NOT_EXISTS" ? (
            <p className="text-center text-sm text-muted-foreground">
              尚未创建首位教师，请先
              <Link
                to={loginPathWithReturnTo("/t/setup", returnTo)}
                className="mx-1 font-medium text-primary underline-offset-4 hover:underline"
              >
                完成初始化
              </Link>
            </p>
          ) : null}

          <Button
            type="submit"
            className="mt-1 h-11 w-full text-sm font-semibold"
            disabled={registerMutation.isPending}
          >
            {registerMutation.isPending ? (
              <>
                <Loader2 aria-hidden className="size-4 animate-spin" />
                正在注册…
              </>
            ) : (
              "注册并进入"
            )}
          </Button>
        </form>
      </AuthCardShell>
    </LoginShell>
  );
}

function RegistrationClosed() {
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  return (
    <LoginShell portal="teacher">
      <AuthCardShell
        icon={TriangleAlert}
        iconTone="warning"
        title="注册已关闭，请联系管理员"
        subtitle="本站当前未开放教师自助注册。如需开通账号，请联系系统管理员在「管理端 → 教师管理」中创建。"
      >
        <Button
          variant="outline"
          className="h-11 w-full text-sm font-medium"
          asChild
        >
          <Link to={loginPathWithReturnTo("/t/login", returnTo)}>返回登录</Link>
        </Button>
      </AuthCardShell>
    </LoginShell>
  );
}

export default RegisterPage;
