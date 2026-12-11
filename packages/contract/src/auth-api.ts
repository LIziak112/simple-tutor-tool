import { z } from "zod";
import { teacherInfoSchema } from "./auth.ts";
import { studentMeDataSchema } from "./student.ts";

/**
 * 匿名公开页 / 登录壳只读会话快照契约（GET /api/public/session）：
 * 恒返回 HTTP 200（Cache-Control: private, no-store），未登录侧为 null；
 * 个人账号双会话在服务端强制执行 namespaceId + sessionGroupId 配对一致性校验，
 * 半残缺或失配会话在快照中置 null，消除匿名冷启动 me 接口的预期内 401 噪音与首页假绿卡死循环。
 */
export const publicSessionSnapshotSchema = z.object({
  teacher: teacherInfoSchema.nullable(),
  student: studentMeDataSchema.nullable(),
});

export const publicSessionResponseSchema = z.object({
  ok: z.literal(true),
  data: publicSessionSnapshotSchema,
});

export type PublicSessionSnapshot = z.infer<typeof publicSessionSnapshotSchema>;
