import { useQueryClient } from "@tanstack/react-query";
import { IMPORT_MAX_FILES_PER_BATCH } from "@tutor/contract";
import { Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { AiPromptPanel } from "@/features/content/AiPromptPanel";
import {
  ImportCreateFolderDialog,
  ImportTargetOptionsSection,
} from "@/features/content/ImportTargetOptionsSection";
import {
  useCourseDetail,
  useTeacherCourses,
} from "@/features/courses/course-queries";
import { useLibraryFolders } from "@/features/library/library-queries";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { BatchImportPreview } from "./BatchImportPreview";
import { rewriteImageSrcs } from "./companion-media";
import { ImportFileQueueSection } from "./ImportFileQueueSection";
import {
  filesFromDataTransfer,
  formatIngestNotice,
  type ImportMediaSummary,
  type ImportOptions,
  type PickedFile,
  precheckBatchLimits,
  readPickedFiles,
  renamePickedFileInList,
  upsertPickedFileByPath,
} from "./import-file-intake";
import { SingleImportPreview } from "./SingleImportPreview";
import {
  type UseCompanionImages,
  useCompanionImages,
} from "./use-companion-images";

type Stage = "select" | "single" | "batch";

interface SingleInput {
  readonly markdown: string;
  readonly filename: string;
  readonly path: string;
}

function buildImportMediaSummary(
  companion: UseCompanionImages,
  mdCount: number,
): ImportMediaSummary | null {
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
    mdCount,
    imageCount: companion.pairedPaths.size,
    uploadedCount: companion.uploadedCount,
    failed,
    unresolvedCount:
      companion.pairing.unmatched.length +
      companion.pairing.conflicts.length +
      failedSrcCount,
  };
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

  const folders = useLibraryFolders();
  const coursesQuery = useTeacherCourses(false);
  const queryClient = useQueryClient();
  const courseOptions = (coursesQuery.data?.courses ?? []).map((course) => ({
    id: course.id,
    title: course.name,
  }));

  const options: ImportOptions = {
    folderId: folderSelection === "none" ? null : folderSelection,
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
      setPickedFiles((prev) => incoming.reduce(upsertPickedFileByPath, prev));
    }
    if (images.length > 0) {
      companion.registerImages(images);
    }
    setPickNotice(
      formatIngestNotice({
        incomingCount: incoming.length,
        replacedCount,
        imageCount: images.length,
        skipped,
      }),
    );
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

  const mediaSummary = useMemo(
    () => buildImportMediaSummary(companion, pickedFiles.length),
    [companion, pickedFiles.length],
  );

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
            <ImportFileQueueSection
              pickedFiles={pickedFiles}
              pickNotice={pickNotice}
              precheckError={precheckError}
              companion={companion}
              uploadDone={uploadDone}
              uploadTotal={uploadTotal}
              onIngestFiles={ingestFiles}
              onClearAll={() => {
                setPickedFiles([]);
                companion.clear();
                setPickNotice(null);
              }}
              onAddPastedEntry={setPickedFiles}
              onRenameFile={(id, name) =>
                setPickedFiles((prev) => renamePickedFileInList(prev, id, name))
              }
              onRemoveFile={(id) =>
                setPickedFiles((prev) => prev.filter((item) => item.id !== id))
              }
            />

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
