import type { StudentMeData, TeacherInfo } from "@tutor/contract";
import type { InkProfileAccount } from "@/features/ink/ink-profile-store";
import type { PortalRoutes } from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";

interface IdentityPorts {
  fetchTeacherMe(): Promise<Pick<TeacherInfo, "id">>;
  fetchStudentMe(): Promise<Pick<StudentMeData, "id">>;
  fetchPublicSession?: () => Promise<{
    readonly teacher: Pick<TeacherInfo, "id"> | null;
    readonly student: Pick<StudentMeData, "id"> | null;
  }>;
}
/** 独立试写页通过零 401 公开会话快照识别主体；嵌入门户时严格使用该视角主体。 */
export async function resolveInkProfileAccount(
  routes: PortalRoutes,
  pathname: string,
  clients: IdentityPorts,
): Promise<InkProfileAccount | null> {
  if (routes.isManagementPath(pathname))
    return { role: "teacher", id: (await clients.fetchTeacherMe()).id };
  if (routes.isLearningPath(pathname))
    return { role: "student", id: (await clients.fetchStudentMe()).id };
  if (clients.fetchPublicSession) {
    const session = await clients.fetchPublicSession();
    if (session.student) return { role: "student", id: session.student.id };
    if (session.teacher) return { role: "teacher", id: session.teacher.id };
    return null;
  }
  try {
    return { role: "student", id: (await clients.fetchStudentMe()).id };
  } catch (error) {
    if (!(error instanceof ApiError && error.code === "UNAUTHORIZED"))
      throw error;
    return { role: "teacher", id: (await clients.fetchTeacherMe()).id };
  }
}
