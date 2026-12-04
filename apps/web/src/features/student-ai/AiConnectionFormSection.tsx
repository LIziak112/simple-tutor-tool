/**
 * 学生 AI 连接新建/修改表单区块：
 * 内聚表单草稿（`studentAiConnectionDraftKey` 缓存跨挂载保活、API Key 仅驻内存）、
 * `beforeunload` 未保存保护、外发知情门槛与创建/更新请求构造。
 */
import { useQueryClient } from "@tanstack/react-query";
import type {
  AiChannel, AiConnectionCreateRequest, AiConnectionPatchRequest,
  AiConnectionPublic, AiImageCapability,
} from "@tutor/contract";
import { AI_SHARE_MAX_VALID_HOURS } from "@tutor/contract";
import { CircleAlert, TriangleAlert } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { CHANNEL_LABEL } from "./AiConnectionCard";
import {
  studentAiConnectionDraftKey, useCreateStudentAiConnection, usePatchStudentAiConnection,
} from "./ai-connection-queries";
import { errorMessageOf } from "./error-text";
import { InappConnectionFields } from "./InappConnectionFields";

export interface ConnectionDraft {
  readonly editingId: string | null;
  readonly channel: AiChannel;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly imageCapability?: AiImageCapability | undefined;
  readonly defaultValidHours: number;
  readonly isDefault: boolean;
  readonly consentAcknowledged: boolean;
  readonly touched: boolean;
  readonly liveContextEnabled?: boolean;
}

export const EMPTY_CONNECTION_DRAFT: ConnectionDraft = {
  editingId: null,
  channel: "inapp",
  baseUrl: "",
  model: "",
  apiKey: "",
  imageCapability: "unknown",
  defaultValidHours: 24,
  isDefault: false,
  consentAcknowledged: false,
  touched: false,
};

export function createConnectionDraftSeed(channel: AiChannel, consentAcknowledged: boolean): ConnectionDraft {
  return { ...EMPTY_CONNECTION_DRAFT, channel, isDefault: false, consentAcknowledged };
}

export function editConnectionDraftSeed(connection: AiConnectionPublic): ConnectionDraft {
  return {
    editingId: connection.id,
    channel: connection.channel,
    baseUrl: connection.channel === "inapp" ? connection.baseUrl : "",
    model: connection.channel === "inapp" ? connection.model : "",
    apiKey: "",
    imageCapability: connection.channel === "inapp" ? connection.imageCapability : "unknown",
    defaultValidHours: connection.channel === "link" ? connection.defaultValidHours : 24,
    isDefault: connection.isDefault,
    ...(connection.channel === "mcp" && { liveContextEnabled: connection.liveContextEnabled === true }),
    consentAcknowledged: true,
    touched: false,
  };
}

const CHANNEL_BRIEF: Record<AiChannel, { card: string; foot: string }> = {
  inapp: {
    card: "在题目旁提问，回复直接显示在本站",
    foot: "在题目旁直接提问和查看回复，支持 OpenAI 兼容接口。",
  },
  mcp: {
    card: "让支持 MCP 的 AI 客户端领取题目并回传回复",
    foot: "连接你常用的 AI 客户端，领取求助并将回复带回题目。",
  },
  link: {
    card: "把本题链接发给能够打开网页的 AI",
    foot: "复制本题上下文链接，交给外部 AI 读取；回复在外部查看。",
  },
};

function buildCreateRequest(draft: ConnectionDraft): AiConnectionCreateRequest {
  if (draft.channel === "inapp") {
    return {
      channel: "inapp",
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
      apiKey: draft.apiKey,
      ...(draft.imageCapability !== undefined && draft.imageCapability !== "unknown" && {
        imageCapability: draft.imageCapability,
      }),
      isDefault: draft.isDefault,
    };
  }
  if (draft.channel === "mcp") return { channel: "mcp", isDefault: draft.isDefault };
  return { channel: "link", defaultValidHours: draft.defaultValidHours, isDefault: draft.isDefault };
}

function buildPatchRequest(draft: ConnectionDraft, target: AiConnectionPublic): AiConnectionPatchRequest {
  if (target.channel === "inapp") {
    return {
      channel: "inapp",
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
      ...(draft.apiKey.length > 0 && { apiKey: draft.apiKey }),
      ...(draft.imageCapability !== undefined && draft.imageCapability !== target.imageCapability && {
        imageCapability: draft.imageCapability,
      }),
      isDefault: draft.isDefault,
    };
  }
  if (target.channel === "mcp") {
    return {
      channel: "mcp",
      isDefault: draft.isDefault,
      ...(draft.liveContextEnabled !== (target.liveContextEnabled === true) && {
        liveContextEnabled: draft.liveContextEnabled === true,
      }),
    };
  }
  return { channel: target.channel, defaultValidHours: draft.defaultValidHours, isDefault: draft.isDefault };
}

export function AiConnectionFormSection({
  headingRef, existing, existingLoaded, onDirtyChange, onSaved, onCancel,
}: {
  headingRef: RefObject<HTMLHeadingElement | null>;
  existing: readonly AiConnectionPublic[];
  existingLoaded: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const createMutation = useCreateStudentAiConnection();
  const patchMutation = usePatchStudentAiConnection();

  const [draft, setDraft] = useState<ConnectionDraft>(() => ({
    ...(queryClient.getQueryData<ConnectionDraft>(studentAiConnectionDraftKey) ?? EMPTY_CONNECTION_DRAFT),
    apiKey: "",
  }));
  const [errorText, setErrorText] = useState<string | null>(null);

  const editingConnection = existing.find((item) => item.id === draft.editingId);
  const hasConnection = existing.length > 0;
  const editingMissing = draft.editingId !== null && existingLoaded && editingConnection === undefined;
  const consentOk = hasConnection || draft.consentAcknowledged;
  const saving = createMutation.isPending || patchMutation.isPending;

  const formValid =
    draft.channel !== "inapp" ||
    (draft.baseUrl.trim().length > 0 &&
      draft.model.trim().length > 0 &&
      ((draft.editingId !== null &&
        editingConnection?.channel === "inapp" &&
        draft.baseUrl.trim().replace(/\/+$/, "") === editingConnection.baseUrl.replace(/\/+$/, "")) ||
        draft.apiKey.length > 0));

  useEffect(() => {
    queryClient.setQueryDefaults(studentAiConnectionDraftKey, { gcTime: Infinity });
  }, [queryClient]);

  useEffect(() => {
    queryClient.setQueryData(studentAiConnectionDraftKey, { ...draft, apiKey: "" });
    onDirtyChange(draft.touched);
  }, [queryClient, draft, onDirtyChange]);

  useEffect(() => {
    if (!draft.touched) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft.touched]);

  const updateDraft = (patch: Partial<ConnectionDraft>): void =>
    setDraft((prev) => ({ ...prev, ...patch, touched: true }));

  function clearDraftInCache(): void {
    queryClient.setQueryData(studentAiConnectionDraftKey, {
      ...EMPTY_CONNECTION_DRAFT,
      consentAcknowledged: draft.consentAcknowledged,
    });
    onDirtyChange(false);
  }

  function handleCancel(): void {
    if (saving) return;
    if (draft.touched && !window.confirm("连接设置尚未保存，放弃更改？")) return;
    clearDraftInCache();
    onCancel();
  }

  function handleSave(): void {
    setErrorText(null);
    const editing = draft.editingId === null ? null : (existing.find((item) => item.id === draft.editingId) ?? null);
    if (draft.editingId !== null && editing === null) {
      setErrorText("此连接已不存在，请取消修改并返回总览重新加载。输入仍保留。");
      return;
    }
    if (draft.editingId !== null && editing !== null) {
      patchMutation.mutate(
        { id: draft.editingId, request: buildPatchRequest(draft, editing) },
        {
          onSuccess: () => {
            clearDraftInCache();
            onSaved("连接已更新。");
          },
          onError: (error) => setErrorText(`${errorMessageOf(error, "网络异常")}。更改仍保留,请重试保存。`),
          onSettled: () => patchMutation.reset(),
        },
      );
      return;
    }
    createMutation.mutate(buildCreateRequest(draft), {
      onSuccess: () => {
        clearDraftInCache();
        onSaved("连接已保存。");
      },
      onError: (error) => setErrorText(`${errorMessageOf(error, "网络异常")}。填写的内容仍保留,请调整后重试。`),
      onSettled: () => createMutation.reset(),
    });
  }

  return (
    <div className="min-w-0 space-y-6">
      {errorText !== null && (
        <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {errorText}
        </p>
      )}
      <section
        aria-labelledby="ai-connection-form-title"
        className="min-w-0 space-y-5 rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-6"
      >
        <h2
          ref={headingRef}
          tabIndex={-1}
          id="ai-connection-form-title"
          className="text-lg font-semibold focus-visible:outline-2 focus-visible:outline-ring"
        >
          {draft.editingId === null ? "新增连接" : "修改连接"}
        </h2>
        {editingMissing && (
          <p role="alert" className="text-sm text-destructive">
            此连接已不存在，请取消修改并返回总览重新加载。输入仍保留。
          </p>
        )}
        {draft.editingId === null ? (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium">选择使用方式</legend>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {(Object.keys(CHANNEL_LABEL) as AiChannel[]).map((channel) => {
                const alreadyAdded = existing.some((item) => item.channel === channel);
                return (
                  <label
                    key={channel}
                    className={`flex min-h-24 cursor-pointer items-start gap-3 rounded-xl border p-4 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${draft.channel === channel ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"}`}
                  >
                    <input
                      type="radio"
                      disabled={alreadyAdded}
                      name="ai-connection-channel"
                      aria-label={CHANNEL_LABEL[channel]}
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      checked={draft.channel === channel}
                      onChange={() => {
                        setErrorText(null);
                        updateDraft({ channel });
                      }}
                    />
                    <span className="space-y-1">
                      <span className="block font-medium">
                        {CHANNEL_LABEL[channel]}
                        {alreadyAdded && <span className="ms-2 text-xs text-muted-foreground">已添加</span>}
                      </span>
                      <span className="block text-xs leading-relaxed text-muted-foreground">
                        {CHANNEL_BRIEF[channel].card}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{CHANNEL_BRIEF[draft.channel].foot}</p>
          </fieldset>
        ) : (
          <p className="text-sm text-muted-foreground">
            正在修改{CHANNEL_LABEL[draft.channel]}。保存后生效，其他连接不受影响。
          </p>
        )}

        {draft.channel === "inapp" && (
          <InappConnectionFields
            key={draft.editingId ?? "new"}
            values={{
              baseUrl: draft.baseUrl,
              model: draft.model,
              apiKey: draft.apiKey,
              imageCapability: draft.imageCapability ?? "unknown",
            }}
            connectionId={draft.editingId}
            savedBaseUrl={editingConnection?.channel === "inapp" ? editingConnection.baseUrl : null}
            onChange={updateDraft}
          />
        )}

        {draft.channel === "mcp" && (
          <div className="flex flex-col gap-1.5 text-sm leading-relaxed text-muted-foreground">
            <p className="flex items-start gap-2">
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
              MCP Token 由系统生成，保存后可随时查看和复制。
            </p>
            <p>保存后复制完整配置并粘贴到 AI 客户端。客户端需要支持 Bearer Token 认证与 Streamable HTTP 传输。</p>
            {draft.editingId !== null && (
              <label className="flex min-h-11 items-start gap-2 text-foreground">
                <input
                  type="checkbox"
                  className="mt-1 size-4 accent-primary"
                  checked={draft.liveContextEnabled === true}
                  onChange={(event) => updateDraft({ liveContextEnabled: event.target.checked })}
                />
                <span>
                  允许客户端定位当前题的求助
                  <span className="block text-xs text-muted-foreground">
                    只定位你主动加入队列的任务。客户端仍需领取才能读取求助内容。
                  </span>
                </span>
              </label>
            )}
          </div>
        )}

        {draft.channel === "link" && (
          <div className="grid gap-6 lg:grid-cols-2">
            <div className="space-y-4 text-sm leading-relaxed">
              <h3 className="font-medium">把一道题交给外部 AI</h3>
              <ol className="list-decimal space-y-2 pl-5 text-muted-foreground">
                <li>保存此方式后，在题目旁选择「上下文链接」并生成。</li>
                <li>复制带读取说明的内容，粘贴到支持联网读网页的 AI。</li>
                <li>先让 AI 确认本次读取的题号，再继续提问。</li>
              </ol>
              <p className="rounded-lg bg-muted/60 p-3 text-muted-foreground">
                每条链接只含一道题。可生成多条独立链接；同时发送时，请要求 AI 逐条打开并核对，不能默认它已读完全部题目。
              </p>
              <p className="text-xs text-muted-foreground">
                每次读取都会重新检查有效期和访问权限，本站不缓存分享响应。链接保存的是生成时的题目快照；修改作答后需更新求助内容并重新生成。第三方 AI 可能无法联网或沿用自己的缓存，无法读取时请使用「复制文字与下载材料」。
              </p>
              <p className="text-xs text-muted-foreground">
                外部 AI 需要能访问本站地址。若本站只在本机或局域网开放，请改用复制文字，或在本站使用页内 AI。
              </p>
            </div>
            <label className="flex flex-col gap-1.5 self-start rounded-xl bg-muted/50 p-5 text-sm">
              <span>新链接默认有效期(小时,1–{AI_SHARE_MAX_VALID_HOURS})</span>
              <input
                type="number"
                aria-label="新链接默认有效期(小时)"
                min={1}
                max={AI_SHARE_MAX_VALID_HOURS}
                className="w-full min-h-11 max-w-48 rounded-lg border border-input bg-background px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                value={draft.defaultValidHours}
                onChange={(event) => updateDraft({ defaultValidHours: Number(event.target.value) || 1 })}
              />
              <span className="mt-2 text-xs leading-relaxed text-muted-foreground">
                过期后外部 AI 无法再打开。获得链接的人也能读取本题资料，请只发给你信任的 AI；可在题目旁撤销链接。
              </span>
            </label>
          </div>
        )}

        <details open={!hasConnection} aria-labelledby="ai-consent-title" className="space-y-3 rounded-xl border border-border bg-card p-5">
          <summary id="ai-consent-title" className="cursor-pointer text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
            数据外发说明
          </summary>
          <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground">
            <li>求助内容将发送到你配置的 AI 服务(发送目的地由你在此页选择并保存)。</li>
            <li>默认包含本题已有答案解析(实际尺度服从教师设置的教学模式)。</li>
            <li>所选书写材料(圈画、草稿、手写)可能包含你的姓名。</li>
            <li>调用外部 AI 可能产生 API 费用,按你的连接服务方计费。</li>
          </ul>
          {!hasConnection ? (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                aria-label="我已了解数据外发说明"
                className="size-4 accent-primary"
                checked={draft.consentAcknowledged}
                onChange={(event) => updateDraft({ consentAcknowledged: event.target.checked })}
              />
              我已了解数据外发说明,同意在主动求助时按上述方式发送。
            </label>
          ) : (
            <p className="text-xs text-muted-foreground">
              已确认外发说明。之后求助不需逐题重复确认,但每次发送仍由你主动操作。
            </p>
          )}
        </details>

        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            aria-label="设为默认连接"
            className="size-4 accent-primary"
            checked={draft.isDefault}
            onChange={(event) => updateDraft({ isDefault: event.target.checked })}
          />
          设为默认连接(求助时优先使用;同时间只有一条默认)
        </label>

        {!consentOk && <p className="text-sm text-muted-foreground">请先勾选上方「我已了解数据外发说明」再保存连接。</p>}

        <div className="flex flex-wrap items-center gap-3">
          <Button busy={saving} type="button" className="min-h-11 px-5" disabled={!consentOk || !formValid || saving || editingMissing} onClick={handleSave}>
            保存连接
          </Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={saving} onClick={handleCancel}>
            {draft.editingId === null ? "取消新增" : "取消修改"}
          </Button>
          <p role="status" className="text-xs text-muted-foreground">
            {draft.touched ? "有未保存的更改" : "表单无未保存更改"}
          </p>
        </div>
      </section>
    </div>
  );
}
