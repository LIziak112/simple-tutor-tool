import { GraduationCap, Loader2, LogIn } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LoginShell } from "@/features/auth/LoginShell";
import { useLoginStudent, useStudentMe } from "@/features/auth/student-auth";
import { useStudentTheme } from "@/features/student/use-student-theme";
import { ApiError } from "@/lib/api-response";
import { safeReturnTo } from "@/portals/registry";

export default function StudentLoginPage() {
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  useStudentTheme();
  const meQuery = useStudentMe();
  const loginMutation = useLoginStudent();
  const navigate = useNavigate();
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");

  if (meQuery.isSuccess && (loginMutation.isIdle || loginMutation.isSuccess)) {
    return (
      <Navigate
        to={
          loginMutation.isSuccess
            ? safeReturnTo(returnTo, "student")
            : "/s/home"
        }
        replace
      />
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    loginMutation.mutate(
      { loginName: loginName.trim(), password },
      {
        onSuccess: (_data, _request, confirmation) =>
          confirmation.confirm(() =>
            navigate(safeReturnTo(returnTo, "student"), { replace: true }),
          ),
      },
    );
  }

  const errorMessage = loginMutation.isError
    ? loginMutation.error instanceof ApiError
      ? loginMutation.error.code === "INVALID_CREDENTIALS"
        ? "登录名或密码不正确，请检查后再试"
        : loginMutation.error.code === "LOCKED"
          ? "尝试次数过多，已暂时锁定，请约 10 分钟后再试或联系老师"
          : loginMutation.error.message
      : loginMutation.error instanceof Error
        ? loginMutation.error.message
        : "登录失败，请稍后重试"
    : null;

  return (
    <LoginShell portal="student">
      <AuthCardShell
        icon={GraduationCap}
        title="学生登录"
        subtitle="输入老师给你的登录名和密码"
        footer="还没有账号？请联系老师开通。"
      >
        <form className="flex flex-col gap-4" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="student-login-name" className="text-sm font-medium">
              登录名
            </label>
            <Input
              id="student-login-name"
              name="loginName"
              value={loginName}
              onChange={(e) => setLoginName(e.target.value)}
              placeholder="如：张三"
              required
              maxLength={32}
              autoComplete="username"
              spellCheck={false}
              className="min-h-11"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="student-password" className="text-sm font-medium">
              密码
            </label>
            <Input
              id="student-password"
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入密码"
              required
              maxLength={128}
              autoComplete="current-password"
              className="min-h-11"
              aria-invalid={errorMessage != null}
            />
          </div>

          {errorMessage !== null ? (
            <p role="alert" className="text-sm text-destructive">
              {errorMessage}
            </p>
          ) : null}

          <Button
            type="submit"
            className="min-h-12 w-full px-4 text-base"
            disabled={loginMutation.isPending}
          >
            {loginMutation.isPending ? (
              <>
                <Loader2 aria-hidden className="animate-spin" />
                正在登录…
              </>
            ) : (
              <>
                <LogIn aria-hidden />
                登录
              </>
            )}
          </Button>
        </form>
      </AuthCardShell>
    </LoginShell>
  );
}
