import { GraduationCap, Loader2, LogIn, TriangleAlert } from "lucide-react";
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
  const [teacherLoginName, setTeacherLoginName] = useState("");
  const [teacherRequiredFor, setTeacherRequiredFor] = useState<string | null>(null);
  const normalizedLoginName = loginName.trim();
  const needsTeacher = teacherRequiredFor === normalizedLoginName;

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
      { loginName: normalizedLoginName, password, ...(needsTeacher ? { teacherLoginName: teacherLoginName.trim() } : {}) },
      {
        onError: (error) => {
          if (error instanceof ApiError && error.code === "TEACHER_LOGIN_REQUIRED") setTeacherRequiredFor(normalizedLoginName);
        },
        onSuccess: (_data, _request, confirmation) =>
          confirmation.confirm(() =>
            navigate(safeReturnTo(returnTo, "student"), { replace: true }),
          ),
      },
    );
  }

  const errorMessage = loginMutation.isError && loginMutation.variables?.loginName === normalizedLoginName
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
        subtitle="输入老师给你的登录名和密码进入班级学习空间"
        footer="还没有账号？请联系任课老师开通，或直接使用老师发送的专属链接登录。"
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
              onChange={(event) => {
                const value = event.target.value;
                setLoginName(value);
                if (value.trim() !== normalizedLoginName) {
                  setTeacherRequiredFor(null);
                  setTeacherLoginName("");
                  if (loginMutation.isError) loginMutation.reset();
                }
              }}
              placeholder="如：张三"
              required
              maxLength={64}
              autoComplete="username"
              spellCheck={false}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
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
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
              aria-invalid={errorMessage != null}
            />
          </div>

          {needsTeacher && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="teacher-login-name" className="text-sm font-medium">任课老师的登录名</label>
              <Input id="teacher-login-name" value={teacherLoginName} required maxLength={64}
                onChange={(event) => setTeacherLoginName(event.target.value)} />
            </div>
          )}

          {errorMessage !== null ? (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3 py-2.5 text-sm text-[var(--status-danger-fg)]"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>{errorMessage}</span>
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
