import { Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { copyText, UI_COPY } from "@/lib/copy";

export interface OneTimeValue {
  title: string;
  description: string;
  value: string;
  copyLabel: string;
}

export function OneTimeValueDialog({
  value,
  onClose,
}: {
  value: OneTimeValue;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);

  async function handleCopy() {
    const ok = await copyText(value.value);
    setCopied(ok ? "ok" : "fail");
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{value.title}</DialogTitle>
          <DialogDescription>{value.description}</DialogDescription>
        </DialogHeader>
        <p
          data-testid="one-time-password"
          className="rounded-lg border border-[var(--border-hairline)] bg-muted/60 px-4 py-3 text-center font-mono text-lg break-all select-all"
        >
          {value.value}
        </p>
        <p aria-live="polite" className="min-h-5 text-sm text-muted-foreground">
          {copied === "ok" && UI_COPY.oneTimeDialog.copiedSuccess}
          {copied === "fail" && UI_COPY.oneTimeDialog.copiedFallback}
        </p>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            onClick={() => void handleCopy()}
          >
            <Copy aria-hidden />
            {value.copyLabel}
          </Button>
          <Button
            type="button"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            onClick={onClose}
          >
            {UI_COPY.oneTimeDialog.doneAction}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
