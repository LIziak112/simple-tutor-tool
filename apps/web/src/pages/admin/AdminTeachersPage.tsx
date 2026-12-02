import { useAdaptiveDeferredValue } from "@/lib/use-adaptive-deferred-value";
import type { AdminTeacherSummary } from "@tutor/contract";
import {
  Ban,
  BookOpenCheck,
  CircleCheck,
  KeyRound,
  PenLine,
  Search,
  ShieldCheck,
  ShieldOff,
  TriangleAlert,
  UserRound,
  UserRoundPlus,
} from "lucide-react";
import { useMemo, useState } from "react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  type ConfirmAction,
  ConfirmActionDialog,
  CreateTeacherDialog,
  type OneTimeValue,
  OneTimeValueDialog,
  RenameTeacherDialog,
  ResetPasswordDialog,
} from "@/features/admin/AdminTeacherDialogs";
import {
  useAdminTeachers,
  useDisableAdminTeacher,
  useEnableAdminTeacher,
  useUpdateAdminTeacher,
} from "@/features/admin/admin-queries";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import { formatCnTime } from "@/lib/time";

/**
 * /a/teachers 教师管理（v11 高密度两栏账号行 + 分段状态筛选）：
 * - 列表：登录名、「我」标注、「管理员」徽章、「个人学习」徽章、「正常/已禁用」状态标签、
 *   学生数、创建时间（北京时间）；
 * - 操作：创建（初始密码一次性展示）、改登录名、重置密码、禁用/启用、授予/撤销管理员；
 * - 「我」所在行：禁用与撤销管理员按钮置灰；「个人学习」账号不授予班级管理员。
 */
export function AdminTeachersPage() {
  const meQuery = useTeacherMe();
  const [statusFilter, setStatusFilter] = useState<
    "all" | "active" | "disabled"
  >("all");
  const [keyword, setKeyword] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [oneTime, setOneTime] = useState<OneTimeValue | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(
    null,
  );
  const [renameOf, setRenameOf] = useState<AdminTeacherSummary | null>(null);
  const [resetOf, setResetOf] = useState<AdminTeacherSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const teachersQuery = useAdminTeachers(statusFilter);
  const effectiveKeyword = useAdaptiveDeferredValue(
    keyword,
    teachersQuery.data?.teachers.length ?? 0,
  );
  const updateMutation = useUpdateAdminTeacher();
  const disableMutation = useDisableAdminTeacher();
  const enableMutation = useEnableAdminTeacher();

  const myId = meQuery.data?.id;

  const filtered = useMemo(() => {
    const list = teachersQuery.data?.teachers ?? [];
    const q = effectiveKeyword.trim();
    if (q.length === 0) return list;
    return list.filter((teacher) => teacher.loginName.includes(q));
  }, [teachersQuery.data, effectiveKeyword]);

  function showNotice(text: string): void {
    setNotice(text);
    window.setTimeout(() => {
      setNotice((current) => (current === text ? null : current));
    }, 4000);
  }

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={UserRound}
        title="教师管理"
        description="管理老师账号：创建、改登录名、重置密码、停用与授予管理员。老师名下的题库、课程与学生数据对管理员完全隔离。"
        primaryAction={
          <Button
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
            onClick={() => setCreateOpen(true)}
          >
            <UserRoundPlus aria-hidden />
            创建教师
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <fieldset
          aria-label="状态筛选"
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-muted/50 p-1"
        >
          {(
            [
              ["all", "全部"],
              ["active", "未禁用"],
              ["disabled", "已禁用"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              variant={statusFilter === value ? "secondary" : "ghost"}
              className={`h-8 max-md:min-h-10 pointer-coarse:min-h-10 rounded-md px-3 text-xs font-medium ${
                statusFilter === value
                  ? "bg-card text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              aria-pressed={statusFilter === value}
              onClick={() => setStatusFilter(value)}
            >
              {label}
            </Button>
          ))}
        </fieldset>
        <div className="relative min-w-56 flex-1 sm:max-w-xs">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="按登录名搜索"
            placeholder="搜索登录名…"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 pl-9 text-sm"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
      </div>

      {notice && (
        <p
          aria-live="polite"
          data-testid="admin-notice"
          className="flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/10 px-3.5 py-2.5 text-sm text-primary"
        >
          <CircleCheck aria-hidden className="size-4 shrink-0" />
          {notice}
        </p>
      )}

      {teachersQuery.isPending && <TeachersSkeleton />}

      {teachersQuery.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            教师列表加载失败
          </p>
          <p className="text-sm text-muted-foreground">
            {teachersQuery.error instanceof Error
              ? teachersQuery.error.message
              : "网络异常，请稍后重试"}
          </p>
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={() => void teachersQuery.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {teachersQuery.data &&
        (teachersQuery.data.teachers.length === 0 ? (
          <TeachersEmpty onCreate={() => setCreateOpen(true)} />
        ) : filtered.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-6 py-10 text-center text-sm text-muted-foreground">
            没有匹配「{keyword.trim()}」的老师。
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
            {filtered.map((teacher) => (
              <TeacherCard
                key={teacher.id}
                teacher={teacher}
                isMe={teacher.id === myId}
                busy={
                  updateMutation.isPending ||
                  disableMutation.isPending ||
                  enableMutation.isPending
                }
                onRename={() => setRenameOf(teacher)}
                onResetPassword={() => setResetOf(teacher)}
                onConfirm={(action) => setConfirmAction({ ...action, teacher })}
              />
            ))}
          </ul>
        ))}

      {createOpen && (
        <CreateTeacherDialog
          onClose={() => setCreateOpen(false)}
          onOneTime={setOneTime}
        />
      )}
      {renameOf !== null && (
        <RenameTeacherDialog
          teacher={renameOf}
          onClose={() => setRenameOf(null)}
        />
      )}
      {resetOf !== null && (
        <ResetPasswordDialog
          teacher={resetOf}
          onClose={() => setResetOf(null)}
          onOneTime={setOneTime}
        />
      )}
      {confirmAction !== null && (
        <ConfirmActionDialog
          action={confirmAction}
          onClose={() => setConfirmAction(null)}
          onDone={(text) => showNotice(text)}
        />
      )}
      {oneTime && (
        <OneTimeValueDialog value={oneTime} onClose={() => setOneTime(null)} />
      )}
    </PageShellContainer>
  );
}

function TeachersSkeleton() {
  return (
    <div
      role="status"
      aria-label="正在加载教师"
      className="flex flex-col gap-3"
    >
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="h-24 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/40"
        />
      ))}
      <p className="text-sm text-muted-foreground">正在加载教师…</p>
    </div>
  );
}

function TeachersEmpty({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-6 py-14 text-center">
      <UserRound aria-hidden className="size-9 text-muted-foreground" />
      <p className="text-sm font-semibold text-foreground">还没有其他老师</p>
      <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
        可以直接创建教师账号（初始密码一次性显示），或在概览页打开自助注册开关，让同事自己注册。
      </p>
      <Button
        className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
        onClick={onCreate}
      >
        <UserRoundPlus aria-hidden />
        创建教师
      </Button>
    </div>
  );
}

function TeacherCard({
  teacher,
  isMe,
  busy,
  onRename,
  onResetPassword,
  onConfirm,
}: {
  teacher: AdminTeacherSummary;
  isMe: boolean;
  busy: boolean;
  onRename: () => void;
  onResetPassword: () => void;
  onConfirm: (action: Omit<ConfirmAction, "teacher">) => void;
}) {
  const disabled = teacher.disabledAt != null;
  const isPersonal = teacher.accountKind === "personal";
  return (
    <li className="oc-cv-row flex flex-col gap-3 px-4 py-4 text-card-foreground transition-colors hover:bg-muted/25 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-semibold text-foreground">
            {teacher.loginName}
          </span>
          {isMe && (
            <span
              data-testid="me-badge"
              className="rounded-md border border-primary/20 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
            >
              我
            </span>
          )}
          {teacher.isAdmin && (
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              <ShieldCheck aria-hidden className="size-3" />
              管理员
            </span>
          )}
          {isPersonal && (
            <span
              data-testid="personal-account-badge"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-muted/70 px-2 py-0.5 text-xs font-medium text-muted-foreground"
            >
              <BookOpenCheck aria-hidden className="size-3" />
              个人学习
            </span>
          )}
          <span
            data-testid="teacher-status"
            className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
              disabled
                ? "border-destructive/20 bg-destructive/10 text-destructive"
                : "border-emerald-600/20 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400"
            }`}
          >
            {disabled ? "已禁用" : "正常"}
          </span>
        </div>
        <p className="text-xs tabular-nums text-muted-foreground">
          {isPersonal ? "个人自学空间" : `${teacher.studentCount} 名学生`} · 创建于{" "}
          {formatCnTime(teacher.createdAt)}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
        <Button
          variant="outline"
          className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs"
          disabled={busy}
          onClick={onRename}
        >
          <PenLine aria-hidden className="size-3.5" />
          改登录名
        </Button>
        <Button
          variant="outline"
          className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs"
          disabled={busy}
          onClick={onResetPassword}
        >
          <KeyRound aria-hidden className="size-3.5" />
          重置密码
        </Button>
        <Button
          variant="outline"
          className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs"
          disabled={busy || isMe}
          onClick={() =>
            disabled
              ? onConfirm({ kind: "enable" })
              : onConfirm({ kind: "disable" })
          }
        >
          {disabled ? (
            <>
              <CircleCheck aria-hidden className="size-3.5" />
              启用
            </>
          ) : (
            <>
              <Ban aria-hidden className="size-3.5" />
              禁用
            </>
          )}
        </Button>
        <Button
          variant="outline"
          className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs"
          disabled={
            busy ||
            isPersonal ||
            (isMe && teacher.isAdmin) ||
            (!teacher.isAdmin && disabled)
          }
          onClick={() =>
            onConfirm(teacher.isAdmin ? { kind: "revoke" } : { kind: "grant" })
          }
        >
          {teacher.isAdmin ? (
            <>
              <ShieldOff aria-hidden className="size-3.5" />
              撤销管理员
            </>
          ) : (
            <>
              <ShieldCheck aria-hidden className="size-3.5" />
              授予管理员
            </>
          )}
        </Button>
      </div>
    </li>
  );
}

export default AdminTeachersPage;
