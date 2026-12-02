import {
  LEARNING_PACK_CUSTOM_PROMPT_MAX,
  LEARNING_PACK_GOAL_LABELS,
  LEARNING_PACK_MAX_LECTURES,
  type LearningPackGoal,
  type LearningPackPreviewData,
  NOTE_PHASE_LABELS,
  type NotePhase,
  sizeTextOf,
} from "@tutor/contract";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileArchive,
  FileDown,
  Loader2,
  Search,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { ErrorRetry } from "@/components/ErrorRetry";
import { PageHeader } from "@/components/patterns/PageHeader";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useTeacherAssignments } from "@/features/assignments/assignment-queries";
import { DiscardConfirmDialog } from "@/features/assignments/DiscardConfirmDialog";
import { useTeacherCourses } from "@/features/courses/course-queries";
import {
  GOAL_OPTIONS,
  QUESTION_LEVEL_OPTIONS,
} from "@/features/export/export-wizard-options";
import { useLibraryLectures } from "@/features/library/library-queries";
import type { OutlineItem } from "@/features/markdown/outline";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { useStudents } from "@/features/students/student-queries";
import { ExportLiveSummaryCard } from "./ExportLiveSummaryCard";
import { useLearningPackPreview, useLectureOutline } from "./export-queries";
import {
  DAYS_OPTIONS,
  type DaysValue,
  useLearningPackBuilder,
} from "./use-learning-pack-builder";

const STEP_LABELS = ["① 范围", "② 内容", "③ 目标", "④ 隐私", "⑤ 预览"] as const;

const EVIDENCE_THUMB_LIMIT = 60;

export function ExportWizard({
  initialStudentId,
}: {
  initialStudentId: string | null;
}) {
  const pack = useLearningPackBuilder(initialStudentId);

  return (
    <section className="flex w-full flex-col gap-5">
      <div className="flex flex-col gap-3">
        <PageHeader
          icon={FileDown}
          title="导出给 AI"
          description="按五个步骤勾选范围与内容，生成一份可直接交给 AI 的脱敏学情数据包（ZIP：结构化数据 + 提示词 + 映射说明）。"
        />
        <ol className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/60 p-1.5 text-xs">
          {STEP_LABELS.map((label, index) => {
            const active = pack.step === index + 1;
            const done = pack.step > index + 1;
            return (
              <li
                key={label}
                aria-current={active ? "step" : undefined}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition-colors ${
                  active
                    ? "bg-card font-semibold text-foreground shadow-2xs"
                    : done
                      ? "font-medium text-foreground/80"
                      : "text-muted-foreground"
                }`}
              >
                <span>{label}</span>
              </li>
            );
          })}
        </ol>
      </div>

      <SplitWorkbench
        asideAriaLabel="当前导出勾选摘要"
        aside={
          <ExportLiveSummaryCard
            studentCount={pack.studentIds.length}
            courseName={pack.courseName}
            assignmentTitle={pack.assignmentTitle}
            days={pack.days}
            goal={pack.goal}
            anonymize={pack.anonymize}
            moduleSummary={pack.currentModuleSummary}
          />
        }
      >
        {pack.step === 1 && (
          <StepScope
            studentsQuery={pack.studentsQuery}
            coursesQuery={pack.coursesQuery}
            assignmentsQuery={pack.assignmentsQuery}
            studentIds={pack.studentIds}
            courseId={pack.courseId}
            assignmentId={pack.assignmentId}
            days={pack.days}
            onToggleStudent={pack.toggleStudent}
            onCourseChange={pack.setCourseId}
            onAssignmentChange={pack.setAssignmentId}
            onDaysChange={pack.setDays}
          />
        )}

        {pack.step === 2 && (
          <StepModules
            lecturesQuery={pack.lecturesQuery}
            lecturePicks={pack.lecturePicks}
            questionLevel={pack.questionLevel}
            responses={pack.responses}
            summaries={pack.summaries}
            ink={pack.ink}
            traces={pack.traces}
            evidenceEnabled={pack.evidenceEnabled}
            evidencePhases={pack.evidencePhases}
            evidenceBlockedMessage={pack.evidenceBlockedMessage}
            onToggleLecture={pack.toggleLecture}
            onToggleSection={pack.toggleSection}
            onSetAllSections={pack.setAllSections}
            onQuestionLevelChange={pack.setQuestionLevel}
            onResponsesChange={pack.setResponses}
            onSummariesChange={pack.setSummaries}
            onInkChange={pack.setInk}
            onTracesChange={pack.setTraces}
            onEvidenceToggle={pack.handleEvidenceToggle}
            onTogglePhase={pack.handleTogglePhase}
          />
        )}

        {pack.step === 3 && (
          <StepGoal
            goal={pack.goal}
            customPrompt={pack.customPrompt}
            goalAutoMessage={pack.goalAutoMessage}
            onGoalChange={pack.handleGoalChange}
            onCustomPromptChange={pack.setCustomPrompt}
          />
        )}

        {pack.step === 4 && (
          <StepPrivacy
            anonymize={pack.anonymize}
            onAnonymizeChange={pack.setAnonymize}
          />
        )}

        {pack.step === 5 && (
          <StepPreview
            previewMutation={pack.previewMutation}
            previewBuildError={pack.previewBuildError}
            studentCount={pack.studentIds.length}
            courseName={pack.courseName}
            assignmentTitle={pack.assignmentTitle}
            moduleSummary={pack.currentModuleSummary}
            downloading={pack.downloading}
            downloadedFile={pack.downloadedFile}
            downloadError={pack.downloadError}
            onRetryPreview={pack.goToPreview}
            onDownload={() => void pack.handleDownload()}
            onFinish={() => pack.navigate(pack.routes.management("insights"))}
          />
        )}
      </SplitWorkbench>

      <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-hairline)] pt-4">
        <Button
          type="button"
          variant="outline"
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={pack.requestExit}
          disabled={pack.downloading}
        >
          取消
        </Button>
        {pack.step > 1 && (
          <Button
            type="button"
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={() => pack.setStep((pack.step - 1) as 1 | 2 | 3 | 4)}
            disabled={pack.downloading}
          >
            上一步
          </Button>
        )}
        {pack.step < 5 && (
          <Button
            type="button"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            disabled={pack.nextDisabled}
            onClick={pack.handleNext}
          >
            下一步
          </Button>
        )}
      </footer>

      {pack.confirmExit && (
        <DiscardConfirmDialog
          description="离开后本次向导的范围、模块勾选与填写内容都会丢失。"
          onCancel={() => pack.setConfirmExit(false)}
          onDiscard={() => pack.navigate(pack.routes.management("insights"))}
        />
      )}
    </section>
  );
}

// ---------- 第①步：范围 ----------

function StepScope({
  studentsQuery,
  coursesQuery,
  assignmentsQuery,
  studentIds,
  courseId,
  assignmentId,
  days,
  onToggleStudent,
  onCourseChange,
  onAssignmentChange,
  onDaysChange,
}: {
  studentsQuery: ReturnType<typeof useStudents>;
  coursesQuery: ReturnType<typeof useTeacherCourses>;
  assignmentsQuery: ReturnType<typeof useTeacherAssignments>;
  studentIds: readonly string[];
  courseId: string;
  assignmentId: string;
  days: DaysValue;
  onToggleStudent: (id: string, checked: boolean) => void;
  onCourseChange: (courseId: string) => void;
  onAssignmentChange: (assignmentId: string) => void;
  onDaysChange: (days: DaysValue) => void;
}) {
  const [studentSearch, setStudentSearch] = useState("");
  const q = studentSearch.trim().toLowerCase();
  const students = studentsQuery.data?.students ?? [];
  const filtered =
    q.length === 0
      ? students
      : students.filter(
          (s) =>
            s.displayName.toLowerCase().includes(q) ||
            s.loginName.toLowerCase().includes(q),
        );

  return (
    <section aria-label="第①步 选择范围" className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          学生（多选，至少一名；勾选顺序即导出包里的化名编号顺序）
        </legend>
        {studentsQuery.isPending ? (
          <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="size-4 animate-spin" />
            正在加载学生名单…
          </p>
        ) : studentsQuery.isError ? (
          <ErrorRetry
            message={
              studentsQuery.error instanceof Error
                ? studentsQuery.error.message
                : "学生名单加载失败，请稍后重试"
            }
            onRetry={() => void studentsQuery.refetch()}
          />
        ) : (
          <>
            <div className="relative">
              <Search
                aria-hidden
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <label className="sr-only" htmlFor="export-student-search">
                搜索学生
              </label>
              <Input
                id="export-student-search"
                className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 pl-9"
                value={studentSearch}
                onChange={(e) => setStudentSearch(e.target.value)}
                placeholder="搜索姓名 / 登录名"
              />
            </div>
            {students.length === 0 ? (
              <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-6 text-center text-sm text-muted-foreground">
                还没有学生：请先到「学生」页添加。
              </p>
            ) : (
              <ul
                aria-label="学生名单"
                className="flex max-h-64 flex-col divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/30"
              >
                {filtered.map((student) => {
                  const order = studentIds.indexOf(student.id);
                  return (
                    <li key={student.id}>
                      <label className="flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-3 px-3 py-2 text-sm outline-none select-none hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          checked={order >= 0}
                          onChange={(e) =>
                            onToggleStudent(student.id, e.target.checked)
                          }
                        />
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {student.displayName}
                        </span>
                        {student.archived && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            已归档
                          </span>
                        )}
                        {order >= 0 && (
                          <span className="shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary tabular-nums">
                            第 {order + 1} 个
                          </span>
                        )}
                      </label>
                    </li>
                  );
                })}
                {filtered.length === 0 && (
                  <li className="px-3 py-4 text-center text-sm text-muted-foreground">
                    没有符合搜索的学生。
                  </li>
                )}
              </ul>
            )}
            <p aria-live="polite" className="text-xs text-muted-foreground">
              已选 {studentIds.length} 人
              {studentIds.length > 0 && `（导出时依次编为学生A、学生B…）`}
              {studentIds.length === 0 && "（下一步需要至少一名学生）"}
            </p>
          </>
        )}
      </fieldset>

      <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] sm:flex-row sm:items-start">
        <div className="flex-1">
          <label
            htmlFor="export-course"
            className="text-xs font-medium text-muted-foreground"
          >
            按课程筛选（可选）
          </label>
          <div className="mt-1.5">
            <Select value={courseId} onValueChange={onCourseChange}>
              <SelectTrigger id="export-course" aria-label="按课程筛选（可选）">
                <SelectValue placeholder="不限课程" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">不限课程</SelectItem>
                {coursesQuery.data?.courses.map((course) => (
                  <SelectItem key={course.id} value={course.id}>
                    {course.name}（{course.memberCount} 名成员）
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="flex-1">
          <label
            htmlFor="export-assignment"
            className="text-xs font-medium text-muted-foreground"
          >
            按作业筛选（可选，含已删除作业的历史作答）
          </label>
          <div className="mt-1.5">
            <Select value={assignmentId} onValueChange={onAssignmentChange}>
              <SelectTrigger
                id="export-assignment"
                aria-label="按作业筛选（可选，含已删除作业的历史作答）"
              >
                <SelectValue placeholder="不限作业" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">不限作业</SelectItem>
                {assignmentsQuery.data?.assignments.map((assignment) => (
                  <SelectItem key={assignment.id} value={assignment.id}>
                    {assignment.title}
                    {assignment.deleted ? "（已删除）" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        课程 / 作业与学生多选是叠加的交叉筛选：勾选后只导出范围内的作答与
        痕迹数据；讲义与题目内容取当前资源库快照，不受筛选影响。
      </p>

      <fieldset className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          时间范围（按提交时间，默认最近 30 天）
        </legend>
        <div className="flex flex-wrap gap-2">
          {DAYS_OPTIONS.map((option) => (
            <label
              key={option.value}
              className={`flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-xs font-medium outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
                days === option.value
                  ? "border-primary bg-accent text-accent-foreground"
                  : "border-[var(--border-control)] bg-background hover:bg-muted/50"
              }`}
            >
              <input
                type="radio"
                name="export-days"
                className="size-3.5 accent-[var(--color-primary)]"
                checked={days === option.value}
                onChange={() => onDaysChange(option.value)}
              />
              {option.label}
            </label>
          ))}
        </div>
      </fieldset>
    </section>
  );
}

// ---------- 第②步：内容模块 ----------

function StepModules({
  lecturesQuery,
  lecturePicks,
  questionLevel,
  responses,
  summaries,
  ink,
  traces,
  evidenceEnabled,
  evidencePhases,
  evidenceBlockedMessage,
  onToggleLecture,
  onToggleSection,
  onSetAllSections,
  onQuestionLevelChange,
  onResponsesChange,
  onSummariesChange,
  onInkChange,
  onTracesChange,
  onEvidenceToggle,
  onTogglePhase,
}: {
  lecturesQuery: ReturnType<typeof useLibraryLectures>;
  lecturePicks: ReadonlyMap<string, Set<number>>;
  questionLevel: "stem" | "answer" | "solution" | null;
  responses: boolean;
  summaries: boolean;
  ink: boolean;
  traces: boolean;
  evidenceEnabled: boolean;
  evidencePhases: readonly NotePhase[];
  evidenceBlockedMessage: string | null;
  onToggleLecture: (lectureId: string, picked: boolean) => void;
  onToggleSection: (lectureId: string, index: number, checked: boolean) => void;
  onSetAllSections: (
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ) => void;
  onQuestionLevelChange: (level: "stem" | "answer" | "solution" | null) => void;
  onResponsesChange: (checked: boolean) => void;
  onSummariesChange: (checked: boolean) => void;
  onInkChange: (checked: boolean) => void;
  onTracesChange: (checked: boolean) => void;
  onEvidenceToggle: (checked: boolean) => void;
  onTogglePhase: (phase: NotePhase, checked: boolean) => void;
}) {
  const lectures = lecturesQuery.data?.lectures ?? [];
  const atLectureLimit = lecturePicks.size >= LEARNING_PACK_MAX_LECTURES;

  const radioRowClass = (selected: boolean): string =>
    `flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
      selected
        ? "border-primary bg-accent/60 font-medium text-accent-foreground"
        : "border-[var(--border-control)] bg-background hover:bg-muted/50"
    }`;

  return (
    <section aria-label="第②步 选择内容模块" className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          教学内容
        </legend>

        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-muted-foreground">
            讲义（候选集为资源库全部讲义；勾选 = 纳入导出，小节不勾 = 仅大纲）
          </p>
          {lecturesQuery.isPending ? (
            <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
              <Loader2 aria-hidden className="size-4 animate-spin" />
              正在加载讲义列表…
            </p>
          ) : lecturesQuery.isError ? (
            <ErrorRetry
              message={
                lecturesQuery.error instanceof Error
                  ? lecturesQuery.error.message
                  : "讲义列表加载失败，请稍后重试"
              }
              onRetry={() => void lecturesQuery.refetch()}
            />
          ) : lectures.length === 0 ? (
            <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-sm text-muted-foreground">
              资源库还没有讲义，可不勾选本项。
            </p>
          ) : (
            <ul
              aria-label="讲义候选列表"
              className="flex max-h-80 flex-col divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/30"
            >
              {lectures.map((lecture) => (
                <LectureRow
                  key={lecture.id}
                  lectureId={lecture.id}
                  title={lecture.title}
                  picked={lecturePicks.has(lecture.id)}
                  sections={lecturePicks.get(lecture.id) ?? EMPTY_SET}
                  pickDisabled={atLectureLimit && !lecturePicks.has(lecture.id)}
                  onToggleLecture={onToggleLecture}
                  onToggleSection={onToggleSection}
                  onSetAllSections={onSetAllSections}
                />
              ))}
            </ul>
          )}
        </div>

        <fieldset className="flex flex-col gap-1.5 pt-1">
          <legend className="text-xs font-medium text-muted-foreground">
            题目（三层递进，单选）
          </legend>
          <div className="flex flex-col gap-2 sm:grid sm:grid-cols-2">
            {QUESTION_LEVEL_OPTIONS.map((option) => {
              const value = option.value === "none" ? null : option.value;
              return (
                <label
                  key={option.value}
                  className={radioRowClass(questionLevel === value)}
                >
                  <input
                    type="radio"
                    name="export-question-level"
                    className="size-4 shrink-0 accent-[var(--color-primary)]"
                    checked={questionLevel === value}
                    onChange={() => onQuestionLevelChange(value)}
                  />
                  <span className="min-w-0 text-xs">{option.label}</span>
                </label>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">
            题目取范围内作答的交卷时快照；层级越高包含越多（answer 含题干与
            参考答案，solution 再加详解）。
          </p>
        </fieldset>
      </fieldset>

      <fieldset className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          学生作答
        </legend>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm outline-none select-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={responses}
            onChange={(e) => onResponsesChange(e.target.checked)}
          />
          <span className="flex flex-col">
            <span className="font-medium">逐题答案与对错判定、教师评语</span>
            <span className="text-xs text-muted-foreground">
              每题的学生答案、判定结果与你的批注评语（原文）
            </span>
          </span>
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm outline-none select-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={summaries}
            onChange={(e) => onSummariesChange(e.target.checked)}
          />
          <span className="flex flex-col">
            <span className="font-medium">作答汇总（题数、状态、历次）</span>
            <span className="text-xs text-muted-foreground">
              每次作答的答对数量与总题数一览，可看历次进步
            </span>
          </span>
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm outline-none select-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={ink}
            onChange={(e) => onInkChange(e.target.checked)}
          />
          <span className="flex flex-col">
            <span className="font-medium">手写过程 PNG（默认不勾选）</span>
            <span className="text-xs text-muted-foreground">
              手写题的过程图片，供多模态模型分析书写与步骤
            </span>
          </span>
        </label>
        {ink && (
          <p
            role="note"
            className="flex items-start gap-1.5 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            手写图片体积大，会显著增大数据包（上限 50 MB）；建议只导出少数
            学生时勾选，超限可在第⑤步预览看到提示。
          </p>
        )}
      </fieldset>

      <fieldset className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          学习痕迹
        </legend>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm outline-none select-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={traces}
            onChange={(e) => onTracesChange(e.target.checked)}
          />
          <span className="flex flex-col">
            <span className="font-medium">每题派生指标与讲义阅读地图</span>
            <span className="text-xs text-muted-foreground">
              有效用时、提示数、改答次数、离线作答占比等过程指标 + 讲义阅读
              地图（均为聚合派生结果，不含原始事件记录）
            </span>
          </span>
        </label>
      </fieldset>

      <fieldset className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          手写证据（v2 数据包）
        </legend>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm outline-none select-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={evidenceEnabled}
            onChange={(e) => onEvidenceToggle(e.target.checked)}
          />
          <span className="flex flex-col">
            <span className="font-medium">手写原稿与订正图片（v2 数据包）</span>
            <span className="text-xs text-muted-foreground">
              按题收录学生手写原稿、封存订正与补充稿的真实切片图片附件（面向多模态
              AI 模型）
            </span>
          </span>
        </label>

        {evidenceBlockedMessage && (
          <p
            role="alert"
            className="flex items-center gap-1.5 text-xs text-destructive"
          >
            <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
            {evidenceBlockedMessage}
          </p>
        )}

        {evidenceEnabled && (
          <div className="ml-7 flex flex-col gap-2 pt-1">
            <p className="text-xs font-medium text-foreground">
              选择收录阶段（至少勾选一门）：
            </p>
            <div className="flex flex-col gap-1.5">
              <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-sm outline-none select-none hover:bg-muted/50">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={evidencePhases.includes("scratch")}
                  onChange={(e) => onTogglePhase("scratch", e.target.checked)}
                />
                <span className="flex flex-col">
                  <span>原稿</span>
                  <span className="text-xs text-muted-foreground">
                    交卷时的原始草稿证据（默认收录）
                  </span>
                </span>
              </label>
              <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-sm outline-none select-none hover:bg-muted/50">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={evidencePhases.includes("correction")}
                  onChange={(e) =>
                    onTogglePhase("correction", e.target.checked)
                  }
                />
                <span className="flex flex-col">
                  <span>订正</span>
                  <span className="text-xs text-muted-foreground">
                    只收录已封存的订正检查点，含学生反思
                  </span>
                </span>
              </label>
              <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-sm outline-none select-none hover:bg-muted/50">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={evidencePhases.includes("supplement")}
                  onChange={(e) =>
                    onTogglePhase("supplement", e.target.checked)
                  }
                />
                <span className="flex flex-col">
                  <span>补充稿</span>
                  <span className="text-xs text-muted-foreground">
                    找回的补充材料，不能证明交卷前已固定
                  </span>
                </span>
              </label>
            </div>

            <p
              role="note"
              className="flex items-start gap-1.5 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              证据图片体积较大（上限 50MB）；化名只作用于文字称呼，
              <b>手写图片可能包含真实姓名</b>，导出前请在第⑤步预览确认。
            </p>

            {!responses && (
              <p
                role="note"
                className="flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
              >
                <TriangleAlert
                  aria-hidden
                  className="mt-0.5 size-3.5 shrink-0"
                />
                证据附件挂在逐题作答行上，需同时勾选「逐题答案与对错判定、教师评语」。
              </p>
            )}
          </div>
        )}
      </fieldset>

      <div className="flex items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/50 px-3.5 py-2.5 text-xs text-muted-foreground">
        <FileArchive aria-hidden className="mt-0.5 size-4 shrink-0" />
        <p>
          历次口径（固定）：数据包收录所选范围内<b>全部历次已交卷作答</b>
          （带第几次作答与「首次」标记，可看重做进步）；未交卷的草稿不收录。
        </p>
      </div>

      <p aria-live="polite" className="text-xs text-muted-foreground">
        {hasContentModuleOf({
          lectures: lecturePicks.size,
          questionLevel,
          responses,
          summaries,
          traces,
        })
          ? "已勾选内容模块。"
          : "下一步需要至少勾选一个内容模块（讲义 / 题目 / 逐题作答 / 作答汇总 / 学习痕迹；手写 PNG 只是附件开关）。"}
      </p>
    </section>
  );
}

const EMPTY_SET: ReadonlySet<number> = new Set();

function hasContentModuleOf(modules: {
  lectures: number;
  questionLevel: "stem" | "answer" | "solution" | null;
  responses: boolean;
  summaries: boolean;
  traces: boolean;
}): boolean {
  return (
    modules.lectures > 0 ||
    modules.questionLevel !== null ||
    modules.responses ||
    modules.summaries ||
    modules.traces
  );
}

function LectureRow({
  lectureId,
  title,
  picked,
  sections,
  pickDisabled,
  onToggleLecture,
  onToggleSection,
  onSetAllSections,
}: {
  lectureId: string;
  title: string;
  picked: boolean;
  sections: ReadonlySet<number>;
  pickDisabled: boolean;
  onToggleLecture: (lectureId: string, picked: boolean) => void;
  onToggleSection: (lectureId: string, index: number, checked: boolean) => void;
  onSetAllSections: (
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const outlineQuery = useLectureOutline(expanded ? lectureId : null);
  const outline = outlineQuery.data ?? [];
  const allChecked = outline.length > 0 && sections.size >= outline.length;

  return (
    <li>
      <div className="flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-2 pr-1.5">
        <label
          className={`flex min-h-10 flex-1 cursor-pointer items-center gap-3 px-3 py-2 text-sm outline-none select-none hover:bg-muted/50 ${
            pickDisabled ? "cursor-not-allowed opacity-50" : ""
          }`}
        >
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-primary"
            checked={picked}
            disabled={pickDisabled}
            onChange={(e) => onToggleLecture(lectureId, e.target.checked)}
          />
          <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
          {picked && (
            <span className="shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-xs text-primary">
              {sections.size > 0 ? `已选 ${sections.size} 节全文` : "仅大纲"}
            </span>
          )}
        </label>
        <Button
          type="button"
          variant="ghost"
          className="size-9 shrink-0 max-md:size-11 pointer-coarse:size-11"
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"} ${title} 的小节目录`}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <ChevronDown aria-hidden className="size-4" />
          ) : (
            <ChevronRight aria-hidden className="size-4" />
          )}
        </Button>
      </div>

      {expanded && (
        <div className="mx-3 mb-2 flex flex-col gap-1 rounded-lg border border-[var(--border-hairline)] bg-card p-2">
          {outlineQuery.isPending ? (
            <p className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
              <Loader2 aria-hidden className="size-4 animate-spin" />
              正在加载目录…
            </p>
          ) : outlineQuery.isError ? (
            <ErrorRetry
              className="flex flex-col items-start gap-2 px-2 py-2"
              message={
                outlineQuery.error instanceof Error
                  ? outlineQuery.error.message
                  : "目录加载失败，请稍后重试"
              }
              onRetry={() => void outlineQuery.refetch()}
            />
          ) : outline.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              这篇讲义没有 H2/H3 小节，导出时只有标题与大纲。
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between px-2">
                <p className="text-xs text-muted-foreground">
                  勾选需要全文的小节（不勾 = 仅大纲；勾选自动纳入本篇讲义）
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 px-2 text-xs"
                  onClick={() =>
                    onSetAllSections(lectureId, outline, !allChecked)
                  }
                >
                  {allChecked ? "清空小节" : "全选小节"}
                </Button>
              </div>
              <ul className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                {outline.map((item, index) => (
                  <li key={item.id}>
                    <label
                      className={`flex min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs outline-none select-none hover:bg-muted/60 ${
                        item.depth === 3 ? "pl-7" : "pl-2"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-primary"
                        checked={sections.has(index)}
                        onChange={(e) =>
                          onToggleSection(lectureId, index, e.target.checked)
                        }
                      />
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        H{item.depth}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {item.text}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </li>
  );
}

// ---------- 第③步：任务目标 ----------

function StepGoal({
  goal,
  customPrompt,
  goalAutoMessage,
  onGoalChange,
  onCustomPromptChange,
}: {
  goal: LearningPackGoal;
  customPrompt: string;
  goalAutoMessage: string | null;
  onGoalChange: (goal: LearningPackGoal) => void;
  onCustomPromptChange: (prompt: string) => void;
}) {
  return (
    <section aria-label="第③步 选择任务目标" className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          任务目标（决定数据包内 prompt.md 的分析模板）
        </legend>
        <div className="grid gap-2.5 sm:grid-cols-2">
          {GOAL_OPTIONS.map((option) => (
            <label
              key={option.value}
              className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-sm outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
                goal === option.value
                  ? "border-primary bg-accent/60"
                  : "border-[var(--border-control)] bg-background hover:bg-muted/50"
              }`}
            >
              <input
                type="radio"
                name="export-goal"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={goal === option.value}
                onChange={() => onGoalChange(option.value)}
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">
                  {LEARNING_PACK_GOAL_LABELS[option.value]}
                </span>
                <span className="text-xs text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </label>
          ))}
        </div>
        {goalAutoMessage && (
          <p
            aria-live="polite"
            className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary"
          >
            {goalAutoMessage}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          模板会按第②步勾选的模块自动拼装（如未勾手写过程，提示词中不会提
          笔迹）；全文见「学情分析提示词」文档。
        </p>
      </fieldset>

      <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <label
          htmlFor="export-custom-prompt"
          className="text-xs font-semibold text-foreground"
        >
          教师附加要求（可选，追加在 prompt.md 的「教师附加要求」段）
        </label>
        <textarea
          id="export-custom-prompt"
          className="min-h-24 w-full rounded-lg border border-[var(--border-control)] bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          value={customPrompt}
          onChange={(e) => onCustomPromptChange(e.target.value)}
          maxLength={LEARNING_PACK_CUSTOM_PROMPT_MAX}
          placeholder="例如：侧重有理数运算的薄弱点；输出按知识点分组；额外给一份家长版简述。"
        />
        <p aria-live="polite" className="text-xs text-muted-foreground tabular-nums">
          {customPrompt.length} / {LEARNING_PACK_CUSTOM_PROMPT_MAX} 字
        </p>
      </div>
    </section>
  );
}

// ---------- 第④步：隐私 ----------

function StepPrivacy({
  anonymize,
  onAnonymizeChange,
}: {
  anonymize: boolean;
  onAnonymizeChange: (anonymize: boolean) => void;
}) {
  const [confirmRealName, setConfirmRealName] = useState(false);

  function handleRealNameToggle(checked: boolean): void {
    if (checked) {
      setConfirmRealName(true);
      return;
    }
    onAnonymizeChange(true);
  }

  return (
    <section aria-label="第④步 隐私选项" className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <p className="text-sm font-semibold text-foreground">
          化名导出（默认开启）
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          学生在数据包中以「学生A、学生B…」称呼（按第①步勾选顺序编号），
          化名与真实姓名的对照只写进 zip 里的 映射.txt，仅保存在老师本地、
          不交给 AI。化名不等于图像脱敏——手写笔迹中可能出现真实姓名，请导出前在第⑤步预览图片确认。
        </p>
      </div>

      <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-sm shadow-[var(--card-shadow)] outline-none select-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-primary"
          checked={!anonymize}
          onChange={(e) => handleRealNameToggle(e.target.checked)}
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">包含真实姓名</span>
          <span className="text-xs text-muted-foreground">
            关闭化名：pack.json、summary.md 与手写文件名将包含学生真实姓名
          </span>
        </span>
      </label>

      <p className="flex items-start gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/50 px-3.5 py-2.5 text-xs text-muted-foreground">
        <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        无论是否化名，你的批注评语一律按原文收录（可能包含学生姓名），数据包
        内已注明这一口径；请确认将要上传数据包的 AI 服务可被信任。
      </p>

      {confirmRealName && (
        <Dialog
          open
          onOpenChange={(open) =>
            open ? undefined : setConfirmRealName(false)
          }
        >
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <TriangleAlert aria-hidden className="size-4" />
                确认在数据包中包含真实姓名？
              </DialogTitle>
              <DialogDescription>
                开启后，导出的 pack.json、summary.md 与手写图片文件名都会包含
                学生的真实姓名，并随整个 zip 交给 AI 服务。此操作无法在导出后
                撤回，建议仅在学生本人或家长知情同意时使用。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 px-5"
                onClick={() => setConfirmRealName(false)}
              >
                仍使用化名
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 px-5"
                onClick={() => {
                  setConfirmRealName(false);
                  onAnonymizeChange(false);
                }}
              >
                确认包含真实姓名
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

// ---------- 第⑤步：预览与下载 ----------

function StepPreview({
  previewMutation,
  previewBuildError,
  studentCount,
  courseName,
  assignmentTitle,
  moduleSummary,
  downloading,
  downloadedFile,
  downloadError,
  onRetryPreview,
  onDownload,
  onFinish,
}: {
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
}) {
  const { isEvidenceDownloadUrl } = usePortalClients();
  const data: LearningPackPreviewData | undefined = previewMutation.data;
  const overLimit = data?.overLimit === true;
  const shownEvidenceImages =
    data?.evidenceImages.slice(0, EVIDENCE_THUMB_LIMIT) ?? [];
  const hiddenEvidenceCount =
    (data?.evidenceImages.length ?? 0) - shownEvidenceImages.length;

  return (
    <section aria-label="第⑤步 预览与下载" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-sm shadow-[var(--card-shadow)]">
        <p className="font-medium">
          范围：{studentCount} 名学生
          {courseName !== null && ` · 课程「${courseName}」`}
          {assignmentTitle !== null && ` · 作业「${assignmentTitle}」`}
        </p>
        <p className="text-xs text-muted-foreground">内容：{moduleSummary}</p>
      </div>

      {previewMutation.isPending && (
        <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="size-4 animate-spin" />
          正在生成文件清单…
        </p>
      )}

      {previewMutation.isError && (
        <ErrorRetry
          className="flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4"
          title="预览加载失败"
          message={
            previewMutation.error instanceof Error
              ? previewMutation.error.message
              : "网络异常，请稍后重试"
          }
          retryLabel="重新预览"
          onRetry={onRetryPreview}
        />
      )}

      {previewBuildError !== null && (
        <ErrorRetry
          className="flex flex-col items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4"
          title="预览加载失败"
          message={previewBuildError}
          retryLabel="重新预览"
          onRetry={onRetryPreview}
        />
      )}

      {data !== undefined && (
        <>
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

          {data.evidenceImages && data.evidenceImages.length > 0 && (
            <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold">
                  手写证据图片（共 {data.evidenceImages.length} 项）
                </h2>
                <p className="text-xs text-muted-foreground">
                  点击图片可在新标签页查看原图；手写笔迹可能含真实姓名
                </p>
              </div>
              <ul
                aria-label="手写证据图片预览"
                className="flex max-h-72 flex-col gap-2 overflow-y-auto rounded-lg border border-[var(--border-hairline)] p-2"
              >
                {shownEvidenceImages.map((img) => (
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

                    {img.state === "ready" &&
                    isEvidenceDownloadUrl(img.downloadUrl) ? (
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
                        <TriangleAlert
                          aria-hidden
                          className="size-4 shrink-0"
                        />
                        <span>缺失：{img.reason ?? "图片未生成或丢失"}</span>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {hiddenEvidenceCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  其余 {hiddenEvidenceCount} 项请在下载数据包后查看
                </p>
              )}
            </div>
          )}

          {overLimit ? (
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
              {data.hint !== null && (
                <p className="text-xs text-muted-foreground">
                  服务端提示：{data.hint}
                </p>
              )}
            </div>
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

          {downloadedFile !== null ? (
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
          ) : (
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
          )}
        </>
      )}
    </section>
  );
}
