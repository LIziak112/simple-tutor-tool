import { Compass } from "lucide-react";
import { Link } from "react-router";
import { AuthCardShell } from "@/components/patterns/AuthCardShell";
import { Button } from "@/components/ui/button";

/** 兜底 404 页：生产环境由 server 的 SPA 回退进入前端路由 */
export function NotFoundPage() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12 text-foreground">
      <AuthCardShell
        icon={Compass}
        iconTone="warning"
        title="页面不存在"
        subtitle="地址可能已失效或输入有误。"
      >
        <Button asChild className="min-h-11 w-full">
          <Link to="/">返回首页</Link>
        </Button>
      </AuthCardShell>
    </main>
  );
}
