import type { AttemptContextMaterial } from "@tutor/contract";
import { slotNumberedContentOf } from "@tutor/md-dsl";
import { FileText } from "lucide-react";
import { memo } from "react";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";

function slotMarkedContentOf(material: AttemptContextMaterial): string {
  return slotNumberedContentOf(material.contentMd, material.slots);
}

/**
 * 材料条目的版本感知键（QM-15 细项 4）：同材料不同历史版本同时选入时分别保留。
 */
export function materialVersionKey(material: {
  id: string;
  sourceVersion: number;
}): string {
  return `${material.id}|${material.sourceVersion}`;
}

/**
 * 同 id 多版本才有的版本徽标文案（QM-15 细项 4）：单版本材料不带徽标。
 */
export function materialVersionNotesOf(
  materials: readonly { readonly id: string; readonly sourceVersion: number }[],
): Map<string, string> {
  const countById = new Map<string, number>();
  for (const material of materials) {
    countById.set(material.id, (countById.get(material.id) ?? 0) + 1);
  }
  const notes = new Map<string, string>();
  for (const material of materials) {
    if ((countById.get(material.id) ?? 0) > 1) {
      notes.set(
        materialVersionKey(material),
        `历史版本 ${material.sourceVersion}`,
      );
    }
  }
  return notes;
}

/**
 * 共享材料面板（只读冻结材料实例 + 槽位编号呈现）。
 */
export const MaterialPanel = memo(function MaterialPanel({
  material,
  variant = "block",
  versionNote,
}: {
  material: AttemptContextMaterial;
  variant?: "block" | "compact";
  versionNote?: string | undefined;
}) {
  const title = material.title?.trim();
  return (
    <section
      data-slot="material-panel"
      data-material-id={material.id}
      aria-label={title && title.length > 0 ? `共享材料：${title}` : "共享材料"}
      className={
        variant === "compact"
          ? "flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 text-card-foreground shadow-[var(--card-shadow)] isolate"
          : "flex min-w-0 flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-card-foreground shadow-[var(--card-shadow)] sm:p-5 isolate"
      }
    >
      <p className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2.5 text-xs font-semibold text-foreground">
        <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span>{title && title.length > 0 ? title : "材料"}</span>
        {versionNote !== undefined && (
          <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
            {versionNote}
          </span>
        )}
      </p>
      <div className="material-reading min-w-0 text-base leading-[1.75]">
        <RichMarkdown source={slotMarkedContentOf(material)} />
      </div>
    </section>
  );
});
