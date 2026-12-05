import { arrayMove } from "@dnd-kit/sortable";
import { useEffect, useMemo, useState } from "react";
import {
  useCourseDetail,
  useTeacherCourses,
} from "@/features/courses/course-queries";
import {
  useLibraryFolders,
  useLibraryUnits,
} from "@/features/library/library-queries";
import { useStudents } from "@/features/students/student-queries";
import { usePracticeFeedbackSettings } from "@/features/teacher-settings/practice-feedback-queries";
import { ApiError } from "@/lib/api-response";
import { localInputToUtcIso } from "@/lib/time";
import { useCheckAssignment, useCreateAssignment } from "./assignment-queries";

/** 向导内一个可布置单元的展示数据（题数 + 题型分布，两个来源共用） */
export interface WizardUnit {
  unitId: string;
  title: string;
  questionCount: number;
  typeDistribution: Record<string, number>;
}

export type WizardFeedbackChoice =
  | "student_choice"
  | "after_submit"
  | "after_due";

interface RecipientSelection {
  mode: "exclude" | "include";
  ids: ReadonlySet<string>;
}

/**
 * 布置作业三步向导无头状态机（Wave 3 Slice 3A 行为不变抽离）：
 * 承载对象名单 CAS 冲突退回、课程/资源库单元合并、D15 已做过预检与多单元派发 payload。
 */
export function useAssignmentComposeWizard({
  initialCourseId,
  onClose,
}: {
  initialCourseId: string | null;
  onClose: () => void;
}) {
  const coursesQuery = useTeacherCourses(false);
  const studentsQuery = useStudents(false);
  const foldersQuery = useLibraryFolders();
  const libraryUnitsQuery = useLibraryUnits({});
  const practiceFeedbackQuery = usePracticeFeedbackSettings();
  const createMutation = useCreateAssignment();
  const checkMutation = useCheckAssignment();

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [courseId, setCourseId] = useState(initialCourseId ?? "");
  const [selection, setSelection] = useState<RecipientSelection>(() => ({
    mode: initialCourseId ? "exclude" : "include",
    ids: new Set(),
  }));
  const [selectedUnitIds, setSelectedUnitIds] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [dueLocal, setDueLocal] = useState("");
  const [unitGrouping, setUnitGrouping] = useState<"separate" | "merged">(
    "separate",
  );
  const defaultFeedbackChoice: WizardFeedbackChoice =
    practiceFeedbackQuery.data?.practiceFeedbackPolicy === "after_attempt"
      ? "after_submit"
      : "student_choice";
  const [manualFeedbackChoice, setManualFeedbackChoice] =
    useState<WizardFeedbackChoice | null>(null);
  const feedbackChoice = manualFeedbackChoice ?? defaultFeedbackChoice;
  const setFeedbackChoice = (next: WizardFeedbackChoice) => {
    setManualFeedbackChoice(next);
  };
  const [allowRedo, setAllowRedo] = useState(true);

  const answerRelease =
    feedbackChoice === "after_due" ? "after_due" : "on_submit";
  const allowPerQuestionFeedback = feedbackChoice === "student_choice";

  const [tab, setTab] = useState<"course" | "library">("course");
  const [folderId, setFolderId] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const detailQuery = useCourseDetail(courseId);

  const followsRoster = selection.mode === "exclude";
  const studentIds = courseId
    ? new Set(
        detailQuery.data?.members
          .map((member) => member.studentId)
          .filter((id) =>
            followsRoster ? !selection.ids.has(id) : selection.ids.has(id),
          ),
      )
    : selection.ids;
  const rosterChanged =
    courseId !== "" &&
    detailQuery.data !== undefined &&
    !followsRoster &&
    selection.ids.size !== studentIds.size;

  useEffect(() => {
    if (rosterChanged && !createMutation.isPending) setStep(1);
  }, [rosterChanged, createMutation.isPending]);

  const libraryUnits = useMemo(
    () => libraryUnitsQuery.data?.units ?? [],
    [libraryUnitsQuery.data?.units],
  );
  const libraryUnitById = useMemo(
    () => new Map(libraryUnits.map((unit) => [unit.id, unit])),
    [libraryUnits],
  );
  const courseUnitItems = useMemo(
    () =>
      (detailQuery.data?.items ?? []).filter(
        (item) =>
          item.kind === "unit" &&
          item.status !== "deleted" &&
          item.status !== "no-questions",
      ),
    [detailQuery.data?.items],
  );

  const unitById = useMemo(() => {
    const map = new Map<string, WizardUnit>();
    for (const unit of libraryUnits) {
      map.set(unit.id, {
        unitId: unit.id,
        title: unit.title,
        questionCount: unit.questionCount,
        typeDistribution: unit.typeDistribution,
      });
    }
    for (const item of courseUnitItems) {
      if (item.refId === null) continue;
      map.set(item.refId, {
        unitId: item.refId,
        title: item.title,
        questionCount: item.questionCount ?? 0,
        typeDistribution:
          libraryUnitById.get(item.refId)?.typeDistribution ?? {},
      });
    }
    return map;
  }, [libraryUnits, courseUnitItems, libraryUnitById]);

  const selectedUnits = selectedUnitIds
    .map((id) => unitById.get(id))
    .filter((unit): unit is WizardUnit => unit !== undefined);
  const totalQuestions = selectedUnits.reduce(
    (sum, unit) => sum + unit.questionCount,
    0,
  );
  const mergedTypeEntries = useMemo(() => {
    const acc = new Map<string, number>();
    for (const unit of selectedUnits) {
      for (const [type, count] of Object.entries(unit.typeDistribution)) {
        acc.set(type, (acc.get(type) ?? 0) + count);
      }
    }
    return [...acc.entries()];
  }, [selectedUnits]);

  const courseName =
    coursesQuery.data?.courses.find((course) => course.id === courseId)?.name ??
    null;

  const activeTab = tab === "course" && courseId === "" ? "library" : tab;

  const dirty =
    studentIds.size > 0 ||
    selectedUnitIds.length > 0 ||
    title.trim().length > 0 ||
    dueLocal.length > 0 ||
    feedbackChoice !== defaultFeedbackChoice ||
    unitGrouping !== "separate";

  function requestClose(): void {
    if (createMutation.isPending) return;
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }

  function handleCourseChange(nextCourseId: string): void {
    createMutation.reset();
    setSelection(
      nextCourseId
        ? { mode: "exclude", ids: new Set() }
        : { mode: "include", ids: studentIds },
    );
    setCourseId(nextCourseId);
  }

  function toggleStudent(id: string, checked: boolean): void {
    setSelection((prev) => {
      const ids = new Set(prev.ids);
      if (prev.mode === "include" ? checked : !checked) {
        ids.add(id);
      } else {
        ids.delete(id);
      }
      return { mode: prev.mode, ids };
    });
  }

  function toggleUnit(unitId: string, checked: boolean): void {
    setSelectedUnitIds((prev) =>
      checked ? [...prev, unitId] : prev.filter((id) => id !== unitId),
    );
  }

  function moveUnit(index: number, offset: -1 | 1): void {
    setSelectedUnitIds((prev) => arrayMove(prev, index, index + offset));
  }

  function goToStep2(): void {
    createMutation.reset();
    setSelection({ mode: "include", ids: studentIds });
    setStep(2);
  }

  function goToStep3(): void {
    if (rosterChanged || studentIds.size === 0) return;
    checkMutation.reset();
    checkMutation.mutate({
      unitIds: selectedUnitIds,
      studentIds: [...studentIds],
    });
    setStep(3);
  }

  function handleSubmit(event: React.FormEvent): void {
    event.preventDefault();
    if (rosterChanged || studentIds.size === 0) return;
    if (answerRelease === "after_due" && dueLocal.length === 0) return;
    createMutation.mutate(
      {
        unitIds: selectedUnitIds,
        studentIds: [...studentIds],
        ...(courseId ? { courseId, requireCourseMembership: true } : {}),
        ...(title.trim().length > 0 ? { title: title.trim() } : {}),
        ...(dueLocal.length > 0 ? { dueAt: localInputToUtcIso(dueLocal) } : {}),
        answerRelease,
        allowPerQuestionFeedback,
        allowRedo,
        unitGrouping,
      },
      {
        onSuccess: onClose,
        onError: (error) => {
          if (
            error instanceof ApiError &&
            error.code === "COURSE_ROSTER_CHANGED"
          ) {
            void detailQuery.refetch();
            setStep(1);
          }
        },
      },
    );
  }

  const mutationError =
    createMutation.isError && createMutation.error instanceof ApiError
      ? createMutation.error.message
      : createMutation.isError
        ? "操作失败，请稍后重试"
        : null;

  const loadingBase = coursesQuery.isPending || studentsQuery.isPending;
  const rosterUnavailable = detailQuery.isFetching || detailQuery.isError;
  const rosterConflict =
    createMutation.error instanceof ApiError &&
    createMutation.error.code === "COURSE_ROSTER_CHANGED"
      ? createMutation.error.message
      : null;

  return {
    step,
    setStep,
    courseId,
    courseName,
    studentIds,
    selectedUnitIds,
    setSelectedUnitIds,
    selectedUnits,
    totalQuestions,
    mergedTypeEntries,
    title,
    setTitle,
    dueLocal,
    setDueLocal,
    unitGrouping,
    setUnitGrouping,
    feedbackChoice,
    setFeedbackChoice,
    allowRedo,
    setAllowRedo,
    activeTab,
    setTab,
    folderId,
    setFolderId,
    search,
    setSearch,
    confirmDiscard,
    setConfirmDiscard,
    coursesQuery,
    studentsQuery,
    foldersQuery,
    libraryUnitsQuery,
    detailQuery,
    libraryUnits,
    courseUnitItems,
    createMutation,
    checkMutation,
    mutationError,
    loadingBase,
    rosterUnavailable,
    rosterConflict,
    rosterChanged,
    requestClose,
    handleCourseChange,
    toggleStudent,
    toggleUnit,
    moveUnit,
    goToStep2,
    goToStep3,
    handleSubmit,
  };
}
