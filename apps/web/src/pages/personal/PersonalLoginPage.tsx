import { teacherLoginNameSchema } from "@tutor/contract";
import { BookOpenCheck, Loader2, LogIn, TriangleAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthScreenError, AuthScreenLoading } from "@/features/auth/AuthScreen";
import { LoginShell } from "@/features/auth/LoginShell";
import { useLoginPersonal } from "@/features/auth/personal-auth";
import { useTeacherStatus } from "@/features/auth/teacher-auth";
import { ApiError } from "@/lib/api-response";
import { loginPathWithReturnTo, safeReturnTo } from "@/portals/registry";

const LOGIN_NAME_STORAGE_KEY = "tutor:personal-login-name";

function readRememberedLoginName(): string {
  try {
    return window.localStorage.getItem(LOGIN_NAME_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function PersonalLoginPage() {
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  const statusQuery = useTeacherStatus();
  const loginMutation = useLoginPersonal();
  const navigate = useNavigate();

  const [loginName, setLoginName] = useState(() => readRememberedLoginName());
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  if (statusQuery.isPending) {
    return (
      <LoginShell portal="personal">
        <AuthScreenLoading text="正在检查初始状态…" />
      </LoginShell>
    );
  }
  if (statusQuery.isError) {
    return (
      <LoginShell portal="personal">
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
        onSuccess: (_session, request, confirmation) => {
          try {
            window.localStorage.setItem(
              LOGIN_NAME_STORAGE_KEY,
              request.loginName,
            );
          } catch {
            // 忽略存储异常
          }
          confirmation.confirm(() =>
            navigate(safeReturnTo(returnTo, "personal"), { replace: true }),
          );
        },
      },
    );
  }

  const mismatch =
    loginMutation.error instanceof ApiError &&
    loginMutation.error.code === "ACCOUNT_KIND_MISMATCH";
  const shownError =
    formError ??
    (loginMutation.error instanceof Error ? loginMutation.error.message : null);

  return (
    <LoginShell portal="personal">
      <AuthCardShell
        icon={BookOpenCheck}
        title="个人学习登录"
        subtitle="一个账号同时拥有学习做题与题库管理两个视角"
        footer={
          <div className="space-y-1.5">
            <p>连续输错 5 次将临时锁定 10 分钟。</p>
            {statusQuery.data.personalRegistrationOpen ? (
              <p className="text-xs">
                没有账号？
                <Link
                  to={loginPathWithReturnTo("/p/register", returnTo)}
                  className="mx-1 font-medium text-primary underline-offset-4 hover:underline"
                >
                  用邀请码注册
                </Link>
              </p>
            ) : null}
          </div>
        }
      >
        <form
          noValidate
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="personal-login-name"
              className="text-sm font-medium"
            >
              登录名
            </label>
            <Input
              id="personal-login-name"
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
            <label
              htmlFor="personal-login-password"
              className="text-sm font-medium"
            >
              密码
            </label>
            <Input
              id="personal-login-password"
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
              <span>
                {shownError}
                {mismatch ? (
                  <>
                    {" "}
                    <Link
                      to={loginPathWithReturnTo("/t/login", returnTo)}
                      className="font-semibold underline underline-offset-4"
                    >
                      去教师登录
                    </Link>
                  </>
                ) : null}
              </span>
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

export default PersonalLoginPage;
