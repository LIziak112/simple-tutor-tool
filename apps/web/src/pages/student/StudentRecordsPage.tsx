import { History, SearchX } from "lucide-react";
import { useMemo } from "react";
import { useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  DEFAULT_STUDENT_RECORDS_URL_STATE,
  hasActiveRecordsFilters,
  parseStudentRecordsUrl,
  StudentRecordsFilters,
  type StudentRecordsUrlState,
  studentRecordsApiParams,
  studentRecordsUrlQuery,
} from "@/features/student/records-filters";
import {
  RecordCard,
  RecordsPagination,
} from "@/features/student/records-views";
import {
  useStudentAssignments,
  useStudentCourses,
} from "@/features/student/student-queries";
import {
  STUDENT_RECORDS_PAGE_SIZE,
  useStudentRecords,
} from "@/features/student/student-records-queries";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentPageHeader,
  StudentSectionLink,
} from "@/features/student/student-ui";
import { useRecordsReadingPosition } from "@/features/student/use-records-reading-position";

function RecordsEmpty({ filtered }: { filtered: boolean }) {
  const routes = usePortalRoutes();

  return filtered ? (
    <StudentEmptyState
      icon={<SearchX />}
      title="当前筛选下没有记录"
      description="换一组筛选条件（或点「清除筛选」）再看看。"
    />
  ) : (
    <StudentEmptyState
      icon={<History />}
      title="还没有作答记录"
      description="做过的作业和课程练习（包括进行中的）都会汇总在这里，先去首页看看有什么待完成的作业吧。"
      action={
        <StudentSectionLink to={routes.learning("home")}>
          回首页看作业
        </StudentSectionLink>
      }
    />
  );
}

export default function StudentRecordsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(
    () => parseStudentRecordsUrl(searchParams),
    [searchParams],
  );

  const coursesQuery = useStudentCourses();
  const assignmentsQuery = useStudentAssignments();
  const recordsQuery = useStudentRecords(
    studentRecordsApiParams(state, STUDENT_RECORDS_PAGE_SIZE),
  );

  function applyPatch(patch: Partial<StudentRecordsUrlState>): void {
    void setSearchParams(
      studentRecordsUrlQuery({ ...state, ...patch, offset: 0 }),
    );
  }

  function resetFilters(): void {
    void setSearchParams(
      studentRecordsUrlQuery({
        ...state,
        sourceType: DEFAULT_STUDENT_RECORDS_URL_STATE.sourceType,
        courseId: null,
        assignmentId: null,
        status: DEFAULT_STUDENT_RECORDS_URL_STATE.status,
        from: "",
        to: "",
        offset: 0,
      }),
    );
  }

  const total = recordsQuery.data?.total ?? 0;
  const rememberRecord = useRecordsReadingPosition(
    searchParams,
    recordsQuery.data !== undefined,
  );

  return (
    <PageShellContainer
      as="section"
      width="standard"
      aria-labelledby="records-title"
      className="flex flex-col gap-5 pb-6"
      onClickCapture={(event) => {
        if (!(event.target instanceof Element)) return;
        const link = event.target.closest<HTMLElement>("[data-record-attempt]");
        if (link?.dataset.recordAttempt)
          rememberRecord(link.dataset.recordAttempt);
      }}
    >
      <StudentPageHeader
        icon={<History />}
        title="我的记录"
        titleId="records-title"
        description={
          recordsQuery.data
            ? `按时间汇总全部作业、课程练习与错题重练记录（共 ${total} 条）。`
            : "按时间汇总全部作业、课程练习与错题重练记录。"
        }
      />

      <StudentRecordsFilters
        state={state}
        courses={coursesQuery.data?.courses ?? []}
        assignments={assignmentsQuery.data?.assignments ?? []}
        onPatch={applyPatch}
        onReset={resetFilters}
      />

      {recordsQuery.isPending ? (
        <StudentListSkeleton label="正在加载我的记录" />
      ) : null}

      {recordsQuery.isError ? (
        <StudentErrorPanel
          title="记录加载失败"
          message={
            recordsQuery.error instanceof Error
              ? recordsQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void recordsQuery.refetch()}
        />
      ) : null}

      {recordsQuery.data &&
        (recordsQuery.data.records.length === 0 ? (
          <RecordsEmpty filtered={hasActiveRecordsFilters(state)} />
        ) : (
          <ol className="flex flex-col gap-2.5">
            {recordsQuery.data.records.map((row) => (
              <RecordCard key={row.attemptId} row={row} sort={state.sort} />
            ))}
          </ol>
        ))}

      {recordsQuery.data &&
        recordsQuery.data.records.length === 0 &&
        state.offset > 0 && (
          <Button
            variant="outline"
            className="min-h-10 w-fit"
            onClick={() =>
              void setSearchParams(
                studentRecordsUrlQuery({ ...state, offset: 0 }),
              )
            }
          >
            返回第一页
          </Button>
        )}

      {recordsQuery.data !== undefined &&
        recordsQuery.data.records.length > 0 && (
          <RecordsPagination
            offset={state.offset}
            limit={STUDENT_RECORDS_PAGE_SIZE}
            total={total}
            onOffsetChange={(offset) =>
              void setSearchParams(studentRecordsUrlQuery({ ...state, offset }))
            }
          />
        )}
    </PageShellContainer>
  );
}
