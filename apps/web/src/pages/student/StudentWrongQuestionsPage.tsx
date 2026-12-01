import {
  BookX,
  Filter,
  ListChecks,
  PartyPopper,
  TriangleAlert,
  Trophy,
} from "lucide-react";
import { useMemo } from "react";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { useStudentCourses } from "@/features/student/student-queries";
import { useStudentWrongQuestions } from "@/features/student/student-records-queries";
import {
  StudentEmptyState,
  StudentPageHeader,
} from "@/features/student/student-ui";
import { useWrongBookFilterState } from "@/features/student/use-wrong-book-filter-state";
import { useWrongPracticeLauncher } from "@/features/student/use-wrong-practice-launcher";
import type { WrongMasteryStandard } from "@/features/student/wrong-mastery";
import {
  groupCountLabel,
  WrongCourseSelect,
  WrongFilterBar,
  WrongGroupSelectAll,
  WrongGroupSwitch,
  WrongPracticeButton,
  WrongQuestionItem,
  WrongQuestionRow,
  WrongSelectionBar,
  WrongTabSwitch,
} from "@/features/student/wrong-questions-ui";

function groupIdOf(key: string): string {
  const encoded = encodeURIComponent(key).replace(/[^a-zA-Z0-9]/g, "");
  return `wrong-group-${encoded === "" ? "unknown" : encoded}`;
}

function WrongSkeleton() {
  return (
    <div
      role="status"
      aria-label="正在加载错题本"
      className="flex flex-col gap-3"
    >
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="h-14 animate-pulse rounded-2xl border border-border bg-muted/60"
        />
      ))}
      <p className="text-sm text-muted-foreground">正在加载错题本…</p>
    </div>
  );
}

function WrongEmpty({
  tab,
  standard,
  hasAnyQuestion,
  courseFilterActive,
  compositeFilterActive,
  onClearAllFilters,
}: {
  tab: "pending" | "conquered";
  standard: WrongMasteryStandard;
  hasAnyQuestion: boolean;
  courseFilterActive: boolean;
  compositeFilterActive: boolean;
  onClearAllFilters: () => void;
}) {
  const standardText = standard === "lenient" ? "做对 1 次" : "连续做对 2 次";
  if (!hasAnyQuestion) {
    return (
      <StudentEmptyState
        icon={<PartyPopper />}
        title="还没有错题"
        description="做错的题会自动收进这里（等待老师批改的题先不算）；做对的题永远不删，攻克后随时可以回来翻看。"
      />
    );
  }
  if (courseFilterActive || compositeFilterActive) {
    if (!compositeFilterActive) {
      return (
        <StudentEmptyState
          icon={<Filter />}
          title={
            tab === "pending"
              ? "这门课暂无待复习的错题"
              : "这门课暂无已攻克的错题"
          }
          description="可以换一门课程试试，或改选「全部课程」。"
        />
      );
    }
    return (
      <StudentEmptyState
        icon={<Filter />}
        title="当前筛选下没有错题"
        description="换一组筛选条件试试，或清除全部筛选看完整错题本。"
        action={
          <Button
            variant="outline"
            className="min-h-11"
            onClick={onClearAllFilters}
          >
            清除全部筛选
          </Button>
        }
      />
    );
  }
  return (
    <StudentEmptyState
      icon={tab === "pending" ? <PartyPopper /> : <Trophy />}
      title={
        tab === "pending" ? "当前没有需要复习的错题" : "还没有攻克过的错题"
      }
      description={
        tab === "pending"
          ? `按当前攻克标准（${standardText}），做错的题达标后就移进「已攻克」。`
          : `按当前攻克标准（${standardText}）还没有攻克的错题；可以把标准调成「做对 1 次」试试，或再去练习里做对一次。`
      }
    />
  );
}

function MasteryStandardPicker({
  standard,
  onChange,
}: {
  standard: WrongMasteryStandard;
  onChange: (standard: WrongMasteryStandard) => void;
}) {
  return (
    <fieldset
      aria-label="攻克标准"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-3"
    >
      <span className="text-sm text-muted-foreground">算作攻克：</span>
      <Button
        variant={standard === "strict" ? "secondary" : "ghost"}
        className={
          standard === "strict"
            ? "min-h-11 px-3 text-primary"
            : "min-h-11 px-3 text-muted-foreground"
        }
        aria-pressed={standard === "strict"}
        onClick={() => onChange("strict")}
      >
        连续做对 2 次（默认）
      </Button>
      <Button
        variant={standard === "lenient" ? "secondary" : "ghost"}
        className={
          standard === "lenient"
            ? "min-h-11 px-3 text-primary"
            : "min-h-11 px-3 text-muted-foreground"
        }
        aria-pressed={standard === "lenient"}
        onClick={() => onChange("lenient")}
      >
        做对 1 次
      </Button>
      <span className="text-xs text-muted-foreground">
        只在这台设备上生效。
      </span>
    </fieldset>
  );
}

export default function StudentWrongQuestionsPage() {
  const listQuery = useStudentWrongQuestions({ includeResolved: true });
  const coursesQuery = useStudentCourses();
  const courses = useMemo(
    () =>
      (coursesQuery.data?.courses ?? []).map(({ id, name }) => ({ id, name })),
    [coursesQuery.data],
  );
  const questions = listQuery.data?.questions ?? [];

  const filter = useWrongBookFilterState(questions);
  const launcher = useWrongPracticeLauncher({
    courseId: filter.state.courseId,
    groupMode: filter.state.group,
    courses,
    questions,
    tabQuestions: filter.tabQuestions,
    selectedIds: filter.selectedIds,
  });

  return (
    <PageShellContainer
      as="section"
      width="standard"
      aria-labelledby="wrong-title"
      className="flex flex-col gap-4"
    >
      <StudentPageHeader
        icon={<BookX />}
        title="错题本"
        titleId="wrong-title"
        description="做错的题会自动收进来；做对了也不会删，攻克后随时可以回来翻看。"
        actions={
          !filter.selecting && (
            <div className="flex flex-wrap items-center gap-2">
              <Button className="min-h-11 px-5" onClick={filter.enterSelecting}>
                <ListChecks aria-hidden className="size-4" />
                选题重练
              </Button>
              <WrongPracticeButton
                label="重练全部"
                count={filter.tabQuestions.length}
                loading={launcher.practiceScope === "all"}
                onPractice={() =>
                  launcher.practiceQuestions("all", filter.tabQuestions, null)
                }
              />
            </div>
          )
        }
      />

      <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-3 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <WrongTabSwitch
            tab={filter.state.tab}
            pendingCount={filter.pending.length}
            conqueredCount={filter.conquered.length}
            onSelect={(tab) => filter.applyPatch({ tab })}
          />
          <div className="flex flex-wrap items-center gap-2">
            <WrongGroupSwitch
              group={filter.state.group}
              onSelect={(group) => filter.applyPatch({ group })}
            />
            <WrongCourseSelect
              courseId={filter.state.courseId}
              courses={courses}
              coursesPending={coursesQuery.isPending}
              onChange={(courseId) => filter.applyPatch({ courseId })}
            />
          </div>
        </div>
        <WrongFilterBar
          knowledge={filter.state.knowledge}
          days={filter.state.days}
          wrongMin={filter.state.wrongMin}
          knowledgeOptions={filter.knowledgeOptions}
          onChange={(patch) =>
            filter.applyPatch(patch, {
              replace: patch.days !== undefined || patch.wrongMin !== undefined,
            })
          }
          onClearAll={filter.clearAllFilters}
        />
        <MasteryStandardPicker
          standard={filter.standard}
          onChange={filter.changeStandard}
        />
        {filter.state.group === "knowledge" && (
          <p className="text-xs text-muted-foreground">
            多考点的题按第一个考点归组（完整考点清单在展开卡内）。
          </p>
        )}
      </div>

      {listQuery.isPending && <WrongSkeleton />}

      {listQuery.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-2xl border border-red-200 bg-card p-5 dark:border-red-500/30"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            错题本加载失败
          </p>
          <p className="text-sm text-muted-foreground">
            {listQuery.error instanceof Error
              ? listQuery.error.message
              : "网络异常，请稍后重试"}
          </p>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => void listQuery.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {launcher.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-2xl border border-red-200 bg-card p-5 dark:border-red-500/30"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            重练组卷失败
          </p>
          <p className="text-sm text-muted-foreground">
            {launcher.error instanceof Error
              ? launcher.error.message
              : "网络异常，请稍后重试"}
            ；题目状态可能有变化，重试前也可以刷新错题本。
          </p>
          <div className="flex flex-wrap gap-2">
            {launcher.canRetryLast && (
              <Button
                variant="default"
                className="min-h-11"
                onClick={launcher.retryLastPractice}
              >
                重试
              </Button>
            )}
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => void listQuery.refetch()}
            >
              刷新错题本
            </Button>
          </div>
        </div>
      )}

      {listQuery.data &&
        (filter.tabQuestions.length === 0 ? (
          <WrongEmpty
            tab={filter.state.tab}
            standard={filter.standard}
            hasAnyQuestion={questions.length > 0}
            courseFilterActive={filter.state.courseId !== null}
            compositeFilterActive={filter.compositeFilterActive}
            onClearAllFilters={filter.clearAllFilters}
          />
        ) : (
          filter.groups.map((group) => (
            <section
              key={group.key}
              aria-labelledby={groupIdOf(group.key)}
              className="flex flex-col gap-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2
                  id={groupIdOf(group.key)}
                  aria-label={`${group.title} · ${groupCountLabel(filter.state.tab, group.questions.length)}`}
                  className="flex flex-wrap items-center gap-2 text-sm font-semibold before:h-4 before:w-1 before:rounded-full before:bg-primary"
                >
                  <span className="min-w-0 truncate">{group.title}</span>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                    {groupCountLabel(filter.state.tab, group.questions.length)}
                  </span>
                </h2>
                {filter.selecting ? (
                  <WrongGroupSelectAll
                    count={group.questions.length}
                    allSelected={group.questions.every((question) =>
                      filter.selectedIds.has(question.questionId),
                    )}
                    onToggle={() =>
                      filter.toggleSelectedIds(
                        group.questions.map((question) => question.questionId),
                      )
                    }
                  />
                ) : (
                  <WrongPracticeButton
                    compact
                    label="重练本组"
                    count={group.questions.length}
                    loading={launcher.practiceScope === `group:${group.key}`}
                    onPractice={() =>
                      launcher.practiceQuestions(
                        `group:${group.key}`,
                        group.questions,
                        group.title,
                      )
                    }
                  />
                )}
              </div>
              <ul className="flex flex-col gap-2">
                {group.questions.map((question) => {
                  const checked = filter.selectedIds.has(question.questionId);
                  const expanded =
                    !filter.selecting &&
                    filter.expandedId === question.questionId;
                  return (
                    <li
                      key={question.questionId}
                      className="flex flex-col gap-2"
                    >
                      <WrongQuestionRow
                        question={question}
                        expanded={expanded}
                        onToggle={
                          filter.selecting
                            ? () =>
                                filter.toggleSelectedIds([question.questionId])
                            : () =>
                                filter.setExpandedId(
                                  expanded ? null : question.questionId,
                                )
                        }
                        selection={filter.selecting ? { checked } : undefined}
                      />
                      {expanded && <WrongQuestionItem question={question} />}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        ))}

      {filter.selecting && (
        <WrongSelectionBar
          selectedCount={filter.selectedCount}
          otherTabCount={filter.selectedCount - filter.visibleSelectedCount}
          allVisibleSelected={filter.allVisibleSelected}
          visibleCount={filter.tabQuestions.length}
          loading={launcher.practiceScope === "selection"}
          onToggleSelectAllVisible={() =>
            filter.toggleSelectedIds(
              filter.tabQuestions.map((question) => question.questionId),
            )
          }
          onPractice={launcher.practiceSelected}
          onCancel={filter.exitSelecting}
        />
      )}
    </PageShellContainer>
  );
}
