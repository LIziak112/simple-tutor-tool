import { Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

/** 登录页和各门户守卫共用的等待、失败状态（v11 沉稳纸墨面板形态）。 */
export function AuthScreenLoading({ text }: { text: string }) {
  return (
    <div
      aria-live="polite"
      className="mx-auto flex min-h-[476px] w-full max-w-[420px] flex-col items-center justify-center gap-3 rounded-[14px] border border-[var(--border-hairline)] bg-card px-6 py-12 text-center shadow-[var(--card-shadow)] sm:min-h-[452px]"
    >
      <Loader2
        aria-hidden
        className="size-5 animate-spin text-muted-foreground"
      />
      <p className="text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

export function AuthScreenError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="mx-auto flex w-full max-w-[420px] flex-col items-center justify-center gap-3 rounded-[14px] border border-[var(--status-danger-border)] bg-card px-6 py-10 text-center shadow-[var(--frame-shadow)]"
    >
      <span
        aria-hidden
        className="flex size-10 items-center justify-center rounded-xl bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]"
      >
        <TriangleAlert className="size-5" />
      </span>
      <p className="text-sm font-semibold text-foreground">无法完成请求</p>
      <p className="max-w-sm text-xs leading-relaxed break-all text-muted-foreground">
        {message}
      </p>
      <Button
        variant="outline"
        className="mt-1 h-10 max-md:min-h-11 pointer-coarse:min-h-11 px-6"
        onClick={onRetry}
      >
        重试
      </Button>
    </div>
  );
}
