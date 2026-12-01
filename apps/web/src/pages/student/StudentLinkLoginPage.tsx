import { ArrowRight, Link2Off } from "lucide-react";
import { Link, Navigate, useParams } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";
import { AuthScreenError, AuthScreenLoading } from "@/features/auth/AuthScreen";
import { LoginShell } from "@/features/auth/LoginShell";
import { useStudentLinkEntry } from "@/features/auth/use-student-link-entry";
import { useStudentTheme } from "@/features/student/use-student-theme";
import { ApiError } from "@/lib/api-response";

export default function StudentLinkLoginPage() {
  useStudentTheme();
  const { token = "" } = useParams<{ token: string }>();
  const linkLogin = useStudentLinkEntry(token);

  if (linkLogin.isPending) {
    return (
      <LoginShell portal="student">
        <AuthScreenLoading text="正在通过专属链接登录…" />
      </LoginShell>
    );
  }

  if (linkLogin.isError) {
    const err = linkLogin.error;
    const isLinkInvalid =
      err instanceof ApiError &&
      (err.code === "LINK_INVALID" || err.code === "UNAUTHORIZED");
    if (isLinkInvalid) {
      return (
        <LoginShell portal="student">
          <AuthCardShell
            icon={Link2Off}
            iconTone="warning"
            title="链接已失效"
            subtitle="这条专属链接不存在或已被重置。请联系老师重新发送链接，或改用登录名和密码登录。"
          >
            <Button asChild className="h-11 w-full text-sm font-semibold">
              <Link to="/s/login">
                去密码登录
                <ArrowRight aria-hidden className="size-4" />
              </Link>
            </Button>
          </AuthCardShell>
        </LoginShell>
      );
    }
    return (
      <LoginShell portal="student">
        <AuthScreenError
          message={err instanceof Error ? err.message : "网络异常，请稍后重试"}
          onRetry={linkLogin.retry}
        />
      </LoginShell>
    );
  }

  return <Navigate to="/s/home" replace />;
}
