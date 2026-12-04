import {
  type LearningPackPreviewData,
  NOTE_PHASE_LABELS,
  sizeTextOf,
} from "@tutor/contract";
import { Download, Loader2, TriangleAlert } from "lucide-react";
import { ErrorRetry } from "@/components/ErrorRetry";
import { Button } from "@/components/ui/button";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import type { useLearningPackPreview } from "./export-queries";
import {
  errorMessageOf,
  type PreviewEvidenceImage,
  slicePreviewEvidenceImages,
} from "./export-wizard-model";

export interface ExportWizardPreviewStepProps {
  previewMutation: ReturnType<typeof useLearningPackPreview>;
  previewBuildError: string | null;
  studentCount: number;
  courseName: string | null;
  assignmentTitle: string | null;
  moduleSummary: string;
  downloading: boolean;
  downloadedFile: string | null;
  downloadError: string | null;
  onRetryPreview: () => void;
  onDownload: () => void;
  onFinish: () => void;
}

export function ExportWizardPreviewStep(props: ExportWizardPreviewStepProps) {
  const data: LearningPackPreviewData | undefined = props.previewMutation.data;

  return (
    <section aria-label="第⑤步 预览与下载" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-sm shadow-[var(--card-shadow)]">
        <p className="font-medium">
          范围：{props.studentCount} 名学生
          {props.courseName !== null && ` · 课程「${props.courseName}」`}
          {props.assignmentTitle !== null &&
            ` · 作业「${props.assignmentTitle}」`}
        </p>
        <p className="text-xs text-muted-foreground">
          内容：{props.moduleSummary}
        </p>
      </div>

      {props.previewMutation.isPending && (
        <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="size-4 animate-spin" />
          正在生成文件清单…
        </p>
      )}

      {props.previewMutation.isError && (
        <ErrorRetry
          className="flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4"
          title="预览加载失败"
          message={errorMessageOf(
            props.previewMutation.error,
            "网络异常，请稍后重试",
          )}
          retryLabel="重新预览"
          onRetry={props.onRetryPreview}
        />
      )}

      {props.previewBuildError !== null && (
        <ErrorRetry
          className="flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4"
          title="预览加载失败"
          message={props.previewBuildError}
          retryLabel="重新预览"
          onRetry={props.onRetryPreview}
        />
      )}

      {data !== undefined && (
        <PreviewReadyBody
          data={data}
          downloading={props.downloading}
          downloadedFile={props.downloadedFile}
          downloadError={props.downloadError}
          onDownload={props.onDownload}
          onFinish={props.onFinish}
        />
      )}
    </section>
  );
}

function PreviewReadyBody({
  data,
  downloading,
  downloadedFile,
  downloadError,
  onDownload,
  onFinish,
}: {
  data: LearningPackPreviewData;
  downloading: boolean;
  downloadedFile: string | null;
  downloadError: string | null;
  onDownload: () => void;
  onFinish: () => void;
}) {
  const overLimit = data.overLimit === true;

  return (
    <>
      <PreviewManifestCard data={data} />

      {data.evidenceImages && data.evidenceImages.length > 0 && (
        <PreviewEvidenceGallery images={data.evidenceImages} />
      )}

      {overLimit ? (
        <OverLimitAlert hint={data.hint} />
      ) : (
        <p className="text-xs text-muted-foreground">
          清单与实际包内容一致（大小为预估值）；prompt.md 已按你的勾选与
          任务目标拼装完毕。
        </p>
      )}

      <p className="text-xs text-muted-foreground">
        本系统不会自动把数据包发送给任何 AI 服务，需你自行交给对话客户端。
      </p>

      {downloadError !== null && (
        <p role="alert" className="text-sm text-destructive">
          {downloadError}
        </p>
      )}

      <PreviewDownloadFooter
        overLimit={overLimit}
        downloading={downloading}
        downloadedFile={downloadedFile}
        onDownload={onDownload}
        onFinish={onFinish}
      />
    </>
  );
}

function PreviewManifestCard({ data }: { data: LearningPackPreviewData }) {
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">包内文件清单</h2>
        <p className="text-xs tabular-nums">
          合计 <b>{sizeTextOf(data.totalEstimatedBytes)}</b>
          <span className="text-muted-foreground">
            {" "}
            / 上限 {sizeTextOf(data.limitBytes)}
          </span>
        </p>
      </div>
      <ul
        aria-label="文件清单"
        className="flex max-h-64 flex-col divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/35 px-2.5 py-1.5 font-mono text-xs"
      >
        {data.files.map((file) => (
          <li
            key={file.path}
            className="flex items-baseline justify-between gap-3 py-1.5"
          >
            <span className="min-w-0 break-all">{file.path}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {sizeTextOf(file.estimatedBytes)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreviewEvidenceGallery({
  images,
}: {
  images: readonly PreviewEvidenceImage[];
}) {
  const { isEvidenceDownloadUrl } = usePortalClients();
  const { shown, hiddenCount } = slicePreviewEvidenceImages(images);

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">
          手写证据图片（共 {images.length} 项）
        </h2>
        <p className="text-xs text-muted-foreground">
          点击图片可在新标签页查看原图；手写笔迹可能含真实姓名
        </p>
      </div>
      <ul
        aria-label="手写证据图片预览"
        className="flex max-h-72 flex-col gap-2 overflow-y-auto rounded-lg border border-[var(--border-hairline)] p-2"
      >
        {shown.map((img) => (
          <li
            key={`${img.ref}-${img.file}`}
            className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-[var(--surface-sunken)]/50 p-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-medium text-foreground">
                {img.ref}
              </span>
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                {NOTE_PHASE_LABELS[img.phase]}
              </span>
              <span className="text-muted-foreground tabular-nums">
                第 {img.pageIndex + 1} 页
              </span>
              <span className="font-mono text-muted-foreground break-all">
                {img.file}
              </span>
            </div>

            {img.state === "ready" && isEvidenceDownloadUrl(img.downloadUrl) ? (
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground tabular-nums">
                  {sizeTextOf(img.bytes)}
                </span>
                <a
                  href={img.downloadUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="group relative block overflow-hidden rounded border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={`查看原图：${img.file}`}
                >
                  <img
                    src={img.downloadUrl}
                    alt={img.file}
                    loading="lazy"
                    className="h-24 w-auto max-w-40 object-contain"
                  />
                </a>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
                <TriangleAlert aria-hidden className="size-4 shrink-0" />
                <span>缺失：{img.reason ?? "图片未生成或丢失"}</span>
              </div>
            )}
          </li>
        ))}
      </ul>
      {hiddenCount > 0 && (
        <p className="text-xs text-muted-foreground">
          其余 {hiddenCount} 项请在下载数据包后查看
        </p>
      )}
    </div>
  );
}

function OverLimitAlert({ hint }: { hint: string | null }) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-1.5 rounded-xl border border-destructive/40 bg-destructive/5 p-3.5 text-sm"
    >
      <p className="flex items-center gap-1.5 font-medium text-destructive">
        <TriangleAlert aria-hidden className="size-4 shrink-0" />
        超过 50 MB 上限，无法下载。建议精简：
      </p>
      <ul className="flex list-disc flex-col gap-0.5 pl-8 text-xs text-muted-foreground">
        <li>减少学生人数或分多次导出；</li>
        <li>取消勾选「手写过程 PNG」（体积大头）；</li>
        <li>缩短时间范围（如 90 天 → 30 天）。</li>
      </ul>
      {hint !== null && (
        <p className="text-xs text-muted-foreground">服务端提示：{hint}</p>
      )}
    </div>
  );
}

function PreviewDownloadFooter({
  overLimit,
  downloading,
  downloadedFile,
  onDownload,
  onFinish,
}: {
  overLimit: boolean;
  downloading: boolean;
  downloadedFile: string | null;
  onDownload: () => void;
  onFinish: () => void;
}) {
  if (downloadedFile !== null) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-sm shadow-[var(--card-shadow)]">
        <p className="font-medium">已生成并开始下载：{downloadedFile}</p>
        <p className="text-xs text-muted-foreground">
          把整个 zip 交给 AI 即可——把包内 prompt.md 一并粘贴或上传，
          分析任务与数据说明都在里面。
        </p>
        <Button
          variant="outline"
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={onFinish}
        >
          返回学情总览
        </Button>
      </div>
    );
  }

  return (
    <Button
      type="button"
      className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 w-fit px-4"
      disabled={overLimit || downloading}
      onClick={onDownload}
    >
      {downloading ? (
        <>
          <Loader2 aria-hidden className="animate-spin" />
          正在生成数据包…
        </>
      ) : (
        <>
          <Download aria-hidden />
          生成并下载
        </>
      )}
    </Button>
  );
}
