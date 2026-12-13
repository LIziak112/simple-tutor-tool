import { useQueryClient } from "@tanstack/react-query";
import type { AiChannel, AiConnectionPublic } from "@tutor/contract";
import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { AiConnectionCard, CHANNEL_LABEL } from "./AiConnectionCard";
import {
  AiConnectionFormSection,
  type ConnectionDraft,
  createConnectionDraftSeed,
  EMPTY_CONNECTION_DRAFT,
  editConnectionDraftSeed,
} from "./AiConnectionFormSection";
import {
  studentAiConnectionDraftKey,
  useDeleteStudentAiConnection,
  usePatchStudentAiConnection,
  useStudentAiConnections,
  useTestStudentAiConnection,
} from "./ai-connection-queries";
import { resolveSafeStudentReturnFrom } from "./ai-display-return";
import { errorMessageOf } from "./error-text";

interface Notice {
  readonly tone: "error" | "ok" | "info";
  readonly text: string;
}

/** 学生连接管理：连接总览、详情测试、Token 轮换与删除确认（新建/修改表单见 `./AiConnectionFormSection`）。 */
export function AiConnectionManager() {
  const routes = usePortalRoutes();
  const queryClient = useQueryClient();

  const connectionsQuery = useStudentAiConnections();
  const patchMutation = usePatchStudentAiConnection();
  const deleteMutation = useDeleteStudentAiConnection();
  const testMutation = useTestStudentAiConnection();

  const [searchParams] = useSearchParams();
  const from = resolveSafeStudentReturnFrom(routes, searchParams.get("from"));
  const settingsBackHref = from
    ? `${routes.learning("settings")}?from=${encodeURIComponent(from)}`
    : routes.learning("settings");

  const initialCachedDraft = queryClient.getQueryData<ConnectionDraft>(
    studentAiConnectionDraftKey,
  );
  const [view, setView] = useState<"overview" | "form" | "detail">(() =>
    initialCachedDraft?.touched ||
    (initialCachedDraft?.editingId ?? null) !== null
      ? "form"
      : "overview",
  );
  const [formDirty, setFormDirty] = useState(
    () => initialCachedDraft?.touched === true,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const viewHeading = useRef<HTMLHeadingElement>(null);
  const previousView = useRef(view);

  useEffect(() => {
    if (previousView.current !== view) {
      viewHeading.current?.focus();
      previousView.current = view;
    }
  }, [view]);

  useEffect(() => {
    queryClient.setQueryDefaults(studentAiConnectionDraftKey, {
      gcTime: Infinity,
    });
  }, [queryClient]);

  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [resetTokenConnection, setResetTokenConnection] =
    useState<AiConnectionPublic | null>(null);
  const [savedFrom, setSavedFrom] = useState(false);

  const connections = connectionsQuery.data?.connections ?? [];
  const hasConnection = connections.length > 0;
  const selectedConnection = connections.find((item) => item.id === selectedId);
  const availableChannels = (Object.keys(CHANNEL_LABEL) as AiChannel[]).filter(
    (channel) => !connections.some((item) => item.channel === channel),
  );

  function guardNavigate(event: React.MouseEvent): void {
    if (formDirty && !window.confirm("连接设置尚未保存,放弃更改并离开?")) {
      event.preventDefault();
    }
  }

  function startCreate(): void {
    const channel = availableChannels[0];
    if (!channel) return;
    const prevConsent =
      queryClient.getQueryData<ConnectionDraft>(studentAiConnectionDraftKey)
        ?.consentAcknowledged === true;
    queryClient.setQueryData(
      studentAiConnectionDraftKey,
      createConnectionDraftSeed(channel, prevConsent),
    );
    setFormDirty(false);
    setNotice(null);
    setView("form");
  }

  function startEdit(connection: AiConnectionPublic): void {
    queryClient.setQueryData(
      studentAiConnectionDraftKey,
      editConnectionDraftSeed(connection),
    );
    setFormDirty(false);
    setNotice(null);
    setView("form");
  }

  function handleTest(connection: AiConnectionPublic): void {
    if (connection.channel !== "inapp") return;
    setNotice({ tone: "info", text: "正在测试连接…" });
    testMutation.mutate(connection.id, {
      onSuccess: (data) => {
        if (data.verifyStatus === "verified") {
          setNotice({ tone: "ok", text: `连接测试成功:${data.message ?? ""}` });
        } else {
          setNotice({
            tone: "error",
            text: `连接测试未通过:${data.message ?? "请检查配置后重试"}`,
          });
        }
      },
      onError: (error) =>
        setNotice({
          tone: "error",
          text: `连接测试失败:${errorMessageOf(error, "网络异常")}。配置未被修改。`,
        }),
    });
  }

  function handleResetToken(connection: AiConnectionPublic): void {
    if (connection.channel !== "mcp") return;
    setNotice(null);
    patchMutation.mutate(
      { id: connection.id, request: { channel: "mcp", resetToken: true } },
      {
        onSuccess: () =>
          setNotice({
            tone: "ok",
            text: "Token 已重新生成，请更新 AI 客户端配置。",
          }),
        onError: (error) =>
          setNotice({
            tone: "error",
            text: `重置 Token 失败:${errorMessageOf(error, "网络异常")}`,
          }),
      },
    );
  }

  const deletingRow =
    confirmDeleteId === null
      ? null
      : (connections.find((item) => item.id === confirmDeleteId) ?? null);

  function renderConnection(connection: AiConnectionPublic, detail = false) {
    return (
      <AiConnectionCard
        connection={connection}
        detail={detail}
        busy={
          patchMutation.isPending ||
          testMutation.isPending ||
          deleteMutation.isPending
        }
        onView={() => {
          setSelectedId(connection.id);
          setNotice(null);
          setView("detail");
        }}
        onEdit={() => startEdit(connection)}
        onTest={() => handleTest(connection)}
        onResetToken={() => setResetTokenConnection(connection)}
        onDelete={() => setConfirmDeleteId(connection.id)}
        onDefault={() => {
          setNotice(null);
          patchMutation.mutate(
            {
              id: connection.id,
              request: { channel: connection.channel, isDefault: true },
            },
            {
              onSuccess: () =>
                setNotice({ tone: "ok", text: "默认连接已更新。" }),
              onError: (error) =>
                setNotice({
                  tone: "error",
                  text: `设置默认连接失败：${errorMessageOf(error, "网络异常")}，请重试。`,
                }),
            },
          );
        }}
      />
    );
  }

  return (
    <div className="min-w-0 space-y-6">
      <Link
        to={settingsBackHref}
        aria-label="返回设置"
        onClick={guardNavigate}
        className="inline-flex min-h-11 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        ← 返回设置
      </Link>

      {notice !== null && (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={
            notice.tone === "error"
              ? "flex items-start gap-2 text-sm text-destructive"
              : "flex items-start gap-2 text-sm text-muted-foreground"
          }
        >
          {notice.tone === "error" && (
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          )}
          {notice.text}
        </p>
      )}

      {view === "overview" && (
        <section
          aria-labelledby="ai-connection-list-title"
          className="min-w-0 space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <h2
                ref={viewHeading}
                tabIndex={-1}
                id="ai-connection-list-title"
                className="text-lg font-semibold focus-visible:outline-2 focus-visible:outline-ring"
              >
                我的连接
              </h2>
              <p className="text-sm text-muted-foreground">
                管理已保存的连接，选择求助时优先使用的方式。
              </p>
            </div>
            {connectionsQuery.isSuccess && availableChannels.length > 0 && (
              <Button className="min-h-11" onClick={startCreate}>
                新增连接
              </Button>
            )}
          </div>
          {connectionsQuery.isPending && (
            <p role="status" className="py-8 text-sm text-muted-foreground">
              正在加载连接…
            </p>
          )}
          {connectionsQuery.isError && (
            <div className="rounded-xl border border-border bg-card p-5">
              <p role="alert" className="text-sm text-destructive">
                无法加载连接，请重试。
              </p>
              <Button
                variant="outline"
                className="mt-3 min-h-11"
                onClick={() => void connectionsQuery.refetch()}
              >
                重新加载
              </Button>
            </div>
          )}
          {connectionsQuery.isSuccess && !hasConnection && (
            <div className="rounded-xl border border-dashed border-border bg-card px-5 py-10 text-center">
              <p className="font-medium">尚未配置 AI 连接</p>
              <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
                添加一种使用方式，即可在题目旁主动求助。已有 AI 客户端可选
                MCP，也可以使用 API 在本站提问。
              </p>
            </div>
          )}
          {hasConnection && (
            <ul className="space-y-3">
              {connections.map((connection) => (
                <li key={connection.id}>{renderConnection(connection)}</li>
              ))}
            </ul>
          )}
          {connectionsQuery.isSuccess && availableChannels.length === 0 && (
            <p className="text-sm text-muted-foreground">
              三种使用方式均已添加，可在对应连接中查看或修改配置。
            </p>
          )}
        </section>
      )}

      {view === "detail" && (
        <section
          className="min-w-0 space-y-5"
          aria-labelledby="ai-detail-title"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2
              ref={viewHeading}
              tabIndex={-1}
              id="ai-detail-title"
              className="text-lg font-semibold focus-visible:outline-2 focus-visible:outline-ring"
            >
              {selectedConnection
                ? `${CHANNEL_LABEL[selectedConnection.channel]} 配置`
                : "连接已移除"}
            </h2>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setNotice(null);
                setView("overview");
              }}
            >
              返回我的连接
            </Button>
          </div>
          {selectedConnection ? (
            renderConnection(selectedConnection, true)
          ) : (
            <p className="text-sm text-muted-foreground">
              此连接已不存在，请返回查看其他连接。
            </p>
          )}
        </section>
      )}

      {from !== null && !formDirty && view === "overview" && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4 text-sm">
          <p className="text-muted-foreground">
            {savedFrom
              ? "连接已保存，回到原题即可主动发起求助。"
              : "回到原题继续学习，尚未发送的问题会保留。"}
          </p>
          <Link
            to={from}
            onClick={guardNavigate}
            className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 font-medium text-primary-foreground"
          >
            返回原题
          </Link>
        </div>
      )}

      {view === "form" && (
        <AiConnectionFormSection
          headingRef={viewHeading}
          existing={connections}
          existingLoaded={connectionsQuery.isSuccess}
          onDirtyChange={setFormDirty}
          onSaved={(text) => {
            setView("overview");
            setNotice({ tone: "ok", text });
            if (from !== null) setSavedFrom(true);
          }}
          onCancel={() => {
            setNotice(null);
            setView("overview");
          }}
        />
      )}

      <Dialog
        open={resetTokenConnection !== null}
        onOpenChange={(open) => {
          if (!open) setResetTokenConnection(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重新生成 MCP Token？</DialogTitle>
            <DialogDescription>
              旧 Token 将立即失效，已连接的 AI
              客户端需要粘贴新配置才能继续使用。历史求助记录会保留。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setResetTokenConnection(null)}
            >
              取消
            </Button>
            <Button
              className="min-h-11"
              onClick={() => {
                const connection = resetTokenConnection;
                setResetTokenConnection(null);
                if (connection !== null) handleResetToken(connection);
              }}
            >
              重新生成 Token
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={confirmDeleteId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteId(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除连接</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2">
                <p>
                  将删除「
                  {deletingRow === null
                    ? ""
                    : CHANNEL_LABEL[deletingRow.channel]}
                  」连接
                  {deletingRow?.isDefault === true ? "(默认连接)" : ""}。
                  未发出的求助将停止发送;历史求助记录保留,不受影响。
                </p>
                <p>删除后需要时可重新配置。</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => setConfirmDeleteId(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              className="min-h-11"
              disabled={deleteMutation.isPending}
              onClick={() => {
                if (confirmDeleteId === null) return;
                deleteMutation.mutate(confirmDeleteId, {
                  onSuccess: () => {
                    const cached = queryClient.getQueryData<ConnectionDraft>(
                      studentAiConnectionDraftKey,
                    );
                    if (cached?.editingId === confirmDeleteId) {
                      queryClient.setQueryData(studentAiConnectionDraftKey, {
                        ...EMPTY_CONNECTION_DRAFT,
                        consentAcknowledged: cached.consentAcknowledged,
                      });
                      setFormDirty(false);
                    }
                    setConfirmDeleteId(null);
                    setNotice({ tone: "ok", text: "连接已删除。" });
                    setView("overview");
                  },
                  onError: (error) =>
                    setNotice({
                      tone: "error",
                      text: `删除失败:${errorMessageOf(error, "网络异常")}`,
                    }),
                });
              }}
            >
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
