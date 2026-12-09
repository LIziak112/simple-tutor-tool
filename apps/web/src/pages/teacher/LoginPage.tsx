import { useQueryClient } from "@tanstack/react-query";
import { teacherLoginNameSchema } from "@tutor/contract";
import {
  Loader2,
  LogIn,
  Presentation,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthScreenError } from "@/features/auth/AuthScreen";
import { LoginShell } from "@/features/auth/LoginShell";
import {
  useLoginTeacher,
  useTeacherStatus,
} from "@/features/auth/teacher-auth";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { loginPathWithReturnTo, safeReturnTo } from "@/portals/registry";

const LOGIN_NAME_STORAGE_KEY = "tutor:teacher-login-name";

function readRememberedLoginName(): string {
  try {
    return window.localStorage.getItem(LOGIN_NAME_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function LoginPage() {
  const { teacherLandingAfterAuth } = usePortalRuntime();
  const cache = useQueryClient();

  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  const isAdminPortal = safeReturnTo(returnTo, "admin", "") !== "";
  const portal = isAdminPortal ? "admin" : "teacher";
  const statusQuery = useTeacherStatus();
  const loginMutation = useLoginTeacher();
  const navigate = useNavigate();

  const [loginName, setLoginName] = useState(() => readRememberedLoginName());
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  if (statusQuery.isError) {
    return (
      <LoginShell portal={portal}>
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
  if (statusQuery.data && !statusQuery.data.hasTeacher) {
    return (
      <Navigate to={loginPathWithReturnTo("/t/setup", returnTo)} replace />
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsedName = teacherLoginNameSchema.safeParse(loginName);
    if (!parsedName.success) {
      setFormError(parsedName.error.issues[0]?.message ?? "登录名格式不正确");
      return;
    }
    if (password.length === 0) {
      setFormError("请输入密码");
      return;
    }
    setFormError(null);
    loginMutation.mutate(
      { loginName: parsedName.data, password },
      {
        onSuccess: async (teacher, request, confirmation) => {
          try {
            window.localStorage.setItem(
              LOGIN_NAME_STORAGE_KEY,
              request.loginName,
            );
          } catch {
            // 忽略存储受限异常
          }
          if (teacher.accountKind === "personal") {
            confirmation.confirm(() =>
              navigate(safeReturnTo(returnTo, "personal"), { replace: true }),
            );
            return;
          }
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

  function serverErrorMessage(err: unknown): string | null {
    if (err instanceof ApiError) {
      return err.message;
    }
    if (err instanceof Error) {
      return err.message;
    }
    return null;
  }
  const shownError = formError ?? serverErrorMessage(loginMutation.error);

  return (
    <LoginShell portal={portal}>
      <AuthCardShell
        icon={isAdminPortal ? ShieldCheck : Presentation}
        title={isAdminPortal ? "管理端登录" : "教师登录"}
        subtitle={
          isAdminPortal
            ? "使用具备系统管理权限的教师账号登录"
            : "输入登录名与密码进入辅导与教研工作台"
        }
        footer={
          isAdminPortal ? (
            <>
              <p>连续输错 5 次将临时锁定 10 分钟。</p>
              <p>仅限系统管理员访问账号与全局配置。</p>
            </>
          ) : (
            <>
              <p>连续输错 5 次将临时锁定 10 分钟。</p>
              {statusQuery.data?.registrationOpen ? (
                <p>
                  没有账号？
                  <Link
                    to={loginPathWithReturnTo("/t/register", returnTo)}
                    className="mx-1 font-medium text-primary underline-offset-4 hover:underline"
                  >
                    注册
                  </Link>
                </p>
              ) : null}
            </>
          )
        }
      >
        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex flex-col gap-[clamp(0.75rem,1.6dvh,1rem)]"
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="login-name" className="text-sm font-medium">
              登录名
            </label>
            <Input
              id="login-name"
              type="text"
              name="loginName"
              autoComplete="username"
              placeholder="请输入登录名"
              value={loginName}
              aria-invalid={shownError != null}
              onChange={(e) => setLoginName(e.target.value)}
              disabled={loginMutation.isPending}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="login-password" className="text-sm font-medium">
              密码
            </label>
            <Input
              id="login-password"
              type="password"
              name="password"
              autoComplete="current-password"
              placeholder="请输入密码"
              value={password}
              aria-invalid={shownError != null}
              onChange={(e) => setPassword(e.target.value)}
              disabled={loginMutation.isPending}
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
            className="mt-1 h-11 w-full px-4 text-sm font-semibold"
            disabled={loginMutation.isPending}
          >
            {loginMutation.isPending ? (
              <>
                <Loader2 aria-hidden className="size-4 animate-spin" />
                正在登录…
              </>
            ) : (
              <>
                <LogIn aria-hidden className="size-4" />
                登录
              </>
            )}
          </Button>
        </form>
      </AuthCardShell>
    </LoginShell>
  );
}

export default LoginPage;
