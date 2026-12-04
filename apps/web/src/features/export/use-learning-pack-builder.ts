import {
  LEARNING_PACK_DAYS_DEFAULT,
  LEARNING_PACK_MAX_LECTURES,
  type LearningPackExportRequest,
  type LearningPackGoal,
  learningPackExportRequestSchema,
  NOTE_PHASE_LABELS,
  NOTE_PHASE_ORDER,
  type NotePhase,
} from "@tutor/contract";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { z } from "zod";
import { useTeacherAssignments } from "@/features/assignments/assignment-queries";
import { useTeacherCourses } from "@/features/courses/course-queries";
import { useLibraryLectures } from "@/features/library/library-queries";
import type { OutlineItem } from "@/features/markdown/outline";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { useStudents } from "@/features/students/student-queries";
import { useLearningPackPreview } from "./export-queries";

/** 时间范围快捷项（与学情页 AnalyticsFilterBar 同组，默认 30 天） */
export const DAYS_OPTIONS = [
  { value: 7, label: "最近 7 天" },
  { value: 30, label: "最近 30 天" },
  { value: 90, label: "最近 90 天" },
  { value: "all", label: "全部" },
] as const;

export type DaysValue = (typeof DAYS_OPTIONS)[number]["value"];

function requestBuildErrorTextOf(err: unknown): string {
  if (err instanceof z.ZodError) {
    return `请求组装失败：${err.issues[0]?.message ?? "参数不合法"}`;
  }
  return err instanceof Error ? err.message : "请求组装失败，请稍后重试";
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** ⑤步顶部与右侧实时摘要共用：本次导出内容概要 */
function moduleSummaryText(modules: {
  lectures: number;
  questionLevel: "stem" | "answer" | "solution" | null;
  responses: boolean;
  summaries: boolean;
  ink: boolean;
  traces: boolean;
  evidence?: boolean;
  evidencePhases?: readonly NotePhase[];
}): string {
  const parts: string[] = [];
  if (modules.lectures > 0) parts.push(`讲义 ${modules.lectures} 篇`);
  if (modules.questionLevel !== null) {
    parts.push(
      modules.questionLevel === "stem"
        ? "题目（仅题干）"
        : modules.questionLevel === "answer"
          ? "题目（含参考答案）"
          : "题目（含解析）",
    );
  }
  if (modules.responses) parts.push("逐题作答与评语");
  if (modules.summaries) parts.push("作答汇总");
  if (modules.traces) parts.push("学习痕迹");
  if (modules.ink) parts.push("手写 PNG");
  if (modules.evidence) {
    const phaseNames = (modules.evidencePhases ?? ["scratch"]).map(
      (p) => NOTE_PHASE_LABELS[p],
    );
    parts.push(`手写证据（${phaseNames.join("/")}）`);
  }
  return parts.length > 0 ? parts.join(" · ") : "（未勾选任何内容模块）";
}

/**
 * 「导出给 AI」五步向导无头状态机（Wave 3 Slice 3A 行为不变抽离）：
 * 承载学习包契约拼装、证据阶段守卫（闸门 F1/F7/F8）、离开保护与下载动作。
 */
export function useLearningPackBuilder(initialStudentId: string | null) {
  const routes = usePortalRoutes();
  const { downloadLearningPackApi } = usePortalClients();
  const navigate = useNavigate();

  const studentsQuery = useStudents(true);
  const coursesQuery = useTeacherCourses(false);
  const assignmentsQuery = useTeacherAssignments(undefined, true);
  const lecturesQuery = useLibraryLectures({});
  const previewMutation = useLearningPackPreview();

  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  const initialStudentIds = useMemo(
    () => (initialStudentId !== null ? [initialStudentId] : []),
    [initialStudentId],
  );
  const [studentIds, setStudentIds] = useState<string[]>(initialStudentIds);
  const [courseId, setCourseId] = useState("");
  const [assignmentId, setAssignmentId] = useState("");
  const [days, setDays] = useState<DaysValue>(LEARNING_PACK_DAYS_DEFAULT);
  const [lecturePicks, setLecturePicks] = useState<
    ReadonlyMap<string, Set<number>>
  >(new Map());
  const [questionLevel, setQuestionLevel] = useState<
    "stem" | "answer" | "solution" | null
  >(null);
  const [responses, setResponses] = useState(false);
  const [summaries, setSummaries] = useState(false);
  const [ink, setInk] = useState(false);
  const [traces, setTraces] = useState(false);
  const [goal, setGoal] = useState<LearningPackGoal>("diagnose-weakness");
  const [customPrompt, setCustomPrompt] = useState("");
  const [anonymize, setAnonymize] = useState(true);

  const [evidenceEnabled, setEvidenceEnabled] = useState(false);
  const [evidencePhases, setEvidencePhases] = useState<NotePhase[]>([
    "scratch",
  ]);
  const [goalAutoMessage, setGoalAutoMessage] = useState<string | null>(null);
  const [evidenceBlockedMessage, setEvidenceBlockedMessage] = useState<
    string | null
  >(null);

  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadedFile, setDownloadedFile] = useState<string | null>(null);
  const [previewBuildError, setPreviewBuildError] = useState<string | null>(
    null,
  );
  const [confirmExit, setConfirmExit] = useState(false);

  const completed = downloadedFile !== null;

  const dirty =
    !arraysEqual(studentIds, initialStudentIds) ||
    courseId !== "" ||
    assignmentId !== "" ||
    days !== LEARNING_PACK_DAYS_DEFAULT ||
    lecturePicks.size > 0 ||
    questionLevel !== null ||
    responses ||
    summaries ||
    ink ||
    traces ||
    evidenceEnabled ||
    !arraysEqual(evidencePhases, ["scratch"]) ||
    goal !== "diagnose-weakness" ||
    customPrompt.trim().length > 0 ||
    !anonymize;

  useEffect(() => {
    if (!dirty || completed) return;
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty, completed]);

  function requestExit(): void {
    if (downloading) return;
    if (dirty && !completed) {
      setConfirmExit(true);
      return;
    }
    navigate(routes.management("insights"));
  }

  function buildRequest(
    options: { asOf?: string } = {},
  ): LearningPackExportRequest {
    const normalizedPhases = NOTE_PHASE_ORDER.filter((p) =>
      evidencePhases.includes(p),
    );
    return learningPackExportRequestSchema.parse({
      ...(evidenceEnabled || goal === "per-question-review"
        ? { packVersion: 2 }
        : {}),
      scope: {
        ...(studentIds.length > 0 ? { studentIds } : {}),
        ...(courseId !== "" ? { courseId } : {}),
        ...(assignmentId !== "" ? { assignmentId } : {}),
        days,
      },
      modules: {
        lectures: [...lecturePicks.entries()].map(([lectureId, sections]) => ({
          lectureId,
          sectionIndexes: [...sections].sort((a, b) => a - b),
        })),
        ...(questionLevel !== null ? { questions: questionLevel } : {}),
        responses,
        summaries,
        ink,
        traces,
        ...(evidenceEnabled
          ? {
              evidence: true,
              evidencePhases: normalizedPhases,
            }
          : {}),
      },
      goal,
      privacy: { anonymize },
      ...(customPrompt.trim().length > 0
        ? { customPrompt: customPrompt.trim() }
        : {}),
      ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
    });
  }

  const hasContentModule =
    lecturePicks.size > 0 ||
    questionLevel !== null ||
    responses ||
    summaries ||
    traces;

  const nextDisabled =
    step === 1
      ? studentIds.length === 0
      : step === 2
        ? !hasContentModule || (evidenceEnabled && !responses)
        : false;

  function goToPreview(): void {
    previewMutation.reset();
    setPreviewBuildError(null);
    try {
      previewMutation.mutate(buildRequest());
    } catch (err) {
      setPreviewBuildError(requestBuildErrorTextOf(err));
    }
    setStep(5);
  }

  function handleNext(): void {
    if (step === 4) {
      goToPreview();
      return;
    }
    setStep((step + 1) as 2 | 3 | 4);
  }

  async function handleDownload(): Promise<void> {
    if (downloading || previewMutation.data?.overLimit === true) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const request = buildRequest(
        previewMutation.data?.asOf !== undefined
          ? { asOf: previewMutation.data.asOf }
          : {},
      );
      const filename = await downloadLearningPackApi(request);
      setDownloadedFile(filename);
    } catch (err) {
      setDownloadError(
        err instanceof z.ZodError
          ? requestBuildErrorTextOf(err)
          : err instanceof Error
            ? err.message
            : "下载失败，请稍后重试",
      );
    } finally {
      setDownloading(false);
    }
  }

  function handleEvidenceToggle(checked: boolean): void {
    if (!checked && goal === "per-question-review") {
      setEvidenceBlockedMessage("逐题评析依赖证据附件，请先改选其他任务目标");
      return;
    }
    setEvidenceBlockedMessage(null);
    setEvidenceEnabled(checked);
    if (checked && evidencePhases.length === 0) {
      setEvidencePhases(["scratch"]);
    }
  }

  function handleTogglePhase(phase: NotePhase, checked: boolean): void {
    if (checked) {
      setEvidencePhases((prev) =>
        prev.includes(phase) ? prev : [...prev, phase],
      );
    } else {
      if (evidencePhases.length <= 1 && evidencePhases.includes(phase)) {
        return;
      }
      setEvidencePhases((prev) => prev.filter((p) => p !== phase));
    }
  }

  function handleGoalChange(newGoal: LearningPackGoal): void {
    setGoal(newGoal);
    if (newGoal === "per-question-review") {
      const autoEvidence = !evidenceEnabled;
      const autoResponses = !responses;
      if (autoEvidence) {
        setEvidenceEnabled(true);
        if (evidencePhases.length === 0) {
          setEvidencePhases(["scratch"]);
        }
      }
      if (autoResponses) {
        setResponses(true);
      }
      if (autoEvidence || autoResponses) {
        setGoalAutoMessage(
          "逐题评析需要 v2 证据附件与逐题作答，已自动开启并勾选",
        );
      }
    } else {
      setGoalAutoMessage(null);
      setEvidenceBlockedMessage(null);
    }
  }

  function toggleStudent(id: string, checked: boolean): void {
    setStudentIds((prev) =>
      checked ? [...prev, id] : prev.filter((v) => v !== id),
    );
  }

  function toggleLecture(lectureId: string, picked: boolean): void {
    setLecturePicks((prev) => {
      const next = new Map(prev);
      if (picked) {
        if (next.size >= LEARNING_PACK_MAX_LECTURES && !next.has(lectureId)) {
          return prev;
        }
        next.set(lectureId, new Set());
      } else {
        next.delete(lectureId);
      }
      return next;
    });
  }

  function toggleSection(
    lectureId: string,
    index: number,
    checked: boolean,
  ): void {
    setLecturePicks((prev) => {
      const next = new Map(prev);
      const sections = new Set(next.get(lectureId) ?? []);
      if (checked) {
        sections.add(index);
      } else {
        sections.delete(index);
      }
      next.set(lectureId, sections);
      return next;
    });
  }

  function setAllSections(
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ): void {
    setLecturePicks((prev) => {
      const next = new Map(prev);
      next.set(
        lectureId,
        checked ? new Set(outline.map((_, i) => i)) : new Set(),
      );
      return next;
    });
  }

  const courseName =
    coursesQuery.data?.courses.find((c) => c.id === courseId)?.name ?? null;
  const assignmentTitle =
    assignmentsQuery.data?.assignments.find((a) => a.id === assignmentId)
      ?.title ?? null;

  const currentModuleSummary = moduleSummaryText({
    lectures: lecturePicks.size,
    questionLevel,
    responses,
    summaries,
    ink,
    traces,
    evidence: evidenceEnabled,
    evidencePhases,
  });

  return {
    routes,
    navigate,
    studentsQuery,
    coursesQuery,
    assignmentsQuery,
    lecturesQuery,
    previewMutation,
    step,
    setStep,
    studentIds,
    courseId,
    setCourseId,
    assignmentId,
    setAssignmentId,
    days,
    setDays,
    lecturePicks,
    questionLevel,
    setQuestionLevel,
    responses,
    setResponses,
    summaries,
    setSummaries,
    ink,
    setInk,
    traces,
    setTraces,
    goal,
    customPrompt,
    setCustomPrompt,
    anonymize,
    setAnonymize,
    evidenceEnabled,
    evidencePhases,
    goalAutoMessage,
    evidenceBlockedMessage,
    downloading,
    downloadError,
    downloadedFile,
    previewBuildError,
    confirmExit,
    setConfirmExit,
    nextDisabled,
    courseName,
    assignmentTitle,
    currentModuleSummary,
    requestExit,
    goToPreview,
    handleNext,
    handleDownload,
    handleEvidenceToggle,
    handleTogglePhase,
    handleGoalChange,
    toggleStudent,
    toggleLecture,
    toggleSection,
    setAllSections,
  };
}
