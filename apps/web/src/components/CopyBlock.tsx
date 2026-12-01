import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/copy";

/**
 * 复制反馈关联被复制内容，凭据更新后不会沿用旧配置的成功状态。
 * 教师 /t/connect 与学生 /s/settings/ai 共用（example=true 时按钮标注
 * 「复制示例」，明示片段含占位符、不可直接使用）。
 */
export function CopyBlock({
  label,
  text,
  ariaLabel,
  example = false,
}: {
  label: string;
  text: string;
  ariaLabel: string;
  example?: boolean;
}) {
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(
    null,
  );
  const copied = result?.text === text && result.ok;
  const failed = result?.text === text && !result.ok;

  async function handleCopy() {
    setResult({ text, ok: await copyText(text) });
  }

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-muted/35 px-4 py-2.5">
        <p className="text-xs font-medium text-foreground">{label}</p>
        <Button
          type="button"
          variant="outline"
          className="h-8 max-md:min-h-10 pointer-coarse:min-h-10 px-3 text-xs"
          aria-label={ariaLabel}
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <>
              <Check aria-hidden className="size-3.5 text-emerald-600" />
              已复制
            </>
          ) : (
            <>
              <Copy aria-hidden className="size-3.5" />
              {example ? "复制示例" : "复制"}
            </>
          )}
        </Button>
      </div>
      <pre className="overflow-x-auto bg-[var(--surface-sunken)]/50 p-4 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-foreground">
        {text}
      </pre>
      <p role="status" className="sr-only">
        {copied ? "已复制" : ""}
      </p>
      {failed && (
        <p role="alert" className="px-4 pb-3 text-xs text-destructive">
          复制失败，请选中内容手动复制。
        </p>
      )}
    </div>
  );
}
