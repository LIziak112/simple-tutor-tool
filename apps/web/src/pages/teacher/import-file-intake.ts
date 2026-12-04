import {
  IMPORT_MAX_BATCH_BYTES,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_FILES_PER_BATCH,
} from "@tutor/contract";
import { extractImageRefs } from "@/features/markdown/image-refs";
import { randomUuid } from "@/lib/uuid";

/**
 * 导入文件摄取与契约单源模块（无 UI 依赖）：
 * 收拢待导入文件类型、命名与大小预检、拖拽目录展开以及文件分类读取，
 * 让 `ImportPage`、`BatchImportPreview`、`SingleImportPreview` 与 `use-companion-images` 单向依赖。
 */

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

export const DEFAULT_FILENAME = "未命名.md";

export const SUPPORTS_DIRECTORY_PICKER =
  typeof window !== "undefined" &&
  typeof HTMLInputElement !== "undefined" &&
  "webkitdirectory" in HTMLInputElement.prototype;

const IMAGE_FILE_PATTERN = /\.(png|jpe?g|webp|gif)$/i;

export function nextPasteFilename(list: readonly { path: string }[]): string {
  const taken = new Set(list.map((file) => file.path));
  if (!taken.has(DEFAULT_FILENAME)) return DEFAULT_FILENAME;
  for (let n = 2; ; n += 1) {
    const candidate = `未命名-${n}.md`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function formatSizeKb(bytes: number): string {
  return `${Math.max(0.1, Math.round(bytes / 102.4) / 10)} KB`;
}

export function renamedPath(path: string, name: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? `${path.slice(0, slash + 1)}${name}` : name;
}

export function precheckBatchLimits(
  files: readonly { bytes: number; path: string }[],
): string | null {
  if (files.length > IMPORT_MAX_FILES_PER_BATCH) {
    return `单批最多导入 ${IMPORT_MAX_FILES_PER_BATCH} 个文件（当前 ${files.length} 个），请分批导入。`;
  }
  for (const file of files) {
    if (file.bytes > IMPORT_MAX_FILE_BYTES) {
      return `文件「${file.path}」超过单文件 1 MB 上限，请拆分后再导入。`;
    }
  }
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (total > IMPORT_MAX_BATCH_BYTES) {
    return `单批 markdown 合计超过 10 MB 上限（当前约 ${Math.round(total / 1024 / 1024)} MB），请分批导入。`;
  }
  return null;
}

export function upsertPickedFileByPath(
  list: readonly PickedFile[],
  entry: PickedFile,
): PickedFile[] {
  const index = list.findIndex((file) => file.path === entry.path);
  if (index === -1) return [...list, entry];
  return list.map((file, i) => (i === index ? entry : file));
}

export function createPastedPickedFile(
  rawName: string,
  markdown: string,
): PickedFile {
  const name = rawName.trim().length > 0 ? rawName.trim() : DEFAULT_FILENAME;
  return {
    id: randomUuid(),
    path: name,
    name,
    markdown,
    imageRefs: extractImageRefs([markdown]),
    bytes: new TextEncoder().encode(markdown).length,
    source: "paste",
  };
}

export function renamePickedFileInList(
  prev: readonly PickedFile[],
  id: string,
  name: string,
): PickedFile[] {
  const current = prev.find((file) => file.id === id);
  if (current === undefined) return [...prev];
  const renamed: PickedFile = {
    ...current,
    name,
    path: renamedPath(current.path, name),
  };
  return prev
    .filter((file) => file.id === id || file.path !== renamed.path)
    .map((file) => (file.id === id ? renamed : file));
}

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

function entryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function readEntryBatch(
  reader: FileSystemDirectoryReader,
): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function withRelativePath(file: File, relativePath: string): File {
  Object.defineProperty(file, "webkitRelativePath", {
    value: relativePath,
    configurable: true,
  });
  return file;
}

async function collectDirectory(
  entry: FileSystemDirectoryEntry,
  relPath: string,
  out: File[],
): Promise<void> {
  const reader = entry.createReader();
  for (;;) {
    const batch = await readEntryBatch(reader);
    if (batch.length === 0) break;
    for (const child of batch) {
      await collectEntry(child, relPath, out);
    }
  }
}

async function collectEntry(
  entry: FileSystemEntry,
  parentPath: string,
  out: File[],
): Promise<void> {
  if (entry.isFile) {
    const file = await entryFile(entry as FileSystemFileEntry);
    out.push(withRelativePath(file, `${parentPath}${entry.name}`));
    return;
  }
  if (entry.isDirectory) {
    await collectDirectory(
      entry as FileSystemDirectoryEntry,
      `${parentPath}${entry.name}/`,
      out,
    );
  }
}

/**
 * 展开拖拽 DataTransfer 中的文件与嵌套文件夹，保留相对路径。
 */
export async function filesFromDataTransfer(
  dataTransfer: DataTransfer,
): Promise<File[]> {
  const items = dataTransfer.items;
  const entries: FileSystemEntry[] = [];
  if (items !== undefined) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item === undefined) continue;
      const entry = item.webkitGetAsEntry();
      if (entry !== null) entries.push(entry);
    }
  }
  if (entries.length === 0) {
    const files: File[] = [];
    for (const file of dataTransfer.files) files.push(file);
    return files;
  }
  const out: File[] = [];
  for (const entry of entries) {
    try {
      await collectEntry(entry, "", out);
    } catch {
      // 单个不可读系统文件不影响其余拖入内容
    }
  }
  return out;
}

export function formatIngestNotice(params: {
  readonly incomingCount: number;
  readonly replacedCount: number;
  readonly imageCount: number;
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}): string {
  const parts: string[] = [];
  if (params.incomingCount > 0) {
    parts.push(
      params.replacedCount > 0
        ? `加入 ${params.incomingCount - params.replacedCount} 条，更新同名 ${params.replacedCount} 条（已用所选文件的内容）`
        : `已加入 ${params.incomingCount} 条`,
    );
  }
  if (params.imageCount > 0) {
    parts.push(`收到图片 ${params.imageCount} 个（只上传文档引用到的）`);
  }
  if (params.skipped.length > 0) {
    parts.push(
      `忽略 ${params.skipped.length} 个：${params.skipped
        .map((item) => `${item.name}（${item.reason}）`)
        .join("、")}`,
    );
  }
  return parts.join("；");
}
