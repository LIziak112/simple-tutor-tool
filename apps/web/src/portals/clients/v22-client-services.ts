import {
  type StudentMeData,
  studentMeDataSchema,
  type TeacherInfo,
  teacherInfoSchema,
} from "@tutor/contract";
import { z } from "zod";
import { ApiError } from "@/lib/api-error";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";
import { createClientServices } from "./services";
import { createV22AiMutationOverrides } from "./v22-ai-mutations";
import { createV22LearnerMutationOverrides } from "./v22-learner-mutations";
import { createV22ManageContentMutationOverrides } from "./v22-manage-content-mutations";
import { createV22ManageOrgMutationOverrides } from "./v22-manage-org-mutations";
import { createV22PortalQueryOverrides } from "./v22-portal-queries";

const RFC_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fnvMixHex(input: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function toClientUuid(rawId: string): string {
  if (RFC_UUID_RE.test(rawId)) return rawId;
  const h =
    fnvMixHex(rawId, 0x811c9dc5) +
    fnvMixHex(rawId, 0x9e3779b1) +
    fnvMixHex(rawId, 0x85ebca77) +
    fnvMixHex(rawId, 0xc2b2ae3d);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const v22ActorSchema = z.object({
  id: z.string().min(1),
  space: z.string().min(1),
  role: z.enum(["teacher", "student", "personal"]),
  isAdmin: z.boolean(),
  loginName: z.string().min(1),
  displayName: z.string().min(1),
  linkEnabled: z.boolean(),
  passwordEnabled: z.boolean(),
  createdAt: z.string().min(1),
});

const v22PublicSessionSchema = z.object({
  authenticated: z.boolean(),
  actor: v22ActorSchema.nullable(),
  teacherStatus: z.object({
    hasTeacher: z.boolean(),
    registrationOpen: z.boolean(),
    personalRegistrationOpen: z.boolean(),
  }),
});

type V22PublicSession = z.infer<typeof v22PublicSessionSchema>;
type V22Actor = z.infer<typeof v22ActorSchema>;

function toStudentMe(actor: V22Actor): StudentMeData {
  return studentMeDataSchema.parse({
    id: toClientUuid(actor.id),
    displayName: actor.displayName,
    loginName: actor.loginName,
    linkEnabled: actor.linkEnabled,
    passwordEnabled: actor.passwordEnabled,
    accountKind: actor.role === "personal" ? "personal" : "class",
  });
}

function toTeacherInfo(actor: V22Actor): TeacherInfo {
  return teacherInfoSchema.parse({
    id: toClientUuid(actor.id),
    loginName: actor.loginName,
    isAdmin: actor.isAdmin,
    canManageInstanceBackup: actor.isAdmin,
    accountKind: actor.role === "personal" ? "personal" : "class",
    createdAt: actor.createdAt,
  });
}

async function postV22Raw(
  http: HttpRuntime,
  url: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  return http.fetch(url, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
}

async function throwIfNotOk(res: Response, fallbackCode = "UNAUTHORIZED"): Promise<void> {
  if (res.ok) return;
  let error = fallbackCode;
  let message = "请求失败，请稍后重试";
  try {
    const parsed = (await res.json()) as { error?: string; message?: string };
    if (typeof parsed.error === "string" && parsed.error.length > 0) error = parsed.error;
    if (typeof parsed.message === "string" && parsed.message.length > 0) message = parsed.message;
  } catch {
    if (res.status === 429) {
      error = "LOCKED";
      message = "尝试次数过多，已暂时锁定，请约 10 分钟后再试";
    } else if (res.status === 403 || res.status === 401) {
      error = fallbackCode;
      message = "登录名或密码不正确，请检查后再试";
    }
  }
  throw new ApiError(error, message, res.status);
}

/**
 * Single-session OwnClass v2.2 client adapter for `PortalHost`.
 * Reuses one `/session/public` probe across concurrent `student` + `teacher`
 * checks on mount and routes read-only queries to `POST /portal/query`.
 */
export function createV22ClientServices(http: HttpRuntime): ClientServices {
  const base = createClientServices(http);
  const deps = (): ClientServices => services;
  const queryOverrides = createV22PortalQueryOverrides(http);

  let inFlightSession: Promise<V22PublicSession> | null = null;
  let cachedSessionAt = 0;
  let cachedSession: V22PublicSession | null = null;

  function clearSessionCache() {
    cachedSession = null;
    cachedSessionAt = 0;
    inFlightSession = null;
  }

  function readV22PublicSession(signal?: AbortSignal): Promise<V22PublicSession> {
    const now = Date.now();
    if (cachedSession && now - cachedSessionAt < 100) {
      return Promise.resolve(cachedSession);
    }
    if (inFlightSession) return inFlightSession;
    const req = http.api
      .request(v22PublicSessionSchema, "/session/public", {
        method: "POST",
        json: {},
        ...(signal === undefined ? {} : { signal }),
      })
      .then((snap) => {
        cachedSession = snap;
        cachedSessionAt = Date.now();
        return snap;
      })
      .finally(() => {
        inFlightSession = null;
      });
    inFlightSession = req;
    return req;
  }

  async function requireAuthenticatedActor(signal?: AbortSignal): Promise<V22Actor> {
    const snap = await readV22PublicSession(signal);
    if (!snap.authenticated || !snap.actor) {
      throw new ApiError("UNAUTHORIZED", "请先登录", 401);
    }
    return snap.actor;
  }

  const orgMutationOverrides = createV22ManageOrgMutationOverrides(http, clearSessionCache);
  const contentMutationOverrides = createV22ManageContentMutationOverrides(http, deps);
  const learnerMutationOverrides = createV22LearnerMutationOverrides(http);
  const aiMutationOverrides = createV22AiMutationOverrides(http);

  const services: ClientServices = {
    ...base,
    ...queryOverrides,
    ...orgMutationOverrides,
    ...contentMutationOverrides,
    ...learnerMutationOverrides,
    ...aiMutationOverrides,

    fetchPublicSession: async (signal?: AbortSignal) => {
      const snap = await readV22PublicSession(signal);
      if (!snap.authenticated || !snap.actor) {
        return { teacher: null, student: null };
      }
      if (snap.actor.role === "personal") {
        return {
          teacher: toTeacherInfo(snap.actor),
          student: toStudentMe(snap.actor),
        };
      }
      if (snap.actor.role === "teacher") {
        return { teacher: toTeacherInfo(snap.actor), student: null };
      }
      return { teacher: null, student: toStudentMe(snap.actor) };
    },

    fetchTeacherStatus: async () => {
      const snap = await readV22PublicSession();
      return snap.teacherStatus;
    },

    fetchStudentMe: async (signal?: AbortSignal) => {
      const actor = await requireAuthenticatedActor(signal);
      if (actor.role !== "student" && actor.role !== "personal") {
        throw new ApiError("UNAUTHORIZED", "请先登录学生账号", 401);
      }
      return toStudentMe(actor);
    },

    readDeviceSessionOwner: async (role, signal) => {
      const snap = await readV22PublicSession(signal);
      if (!snap.authenticated || !snap.actor) return null;
      if (role === "student" && snap.actor.role !== "student" && snap.actor.role !== "personal") return null;
      if (role === "teacher" && snap.actor.role !== "teacher" && snap.actor.role !== "personal") return null;
      return toClientUuid(snap.actor.id);
    },

    fetchTeacherMe: async (signal?: AbortSignal) => {
      const actor = await requireAuthenticatedActor(signal);
      if (actor.role !== "teacher" && actor.role !== "personal") {
        throw new ApiError("UNAUTHORIZED", "请先登录教师账号", 401);
      }
      return toTeacherInfo(actor);
    },

    checkPersonalSessionApi: async () => {
      const snap = await readV22PublicSession();
      if (!snap.authenticated || !snap.actor || snap.actor.role !== "personal") {
        return null;
      }
      return {
        student: toStudentMe(snap.actor),
        teacher: toTeacherInfo(snap.actor),
      };
    },

    loginStudentApi: async (request) => {
      clearSessionCache();
      const res = await postV22Raw(http, "/space/session", {
        loginName: request.loginName,
        credential: request.password,
        role: "student",
        ...(request.teacherLoginName ? { space: request.teacherLoginName } : {}),
      });
      await throwIfNotOk(res, "INVALID_CREDENTIALS");
      const actor = await requireAuthenticatedActor();
      return toStudentMe(actor);
    },

    loginStudentByLinkApi: async (token, signal) => {
      clearSessionCache();
      const res = await postV22Raw(
        http,
        "/space/session",
        { linkToken: token },
        signal,
      );
      await throwIfNotOk(res, "LINK_INVALID");
      const actor = await requireAuthenticatedActor(signal);
      return toStudentMe(actor);
    },

    loginTeacher: async (request) => {
      clearSessionCache();
      // Do NOT hardcode role: 'teacher' so personal-only admin principals can sign in cleanly.
      const res = await postV22Raw(http, "/space/session", {
        loginName: request.loginName,
        credential: request.password,
      });
      await throwIfNotOk(res, "INVALID_CREDENTIALS");
      const actor = await requireAuthenticatedActor();
      const teacher = toTeacherInfo(actor);
      if (actor.role === "personal") {
        return { ...teacher, student: toStudentMe(actor) };
      }
      return teacher;
    },

    loginPersonalApi: async (request) => {
      clearSessionCache();
      const res = await postV22Raw(http, "/personal/session", {
        loginName: request.loginName,
        password: request.password,
      });
      await throwIfNotOk(res, "INVALID_CREDENTIALS");
      const actor = await requireAuthenticatedActor();
      return {
        teacher: toTeacherInfo(actor),
        student: toStudentMe(actor),
      };
    },

    logoutStudentApi: async () => {
      clearSessionCache();
      await postV22Raw(http, "/logout", {});
      return null;
    },

    logoutTeacher: async () => {
      clearSessionCache();
      await postV22Raw(http, "/logout", {});
      return null;
    },

    logoutPersonalApi: async () => {
      clearSessionCache();
      await postV22Raw(http, "/logout", {});
      return { paired: true };
    },

    downloadLearningPackApi: async (request) => {
      const res = await postV22Raw(http, "/pack/export", {
        ...(request?.scope?.courseId
          ? { course: request.scope.courseId }
          : {}),
        ...(request?.scope?.assignmentId
          ? { cohort: request.scope.assignmentId }
          : {}),
      });
      await throwIfNotOk(res, "EXPORT_FAILED");
      const blob = await res.blob();
      const filename = base.filenameFromDisposition(res, "learning-pack.zip");
      base.saveBlobAs(blob, filename);
      return filename;
    },

    downloadBackupApi: async () => {
      const res = await postV22Raw(http, "/portal/backup/download", {
        label: "manual",
      });
      await throwIfNotOk(res, "BACKUP_FAILED");
      const blob = await res.blob();
      const filename = base.filenameFromDisposition(res, "ownclass-backup.zip");
      base.saveBlobAs(blob, filename);
      return filename;
    },
  };

  return Object.freeze(services);
}
