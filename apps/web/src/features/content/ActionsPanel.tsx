import type {
  DocumentKind,
  ImportAction,
  ImportPreviewData,
} from "@tutor/contract";
import { CircleAlert, ListChecks } from "lucide-react";

export function formatImportAction(
  action: ImportAction,
  docKind: DocumentKind = "practice",
): string {
  const where =
    action.folderName === null ? "未归类" : `文件夹「${action.folderName}」`;
  const restore = action.restore ? "；将从回收站恢复" : "";
  const lectureNoun = docKind === "lesson" ? "讲练页" : "讲义";
  switch (action.kind) {
    case "createUnit":
      return `新增单元「${action.title}」（${where}）${restore}`;
    case "updateUnit": {
      const q = action.questions;
      const detail =
        q === undefined
          ? ""
          : `：新增题 ${q.inserted}、更新题 ${q.updated}（version+1）、保留题 ${q.kept}`;
      return `更新单元「${action.title}」（位于${where}）${detail}${restore}`;
    }
    case "createLecture":
      return `新增${lectureNoun}「${action.title}」（${where}）${restore}`;
    case "updateLecture":
      return `更新${lectureNoun}「${action.title}」（位于${where}）${restore}`;
    case "createMaterial":
      return `新增材料「${action.title}」（${where}）${restore}`;
    case "updateMaterial":
      return `更新材料「${action.title}」（位于${where}）${restore}`;
    case "createGroup":
      return `新增题组「${action.title}」（${where}）${restore}`;
    case "updateGroup":
      return `更新题组「${action.title}」（位于${where}）${restore}`;
  }
}

function formatLessonPracticeNote(action: ImportAction): string {
  const q = action.questions;
  const detail =
    q === undefined
      ? ""
      : `：新增题 ${q.inserted}、更新题 ${q.updated}（version+1）、保留题 ${q.kept}`;
  return `└ 随堂练习「${action.title}」${detail}——练习存于讲练页内部，不单独进资源库`;
}

export interface ImportStorageNames {
  readonly lecture: string | null;
  readonly unit: string | null;
}

function DerivedIdRiskBadge({ count }: { count: number }) {
  return (
    <span className="ml-1.5 rounded bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
      {count} 题缺省题号，可能错位
    </span>
  );
}

export function describeImportNames(
  actions: readonly ImportAction[],
  docKind: DocumentKind = "practice",
): ImportStorageNames {
  const lectureTitles = actions
    .filter(
      (action) =>
        action.kind === "createLecture" || action.kind === "updateLecture",
    )
    .map((action) => action.title);
  const unitAction = actions.find(
    (action) => action.kind === "createUnit" || action.kind === "updateUnit",
  );
  const firstLecture = lectureTitles[0];
  const noun = docKind === "lesson" ? "讲练页" : "讲义";
  return {
    lecture:
      firstLecture === undefined
        ? null
        : lectureTitles.length > 1
          ? `${noun}「${firstLecture}」等 ${lectureTitles.length} 篇`
          : `${noun}「${firstLecture}」`,
    unit:
      docKind === "lesson" || unitAction === undefined
        ? null
        : `单元「${unitAction.title}」`,
  };
}

export function ActionsPanel({ preview }: { preview: ImportPreviewData }) {
  if (preview.actions.length === 0 && preview.warnings.length === 0) {
    return null;
  }
  const docKind = preview.summary.kind ?? "practice";
  const isLesson = docKind === "lesson";
  return (
    <section
      aria-labelledby="import-actions-heading"
      className="mt-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]"
    >
      {preview.actions.length > 0 ? (
        <>
          <h2
            id="import-actions-heading"
            className="flex items-center gap-2 text-sm font-semibold text-foreground"
          >
            <ListChecks aria-hidden className="size-4 shrink-0 text-primary" />
            将执行的动作
          </h2>
          <ul className="mt-2 space-y-1.5 text-[13px] tabular-nums">
            {preview.actions.map((action) =>
              isLesson &&
              (action.kind === "createUnit" || action.kind === "updateUnit") ? (
                <li
                  key={`${action.kind}-${action.unitId ?? action.title}`}
                  className="pl-2 text-muted-foreground"
                >
                  {formatLessonPracticeNote(action)}
                </li>
              ) : (
                <li
                  key={`${action.kind}-${action.unitId ?? action.title}`}
                  className="text-foreground"
                >
                  {formatImportAction(action, docKind)}
                  {action.kind === "updateUnit" &&
                  action.questions?.updatedDerived !== undefined &&
                  action.questions.updatedDerived > 0 ? (
                    <DerivedIdRiskBadge
                      count={action.questions.updatedDerived}
                    />
                  ) : null}
                </li>
              ),
            )}
          </ul>
        </>
      ) : null}

      {preview.warnings.length > 0 ? (
        <div
          className={
            preview.actions.length > 0
              ? "mt-3 border-t border-[var(--border-hairline)] pt-3"
              : undefined
          }
        >
          <h3 className="flex items-center gap-2 text-sm font-semibold text-amber-600 dark:text-amber-400">
            <CircleAlert aria-hidden className="size-4 shrink-0" />
            注意事项
          </h3>
          <ul className="mt-1.5 space-y-1 text-[13px]">
            {preview.warnings.map((warning) => (
              <li
                key={`${warning.code}-${warning.message}`}
                className="text-amber-700 dark:text-amber-300"
              >
                {warning.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
