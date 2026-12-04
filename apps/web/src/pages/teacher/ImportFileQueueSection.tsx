import {
  CircleAlert,
  ClipboardPaste,
  FileUp,
  FolderUp,
  Plus,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ImportCompanionMediaCard } from "@/features/content/ImportTargetOptionsSection";
import {
  createPastedPickedFile,
  DEFAULT_FILENAME,
  formatSizeKb,
  nextPasteFilename,
  type PickedFile,
  SUPPORTS_DIRECTORY_PICKER,
  upsertPickedFileByPath,
} from "./import-file-intake";
import type { UseCompanionImages } from "./use-companion-images";

export interface ImportFileQueueSectionProps {
  readonly pickedFiles: readonly PickedFile[];
  readonly pickNotice: string | null;
  readonly precheckError: string | null;
  readonly companion: UseCompanionImages;
  readonly uploadDone: number;
  readonly uploadTotal: number;
  readonly onIngestFiles: (files: readonly File[]) => Promise<void>;
  readonly onClearAll: () => void;
  readonly onAddPastedEntry: (nextFiles: PickedFile[]) => void;
  readonly onRenameFile: (id: string, name: string) => void;
  readonly onRemoveFile: (id: string) => void;
}

export function ImportFileQueueSection({
  pickedFiles,
  pickNotice,
  precheckError,
  companion,
  uploadDone,
  uploadTotal,
  onIngestFiles,
  onClearAll,
  onAddPastedEntry,
  onRenameFile,
  onRemoveFile,
}: ImportFileQueueSectionProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastedText, setPastedText] = useState("");
  const [pastedName, setPastedName] = useState(DEFAULT_FILENAME);

  async function handleFiles(event: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    await onIngestFiles(picked);
  }

  function togglePaste(): void {
    if (!pasteOpen) setPastedName(nextPasteFilename(pickedFiles));
    setPasteOpen(!pasteOpen);
  }

  function handleAddPasted(): void {
    if (pastedText.trim().length === 0) return;
    const entry = createPastedPickedFile(pastedName, pastedText);
    const next = upsertPickedFileByPath(pickedFiles, entry);
    onAddPastedEntry(next);
    setPastedText("");
    setPastedName(nextPasteFilename(next));
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-foreground">待导入清单</span>
        {pickedFiles.length > 0 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            共 {pickedFiles.length} 条
            <button
              type="button"
              className="ml-2 rounded px-1 text-destructive underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onClearAll}
            >
              清空清单
            </button>
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".md,.markdown,text/markdown,image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif"
          onChange={(event) => void handleFiles(event)}
          className="hidden"
          tabIndex={-1}
          aria-hidden
        />
        <Button
          type="button"
          variant="outline"
          className="min-h-10 px-4 pointer-coarse:min-h-11"
          onClick={() => fileInputRef.current?.click()}
        >
          <FileUp aria-hidden />
          选择 md / 图片文件
        </Button>
        {SUPPORTS_DIRECTORY_PICKER ? (
          <>
            <input
              ref={dirInputRef}
              type="file"
              multiple
              onChange={(event) => void handleFiles(event)}
              className="hidden"
              tabIndex={-1}
              aria-hidden
            />
            <Button
              type="button"
              variant="outline"
              className="min-h-10 px-4 pointer-coarse:min-h-11"
              onClick={() => {
                const input = dirInputRef.current;
                if (input !== null) {
                  input.setAttribute("webkitdirectory", "");
                  input.setAttribute("directory", "");
                  input.click();
                }
              }}
            >
              <FolderUp aria-hidden />
              选择文件夹
            </Button>
          </>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className="min-h-10 px-4 pointer-coarse:min-h-11"
          aria-expanded={pasteOpen}
          aria-controls="import-paste-area"
          onClick={togglePaste}
        >
          <ClipboardPaste aria-hidden />
          粘贴内容
        </Button>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        可把 .md 与其引用的图片（或整个文件夹）一起选择、拖入本区域：系统只会自动上传文档引用到的图片，并把引用替换为服务器路径；其余所选文件不会被上传。
      </p>

      {pickNotice !== null ? (
        <p
          role="status"
          className="rounded-lg bg-muted/45 px-3 py-1.5 text-xs leading-relaxed text-muted-foreground"
        >
          {pickNotice}
        </p>
      ) : null}

      {pasteOpen ? (
        <div
          id="import-paste-area"
          className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-muted/25 p-3.5"
        >
          <textarea
            id="import-markdown"
            aria-label="文档内容"
            value={pastedText}
            onChange={(e) => setPastedText(e.target.value)}
            spellCheck={false}
            placeholder={
              "粘贴 Markdown 原文…\n\nv2 文档以元数据头开头：\n---\nkind: practice\nunit: 练习四\nlecture: 第4讲 有理数   # 配套讲义名，可选\n---"
            }
            className="min-h-40 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-[13px] leading-6 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex w-64 flex-col gap-1.5">
              <label htmlFor="import-filename" className="text-sm font-medium">
                文件名（粘贴内容用）
              </label>
              <Input
                id="import-filename"
                value={pastedName}
                onChange={(e) => setPastedName(e.target.value)}
                placeholder="练习四.md"
                className="min-h-10 pointer-coarse:min-h-11"
              />
            </div>
            <Button
              type="button"
              variant="outline"
              className="min-h-10 px-4 pointer-coarse:min-h-11"
              disabled={pastedText.trim().length === 0}
              onClick={handleAddPasted}
            >
              <Plus aria-hidden />
              加入清单
            </Button>
          </div>
        </div>
      ) : null}

      {pickedFiles.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-muted/20 px-4 py-8 text-center text-sm text-muted-foreground">
          清单为空：选择 md / 图片文件、整个文件夹，或用「粘贴内容」把文字加入清单。
        </p>
      ) : (
        <ul
          aria-label="待导入清单"
          className="flex flex-col divide-y divide-border/70 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/35"
        >
          {pickedFiles.map((file) => (
            <li
              key={file.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2"
            >
              <Input
                aria-label={`重命名 ${file.path}`}
                value={file.name}
                onChange={(e) => onRenameFile(file.id, e.target.value)}
                className="min-h-9 w-56 bg-card text-sm pointer-coarse:min-h-11"
              />
              {file.path !== file.name ? (
                <span
                  className="min-w-0 max-w-64 truncate font-mono text-xs text-muted-foreground"
                  title={file.path}
                >
                  {file.path}
                </span>
              ) : null}
              {file.source === "paste" ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  粘贴
                </span>
              ) : null}
              <span className="ml-auto whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                {formatSizeKb(file.bytes)}
              </span>
              <button
                type="button"
                aria-label={`移除 ${file.path}`}
                onClick={() => onRemoveFile(file.id)}
                className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11"
              >
                <X aria-hidden className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <ImportCompanionMediaCard
        companion={companion}
        uploadDone={uploadDone}
        uploadTotal={uploadTotal}
      />

      {precheckError !== null ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {precheckError}
        </p>
      ) : null}
    </div>
  );
}
