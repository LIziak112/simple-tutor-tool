import { useQueryClient } from "@tanstack/react-query";
import type { PublicSessionSnapshot } from "@tutor/contract";
import { useCallback } from "react";
import { bindPracticePreferenceAccount } from "@/features/practice-prefs/practice-preference-store";
import { bindLearnerSession } from "@/lib/learner-session-epoch";
import { clearAccountQueries } from "./account-query-cache";
import { useAuthOperationOwner } from "./auth-apply";
import {
  AuthCancelledError,
  type AuthOperation,
  type AuthRole,
  createAuthOperation,
} from "./auth-operation";
import { publicSessionKey } from "./public-session";

export function useClearIdentitySessions() {
  const cache = useQueryClient();
  const own = useAuthOperationOwner();
  return useCallback(
    async (
      roles: readonly AuthRole[],
      onCleared?: () => void,
      supplied?: AuthOperation,
      expected?: { role: AuthRole; id: string },
      before: () => boolean = () => true,
    ) => {
      const operation = own(supplied ?? createAuthOperation(cache));
      operation.select(roles);
      const check = () => {
        operation.assertCurrent();
        if (!before()) throw new AuthCancelledError();
      };
      try {
        check();
        if (
          expected &&
          cache.getQueryData<{ id: string }>([expected.role, "me"])?.id !==
            expected.id
        )
          throw new AuthCancelledError();
        await Promise.all(
          roles.map((role) =>
            clearAccountQueries(
              cache,
              role,
              () => operation.isCurrent() && before(),
            ),
          ),
        );
        check();
        if (roles.includes("student")) {
          const { clearInkDraftVaultOnLogout } = await import(
            "@/kernel/ink-vault/ink-draft-vault"
          );
          check();
          for (const clear of [
            () => bindLearnerSession(null),
            () => bindPracticePreferenceAccount(null),
            () => clearInkDraftVaultOnLogout(),
          ]) {
            check();
            clear();
          }
        }
        const resets: Promise<void>[] = [];
        check();
        for (const role of roles)
          operation.commit(
            role,
            () => {
              resets.push(
                cache.resetQueries({ queryKey: [role, "me"], exact: true }),
              );
            },
            true,
          );
        operation.assertCurrent();
        cache.setQueryData<PublicSessionSnapshot>(publicSessionKey, (prev) => {
          const clearingPersonal =
            (roles.includes("teacher") &&
              prev?.teacher?.accountKind === "personal") ||
            (roles.includes("student") &&
              prev?.student?.accountKind === "personal");
          return {
            teacher:
              clearingPersonal || roles.includes("teacher")
                ? null
                : (prev?.teacher ?? null),
            student:
              clearingPersonal || roles.includes("student")
                ? null
                : (prev?.student ?? null),
          };
        });
        void cache.invalidateQueries({
          queryKey: publicSessionKey,
          refetchType: "none",
        });
        operation.assertCurrent();
        if (onCleared) operation.consume(onCleared);
        await Promise.all(resets);
        if (!operation.consumed) operation.assertCurrent();
        return operation;
      } catch (error) {
        operation.finish();
        throw error;
      }
    },
    [cache, own],
  );
}
