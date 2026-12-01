import type { AccountKind, Device } from "@tutor/contract";
import { Laptop, Smartphone, Tablet } from "lucide-react";
import { useId, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { loginPathWithReturnTo } from "@/features/auth/return-navigation";
import { useClearStudentSession } from "@/features/auth/student-auth";
import { useClearTeacherSession } from "@/features/auth/teacher-auth";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import type { DeviceOwner } from "@/features/runtime/ports/devices-types";

import { formatCnTime } from "@/lib/time";
import { DeviceMergeDialog } from "./DeviceMergeDialog";
import { DeviceRenameDialog } from "./DeviceRenameDialog";
import { DeviceRevokeDialog } from "./DeviceRevokeDialog";
import { useDeviceActions, useDevices } from "./device-queries";

function DeviceIcon({ type }: { type: Device["type"] }) {
  if (type === "phone") {
    return <Smartphone aria-hidden className="size-4 shrink-0 text-primary" />;
  }
  if (type === "tablet") {
    return <Tablet aria-hidden className="size-4 shrink-0 text-primary" />;
  }
  return <Laptop aria-hidden className="size-4 shrink-0 text-primary" />;
}

/** 学习与管理视角共用展示；会话清理只作用于当前已认证账号身份。 */
export function DeviceSettingsSection({
  owner,
  accountKind,
  connectionSettingsHref,
}: {
  owner: DeviceOwner;
  accountKind: AccountKind;
  connectionSettingsHref?: string;
}) {
  const query = useDevices(owner);
  const routes = usePortalRoutes();
  const navigate = useNavigate();
  const location = useLocation();
  const clearStudent = useClearStudentSession();
  const clearTeacher = useClearTeacherSession();
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    | { kind: "rename" | "merge" | "revoke"; device: Device }
    | { kind: "unassigned" }
    | null
  >(null);
  const titleId = useId();
  const action = useDeviceActions(owner, async (before) => {
    const portal = accountKind === "personal" ? "personal" : owner.type;
    const clear = owner.type === "student" ? clearStudent : clearTeacher;
    await clear(
      () =>
        navigate(
          loginPathWithReturnTo(
            routes.portal(portal).loginPath,
            location.pathname + location.search + location.hash,
          ),
          { replace: true },
        ),
      owner.id,
      before,
    );
  });
  async function perform(input: Parameters<typeof action.mutateAsync>[0]) {
    const result = await action.mutateAsync(input);
    if (!result.revoked) {
      setNotice(result.message);
      setDialog(null);
    }
  }
  return (
    <section aria-labelledby={titleId} className="space-y-4">
      <div className="space-y-1">
        <h2 id={titleId} className="text-base font-semibold text-foreground">
          我的设备
        </h2>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          设备名称仅用于帮助你辨认常用浏览器，不代表硬件绑定。清理浏览器数据或更换浏览器时会生成新记录。
        </p>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          这里只管理浏览器登录；MCP 与外部连接密钥不会因此停用。
          {connectionSettingsHref ? (
            <Link
              className="ml-1 inline-flex items-center font-medium text-primary underline underline-offset-4 hover:text-primary/80"
              to={connectionSettingsHref}
            >
              前往AI连接设置
            </Link>
          ) : (
            "如需停用外部连接密钥，请在 AI 连接设置中操作。"
          )}
        </p>
      </div>

      {query.isPending && (
        <p role="status" className="text-sm text-muted-foreground">
          正在加载设备…
        </p>
      )}
      {query.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/25 bg-destructive/5 px-4 py-3 text-sm"
        >
          <p className="text-destructive">{query.error.message}</p>
          <Button
            className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 text-xs"
            type="button"
            variant="outline"
            onClick={() => void query.refetch()}
          >
            重试设备列表
          </Button>
        </div>
      )}
      {notice && (
        <p
          role="status"
          className="rounded-lg border border-primary/20 bg-primary/10 px-3.5 py-2 text-sm text-primary"
        >
          {notice}
        </p>
      )}
      {query.data && (
        <>
          {query.data.devices.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-6 text-center text-sm text-muted-foreground">
              尚无设备登记记录
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
              {query.data.devices.map((device) => (
                <li
                  key={device.deviceId}
                  className="flex min-w-0 flex-col gap-3 px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <DeviceIcon type={device.type} />
                      <h3 className="min-w-0 break-words text-[14px] font-semibold text-foreground">
                        {device.displayName}
                      </h3>
                      {query.data.currentDeviceId === device.deviceId && (
                        <span className="rounded-md border border-primary/20 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                          当前浏览器
                        </span>
                      )}
                    </div>
                    <p className="break-words text-xs text-muted-foreground">
                      自动识别：{device.automaticName} ·{" "}
                      <span className="tabular-nums">
                        {device.activeSessionCount} 条有效浏览器登录
                      </span>
                    </p>
                    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
                      <div>
                        <dt className="inline">首次使用：</dt>
                        <dd className="inline">
                          {formatCnTime(device.firstSeenAt)}
                        </dd>
                      </div>
                      <div>
                        <dt className="inline">最近活跃：</dt>
                        <dd className="inline">
                          {formatCnTime(device.lastSeenAt)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs"
                      disabled={action.isPending}
                      aria-label={`改名 ${device.displayName}`}
                      onClick={() => setDialog({ kind: "rename", device })}
                    >
                      改名
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs"
                      disabled={
                        action.isPending || query.data.devices.length < 2
                      }
                      aria-label={`合并到 ${device.displayName}`}
                      onClick={() => setDialog({ kind: "merge", device })}
                    >
                      合并旧记录到此设备
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={action.isPending}
                      aria-label={`移除登录记录 ${device.displayName}`}
                      onClick={() => setDialog({ kind: "revoke", device })}
                    >
                      移除登录记录
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3.5 shadow-[var(--card-shadow)] sm:px-5">
            <div className="space-y-0.5">
              <p className="text-[13px] font-medium text-foreground">
                未分配设备的有效登录：
                <span className="tabular-nums">
                  {query.data.unassignedSessionCount}
                </span>{" "}
                条
              </p>
              <p className="text-xs text-muted-foreground">
                清理会保留当前正在使用的浏览器登录；实际移除条数包含已过期记录。
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-3.5 text-xs"
              disabled={action.isPending}
              onClick={() => setDialog({ kind: "unassigned" })}
            >
              清理未分配的登录记录
            </Button>
          </div>
        </>
      )}
      {dialog?.kind === "rename" && (
        <DeviceRenameDialog
          device={dialog.device}
          pending={action.isPending}
          onClose={() => setDialog(null)}
          onSave={(name) =>
            perform({ kind: "rename", id: dialog.device.deviceId, name })
          }
        />
      )}
      {dialog?.kind === "merge" && (
        <DeviceMergeDialog
          target={dialog.device}
          devices={query.data?.devices ?? []}
          pending={action.isPending}
          onClose={() => setDialog(null)}
          onMerge={(source, allowActive) =>
            perform({
              kind: "merge",
              source,
              target: dialog.device.deviceId,
              allowActive,
            })
          }
        />
      )}
      {(dialog?.kind === "revoke" || dialog?.kind === "unassigned") && (
        <DeviceRevokeDialog
          device={dialog.kind === "revoke" ? dialog.device : null}
          current={
            dialog.kind === "revoke" &&
            query.data?.currentDeviceId === dialog.device.deviceId
          }
          pending={action.isPending}
          onClose={() => setDialog(null)}
          onRevoke={() =>
            perform(
              dialog.kind === "unassigned"
                ? { kind: "unassigned" }
                : {
                    kind: "revoke",
                    id: dialog.device.deviceId,
                    current:
                      query.data?.currentDeviceId === dialog.device.deviceId,
                  },
            )
          }
        />
      )}
    </section>
  );
}
