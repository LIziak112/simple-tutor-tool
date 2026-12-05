import type { StudentMeData } from "@tutor/contract";
import { useEffect, useLayoutEffect } from "react";
import { useBindInkProfiles } from "@/features/ink/use-ink-profiles";
import { bindMemoOutboxAccount } from "@/features/memos/memo-outbox";
import { bindPracticePreferenceAccount } from "@/features/practice-prefs/practice-preference-store";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { bindLearnerSession } from "@/lib/learner-session-epoch";

/** 班级与个人学习壳共用账号接线；主体变化重新绑定不可重绑的客户端租约。 */
export function useLearnerBindings(me: StudentMeData | undefined) {
  const clients = usePortalClients();
  useEffect(() => {
    bindPracticePreferenceAccount(me?.id ?? null);
    return () => bindPracticePreferenceAccount(null);
  }, [me?.id]);
  useBindInkProfiles("student", me?.id);
  useEffect(() => {
    void bindMemoOutboxAccount(me?.id ?? null, clients);
    return () => void bindMemoOutboxAccount(null);
  }, [me?.id, clients]);
  useLayoutEffect(() => {
    if (me !== undefined) {
      bindLearnerSession({
        origin: window.location.origin,
        studentId: me.id,
      });
    }
  }, [me]);
}
