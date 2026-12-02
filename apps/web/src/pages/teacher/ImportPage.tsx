import {
  precheckBatchLimits,
  renamedPath,
} from "@/pages/teacher/import-file-limits";

export {
  precheckBatchLimits,
  renamedPath,
} from "@/pages/teacher/import-file-limits";

import {
  DEFAULT_FILENAME,
  formatSizeKb,
  nextPasteFilename,
} from "@/pages/teacher/import-file-labels";

export { DEFAULT_FILENAME } from "@/pages/teacher/import-file-labels";

import { useQueryClient } from "@tanstack/react-query";
import { IMPORT_MAX_FILES_PER_BATCH } from "@tutor/contract";
import {
  CircleAlert,
  ClipboardPaste,
  FileUp,
  FolderUp,
  Plus,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AiPromptPanel } from "@/features/content/AiPromptPanel";
import {
  ImportCompanionMediaCard,
  ImportCreateFolderDialog,
  ImportTargetOptionsSection,
} from "@/features/content/ImportTargetOptionsSection";
import {
  useCourseDetail,
  useTeacherCourses,
} from "@/features/courses/course-queries";
import { useLibraryFolders } from "@/features/library/library-queries";
import { extractImageRefs } from "@/features/markdown/image-refs";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { randomUuid } from "@/lib/uuid";
import { BatchImportPreview } from "./BatchImportPreview";
import { rewriteImageSrcs } from "./companion-media";
import { filesFromDataTransfer } from "./dropped-files";
import { SingleImportPreview } from "./SingleImportPreview";
import { useCompanionImages } from "./use-companion-images";

export interface PickedFile {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly markdown: string;
  readonly imageRefs: readonly string[];
  readonly bytes: number;
  readonly source: "file" | "paste";
}

export interface ImportOptions {
  readonly folderId: string | null;
  readonly addToCourse:
    | {
        courseId: string;
        visible: boolean;
        parentId?: string | null;
        folderPath?: string[];
      }
    | undefined;
  readonly courseAutoSubdir?: boolean;
}

export interface ImportMediaSummary {
  readonly mdCount: number;
  readonly imageCount: number;
  readonly uploadedCount: number;
  readonly failed: ReadonlyArray<{
    readonly name: string;
    readonly reason: string;
  }>;
  readonly unresolvedCount: number;
}

export interface ReadPickedResult {
  readonly entries: readonly PickedFile[];
  readonly images: readonly File[];
  readonly skipped: ReadonlyArray<{
    readonly name: string;
    readonly reason: string;
  }>;
}

const IMAGE_FILE_PATTERN = /\.(png|jpe?g|webp|gif)$/i;

export async function readPickedFiles(
  files: readonly File[],
): Promise<ReadPickedResult> {
  const entries: PickedFile[] = [];
  const images: File[] = [];
  const skipped: ReadPickedResult["skipped"][number][] = [];
  for (const file of files) {
    if (/\.(md|markdown)$/i.test(file.name)) {
      try {
        const markdown = await file.text();
        const relative = (file as File & { webkitRelativePath?: string })
          .webkitRelativePath;
        const path =
          relative !== undefined && relative.length > 0 ? relative : file.name;
        entries.push({
          id: randomUuid(),
          path,
          name: file.name,
          markdown,
          imageRefs: extractImageRefs([markdown]),
          bytes: new TextEncoder().encode(markdown).length,
          source: "file",
        });
      } catch {
        skipped.push({
          name: file.name,
          reason: "读取失败（可能被其他程序占用）",
        });
      }
      continue;
    }
    if (IMAGE_FILE_PATTERN.test(file.name)) {
      images.push(file);
      continue;
    }
    skipped.push({ name: file.name, reason: "非 .md 或图片文件" });
  }
  return { entries, images, skipped };
}

export const SUPPORTS_DIRECTORY_PICKER =
  typeof window !== "undefined" &&
  typeof HTMLInputElement !== "undefined" &&
  "webkitdirectory" in HTMLInputElement.prototype;

function upsertByPath(
  list: readonly PickedFile[],
  entry: PickedFile,
): PickedFile[] {
  const index = list.findIndex((file) => file.path === entry.path);
  if (index === -1) return [...list, entry];
  return list.map((file, i) => (i === index ? entry : file));
}

type Stage = "select" | "single" | "batch";

interface SingleInput {
  readonly markdown: string;
  readonly filename: string;
  readonly path: string;
}

export function ImportPage() {
  const { createLibraryFolderApi } = usePortalClients();
  const routes = usePortalRoutes();

  const [initialParams] = useSearchParams();
  const [courseParentId, setCourseParentId] = useState(
    initialParams.get("parentId") ?? "",
  );
  const [courseAutoSubdir, setCourseAutoSubdir] = useState(false);
  const [stage, setStage] = useState<Stage>("select");
  const [pickedFiles, setPickedFiles] = useState<PickedFile[]>([]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastedText, setPastedText] = useState("");
  const [pastedName, setPastedName] = useState(DEFAULT_FILENAME);
  const [singleInput, setSingleInput] = useState<SingleInput | null>(null);
  const [pickNotice, setPickNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const companion = useCompanionImages(pickedFiles);

  const [folderSelection, setFolderSelection] = useState<string>("none");
  const [autoSubdir, setAutoSubdir] = useState(false);
  const [addToCourseOn, setAddToCourseOn] = useState(
    initialParams.has("courseId"),
  );
  const [courseSelection, setCourseSelection] = useState<string>(
    initialParams.get("courseId") ?? "",
  );
  const targetCourse = useCourseDetail(courseSelection);
  const [courseVisible, setCourseVisible] = useState(true);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const folderNameRef = useRef<HTMLInputElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [createFolderError, setCreateFolderError] = useState<string | null>(
    null,
  );
  const [creatingFolder, setCreatingFolder] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const folders = useLibraryFolders();
  const coursesQuery = useTeacherCourses(false);
  const queryClient = useQueryClient();
  const courseOptions = (coursesQuery.data?.courses ?? []).map((course) => ({
    id: course.id,
    title: course.name,
  }));

  const options: ImportOptions = {
    folderId: folderSelection === "none" ? null : (folderSelection as string),
    courseAutoSubdir,
    addToCourse:
      addToCourseOn && courseSelection !== ""
        ? {
            courseId: courseSelection,
            visible: courseVisible,
            parentId: courseParentId || null,
          }
        : undefined,
  };

  const precheckError = useMemo(
    () => precheckBatchLimits(pickedFiles),
    [pickedFiles],
  );

  const rewriteMap = companion.rewriteMap;
  useEffect(() => {
    if (rewriteMap.size === 0) return;
    setPickedFiles((prev) => {
      let changed = false;
      const next = prev.map((file) => {
        const markdown = rewriteImageSrcs(file.markdown, rewriteMap);
        if (markdown === file.markdown) return file;
        changed = true;
        return {
          ...file,
          markdown,
          bytes: new TextEncoder().encode(markdown).length,
        };
      });
      return changed ? next : prev;
    });
  }, [rewriteMap]);

  async function ingestFiles(picked: readonly File[]): Promise<void> {
    if (picked.length === 0) return;
    const {
      entries: incoming,
      images,
      skipped,
    } = await readPickedFiles(picked);
    if (incoming.length === 0 && images.length === 0 && skipped.length === 0) {
      return;
    }
    const existingPaths = new Set(pickedFiles.map((file) => file.path));
    const replacedCount = incoming.filter((file) =>
      existingPaths.has(file.path),
    ).length;
    if (incoming.length > 0) {
      setPickedFiles((prev) => incoming.reduce(upsertByPath, prev));
    }
    if (images.length > 0) {
      companion.registerImages(images);
    }
    const parts: string[] = [];
    if (incoming.length > 0) {
      parts.push(
        replacedCount > 0
          ? `加入 ${incoming.length - replacedCount} 条，更新同名 ${replacedCount} 条（已用所选文件的内容）`
          : `已加入 ${incoming.length} 条`,
      );
    }
    if (images.length > 0) {
      parts.push(`收到图片 ${images.length} 个（只上传文档引用到的）`);
    }
    if (skipped.length > 0) {
      parts.push(
        `忽略 ${skipped.length} 个：${skipped
          .map((item) => `${item.name}（${item.reason}）`)
          .join("、")}`,
      );
    }
    setPickNotice(parts.join("；"));
  }

  async function handleFiles(event: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    await ingestFiles(picked);
  }

  async function handleDrop(event: React.DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragOver(false);
    await ingestFiles(await filesFromDataTransfer(event.dataTransfer));
  }

  function handleDragOver(event: React.DragEvent<HTMLElement>): void {
    event.preventDefault();
    setDragOver(true);
  }

  function handleDragLeave(event: React.DragEvent<HTMLElement>): void {
    event.preventDefault();
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) {
      return;
    }
    setDragOver(false);
  }

  function togglePaste(): void {
    if (!pasteOpen) {
      setPastedName(nextPasteFilename(pickedFiles));
    }
    setPasteOpen(!pasteOpen);
  }

  function handleAddPasted(): void {
    if (pastedText.trim().length === 0) return;
    const name =
      pastedName.trim().length > 0 ? pastedName.trim() : DEFAULT_FILENAME;
    const entry: PickedFile = {
      id: randomUuid(),
      path: name,
      name,
      markdown: pastedText,
      imageRefs: extractImageRefs([pastedText]),
      bytes: new TextEncoder().encode(pastedText).length,
      source: "paste",
    };
    const next = upsertByPath(pickedFiles, entry);
    setPickedFiles(next);
    setPastedText("");
    setPastedName(nextPasteFilename(next));
  }

  function handleRename(id: string, name: string): void {
    setPickedFiles((prev) => {
      const current = prev.find((file) => file.id === id);
      if (current === undefined) return prev;
      const renamed: PickedFile = {
        ...current,
        name,
        path: renamedPath(current.path, name),
      };
      return prev
        .filter((file) => file.id === id || file.path !== renamed.path)
        .map((file) => (file.id === id ? renamed : file));
    });
  }

  function handleRemove(id: string): void {
    setPickedFiles((prev) => prev.filter((file) => file.id !== id));
  }

  function handlePreviewClick(): void {
    if (pickedFiles.length === 0 || precheckError !== null) return;
    if (pickedFiles.length === 1) {
      const file = pickedFiles[0];
      if (file === undefined) return;
      setSingleInput({
        markdown: file.markdown,
        filename: file.name,
        path: file.source === "file" ? file.path : "",
      });
      setStage("single");
    } else {
      setStage("batch");
    }
  }

  async function handleCreateFolder(): Promise<void> {
    const name = newFolderName.trim();
    if (name.length === 0) return;
    setCreatingFolder(true);
    setCreateFolderError(null);
    try {
      const folder = await createLibraryFolderApi({ name });
      setFolderSelection(folder.id);
      setCreateOpen(false);
      setNewFolderName("");
      void queryClient.invalidateQueries({
        queryKey: ["teacher", "library", "folders"],
      });
    } catch (err) {
      setCreateFolderError(
        err instanceof ApiError ? err.message : "新建文件夹失败，请稍后重试",
      );
    } finally {
      setCreatingFolder(false);
    }
  }

  const hasBlankName = pickedFiles.some(
    (file) => file.name.trim().length === 0,
  );
  const canPreview =
    pickedFiles.length > 0 &&
    !hasBlankName &&
    !(
      addToCourseOn &&
      (coursesQuery.isPending ||
        coursesQuery.isError ||
        !courseOptions.some((course) => course.id === courseSelection) ||
        targetCourse.isPending ||
        targetCourse.isError ||
        (courseParentId !== "" &&
          !targetCourse.data?.items.some(
            (item) => item.id === courseParentId && item.kind === "section",
          )))
    ) &&
    companion.uploadingCount === 0;

  const mediaSummary = useMemo<ImportMediaSummary | null>(() => {
    if (companion.images.length === 0) return null;
    const failed = companion.images
      .filter((image) => companion.uploads[image.path]?.phase === "failed")
      .map((image) => ({
        name: image.name,
        reason: companion.uploads[image.path]?.error ?? "上传失败，请稍后重试",
      }));
    const failedSrcCount = [...companion.pairing.pairs.values()].filter(
      (path) => companion.uploads[path]?.phase === "failed",
    ).length;
    return {
      mdCount: pickedFiles.length,
      imageCount: companion.pairedPaths.size,
      uploadedCount: companion.uploadedCount,
      failed,
      unresolvedCount:
        companion.pairing.unmatched.length +
        companion.pairing.conflicts.length +
        failedSrcCount,
    };
  }, [companion, pickedFiles.length]);

  const uploadTotal = companion.pairedPaths.size;
  const uploadDone = companion.uploadedCount + companion.failedCount;

  return (
    <PageShellContainer as="section" width="wide" className="gap-3">
      <nav aria-label="面包屑" className="flex items-center gap-1.5 text-sm">
        <Link
          to={routes.management("library")}
          className="rounded px-1 py-0.5 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          资源库
        </Link>
        <span aria-hidden className="text-muted-foreground">
          /
        </span>
        <span aria-current="page" className="font-medium text-foreground">
          导入内容
        </span>
      </nav>

      {stage === "select" ? (
        <div className="mx-auto w-full max-w-4xl space-y-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
              导入内容
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              选择 .md 与图片文件、整个文件夹或粘贴内容加入待导入清单；文档引用的图片会自动上传并替换路径，预览无误后确认入库。
            </p>
          </div>

          <AiPromptPanel />

          <section
            aria-label="待导入清单（可把 md 与图片拖入此处）"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={(event) => void handleDrop(event)}
            className={`flex flex-col gap-4 rounded-xl border p-4 shadow-[var(--card-shadow)] transition-colors sm:p-5 ${
              dragOver
                ? "border-dashed border-primary bg-primary/5"
                : "border-[var(--border-hairline)] bg-card"
            }`}
          >
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">
                  待导入清单
                </span>
                {pickedFiles.length > 0 ? (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    共 {pickedFiles.length} 条
                    <button
                      type="button"
                      className="ml-2 rounded px-1 text-destructive underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => {
                        setPickedFiles([]);
                        companion.clear();
                        setPickNotice(null);
                      }}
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
                      <label
                        htmlFor="import-filename"
                        className="text-sm font-medium"
                      >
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
                        onChange={(e) => handleRename(file.id, e.target.value)}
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
                        onClick={() => handleRemove(file.id)}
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

            <ImportTargetOptionsSection
              pickedCount={pickedFiles.length}
              folderSelection={folderSelection}
              onFolderSelectionChange={setFolderSelection}
              folders={folders.data?.folders ?? []}
              createTriggerRef={createTriggerRef}
              onOpenCreateFolder={() => {
                setCreateFolderError(null);
                setCreateOpen(true);
              }}
              autoSubdir={autoSubdir}
              onAutoSubdirChange={setAutoSubdir}
              addToCourseOn={addToCourseOn}
              onAddToCourseOnChange={setAddToCourseOn}
              coursesPending={coursesQuery.isPending}
              coursesError={coursesQuery.isError}
              onRetryCourses={() => void coursesQuery.refetch()}
              courseOptions={courseOptions}
              courseSelection={courseSelection}
              onCourseSelectionChange={(val) => {
                setCourseSelection(val);
                setCourseParentId("");
              }}
              courseParentId={courseParentId}
              onCourseParentIdChange={setCourseParentId}
              targetCoursePending={targetCourse.isPending}
              targetCourseError={targetCourse.isError}
              targetCourseItems={targetCourse.data?.items ?? []}
              onRetryTargetCourse={() => void targetCourse.refetch()}
              courseAutoSubdir={courseAutoSubdir}
              onCourseAutoSubdirChange={setCourseAutoSubdir}
              courseVisible={courseVisible}
              onCourseVisibleChange={setCourseVisible}
            />

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
              <p className="text-xs text-muted-foreground tabular-nums">
                上限：单批 ≤{IMPORT_MAX_FILES_PER_BATCH} 个文件、单文件 ≤1 MB、合计 ≤10 MB。
              </p>
              <div className="flex flex-col items-end gap-1.5">
                <Button
                  type="button"
                  className="min-h-10 px-5 pointer-coarse:min-h-11"
                  disabled={!canPreview}
                  onClick={handlePreviewClick}
                >
                  <Upload aria-hidden />
                  预览
                </Button>
                {companion.uploadingCount > 0 ? (
                  <p
                    role="status"
                    className="text-xs text-muted-foreground tabular-nums"
                  >{`正在自动上传关联图片（${uploadDone}/${uploadTotal}），完成后可预览。`}</p>
                ) : null}
              </div>
            </div>
          </section>

          <ImportCreateFolderDialog
            open={createOpen}
            creatingFolder={creatingFolder}
            newFolderName={newFolderName}
            createFolderError={createFolderError}
            folderNameRef={folderNameRef}
            createTriggerRef={createTriggerRef}
            onOpenChange={setCreateOpen}
            onNameChange={setNewFolderName}
            onCancel={() => setCreateOpen(false)}
            onConfirm={() => void handleCreateFolder()}
          />
        </div>
      ) : stage === "single" && singleInput !== null ? (
        <SingleImportPreview
          input={singleInput}
          options={{
            ...options,
            addToCourse: options.addToCourse
              ? {
                  ...options.addToCourse,
                  ...(courseAutoSubdir
                    ? {
                        folderPath: singleInput.path
                          .replaceAll("\\", "/")
                          .split("/")
                          .slice(0, -1),
                      }
                    : {}),
                }
              : undefined,
          }}
          mediaSummary={mediaSummary}
          onBack={() => {
            setStage("select");
            setSingleInput(null);
          }}
        />
      ) : (
        <BatchImportPreview
          files={pickedFiles}
          options={options}
          autoSubdir={autoSubdir}
          mediaSummary={mediaSummary}
          onBack={() => {
            setStage("select");
            setPickedFiles([]);
            companion.clear();
          }}
        />
      )}
    </PageShellContainer>
  );
}

export default ImportPage;
