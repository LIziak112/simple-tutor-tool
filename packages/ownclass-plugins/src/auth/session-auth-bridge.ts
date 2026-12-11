/**
 * Stage 2A: OwnClass Dual-Cookie Session Bridge -> Kernel v2.7 HostAuthResolver
 *
 * Honors OwnClass's dual-identity cookie model (`tutor_session` for teacher,
 * `tutor_student_session` for student, plus personal dual-session accounts where
 * one user holds both sessions simultaneously) and resolves them into strict
 * fail-closed v2.7 `ActorContext` + `KernelGrant`.
 */
import { intersectFullKernelGrants, type TrustedAgentDelegation } from './guard-intersection.js';
import type {
  ActorContext,
  HostAuthResolver,
  KernelCapability,
  KernelGrant,
  NamespaceId,
  PrincipalId,
} from '@learning-kernel/core';

export const TEACHER_SESSION_COOKIE = 'tutor_session';
export const STUDENT_SESSION_COOKIE = 'tutor_student_session';

export interface SessionRecord {
  readonly token: string;
  readonly subjectType: 'teacher' | 'student';
  readonly subjectId: string;
  readonly namespaceId: string;
  readonly isPersonalAccount?: boolean;
  readonly sessionGroupId?: string;
  readonly expiresAt: string;
}

export interface SessionStore {
  findByToken(token: string): SessionRecord | null;
}

export function parseCookieHeader(cookieHeader: string | undefined): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Ignore malformed percent-encoding (DoS / URIError guard)
    }
  }
  return out;
}

/**
 * Resolve an incoming HTTP Cookie header + preferred portal scope into a verified
 * Kernel ActorContext. Returns null (fail-closed) if no valid non-expired session exists.
 */
export function resolveActorFromCookies(input: {
  readonly cookieHeader: string | undefined;
  readonly portal: 'teacher' | 'student' | 'personal';
  readonly sessions: SessionStore;
  readonly nowIso: string;
  readonly targetLearnerId?: string;
}): ActorContext | null {
  const cookies = parseCookieHeader(input.cookieHeader);
  const teacherToken = cookies[TEACHER_SESSION_COOKIE];
  const studentToken = cookies[STUDENT_SESSION_COOKIE];

  const validTeacher = teacherToken ? input.sessions.findByToken(teacherToken) : null;
  const nowMs = Date.parse(input.nowIso);
  const isUnexpired = (expIso: string): boolean => {
    const expMs = Date.parse(expIso);
    return Number.isFinite(expMs) && Number.isFinite(nowMs) && expMs > nowMs;
  };

  const teacherOk =
    validTeacher && validTeacher.subjectType === 'teacher' && isUnexpired(validTeacher.expiresAt)
      ? validTeacher
      : null;

  const validStudent = studentToken ? input.sessions.findByToken(studentToken) : null;
  const studentOk =
    validStudent && validStudent.subjectType === 'student' && isUnexpired(validStudent.expiresAt)
      ? validStudent
      : null;

  if (input.portal === 'personal') {
    if (!teacherOk || !studentOk || !teacherOk.isPersonalAccount || !studentOk.isPersonalAccount) {
      return null;
    }
    if (teacherOk.namespaceId !== studentOk.namespaceId) return null;
    if (teacherOk.sessionGroupId !== undefined || studentOk.sessionGroupId !== undefined) {
      if (!teacherOk.sessionGroupId || teacherOk.sessionGroupId !== studentOk.sessionGroupId) {
        return null;
      }
    }
    return {
      namespaceId: teacherOk.namespaceId as NamespaceId,
      principalId: studentOk.subjectId as PrincipalId,
      principalKind: 'human',
      learnerId: studentOk.subjectId as PrincipalId,
      auditPurpose: 'personal-portal',
      hostMeta: { role: 'personal', teacherId: teacherOk.subjectId },
    };
  }

  if (input.portal === 'teacher') {
    if (!teacherOk) return null;
    return {
      namespaceId: teacherOk.namespaceId as NamespaceId,
      principalId: teacherOk.subjectId as PrincipalId,
      principalKind: 'human',
      ...(input.targetLearnerId ? { learnerId: input.targetLearnerId as PrincipalId } : {}),
      auditPurpose: 'teacher-portal',
      hostMeta: { role: 'teacher', ...(teacherOk.isPersonalAccount ? { accountKind: 'personal' } : {}) },
    };
  }

  if (!studentOk) return null;
  return {
    namespaceId: studentOk.namespaceId as NamespaceId,
    principalId: studentOk.subjectId as PrincipalId,
    principalKind: 'human',
    learnerId: studentOk.subjectId as PrincipalId,
    auditPurpose: 'student-portal',
    hostMeta: { role: 'student' },
  };
}

/** Fail-closed HostAuthResolver enforcing OwnClass tenant & portal boundaries. */
export function createSessionHostAuthResolver(): HostAuthResolver {
  return {
    async resolveGrant({ actor, resource }): Promise<KernelGrant> {
      const baseGrant = await resolveBaseHumanGrant(actor, resource);
      const delegation = actor.hostMeta?.['delegation'] as TrustedAgentDelegation | undefined;
      if (delegation) {
        return intersectFullKernelGrants({
          userGrant: baseGrant,
          skillGrantCeiling: delegation.skillGrantCeiling,
          sessionMode: delegation.sessionMode,
        });
      }
      return baseGrant;
    },
  };
}

async function resolveBaseHumanGrant(
  actor: ActorContext,
  resource: Parameters<HostAuthResolver['resolveGrant']>[0]['resource']
): Promise<KernelGrant> {
  const role = actor.hostMeta?.['role'];
  if (role === 'assignment-policy' && actor.principalKind === 'system') {
    return {
      capabilities: new Set(['run:toggle_review', 'read:run_status', 'read:deliveries', 'read:verdicts_gated']),
      readableNamespaces: [actor.namespaceId],
    };
  }
  if (role === 'teacher') {
    const isPersonal = actor.hostMeta?.['accountKind'] === 'personal';
    const canReadRawVerdicts = !isPersonal || resource.runId === undefined;
    return {
      capabilities: new Set<KernelCapability>([
        'content:write',
        'spec:publish',
        'run:start',
        'verdict:assert',
        'verdict:revoke',
        'observation:write',
        'read:run_status',
        'read:deliveries',
        'read:verdicts_gated',
        ...(canReadRawVerdicts ? ['read:verdicts_raw' as const] : []),
        ...(isPersonal ? [] : ['read:outbox' as const]),
      ]),
      readableNamespaces: [actor.namespaceId],
      assertableVerdictLanes: ['manual', 'auto'],
      revocableVerdictLanes: ['manual'],
      allowedObservationTypes: isPersonal ? ['hint'] : ['hint', 'custom:rubric_review'],
      allowAssetDisclosure: true,
    };
  }
  if (role === 'personal') {
    // Personal accounts may author & practice inside their own namespace, never across learners
    if (resource.learnerId && resource.learnerId !== actor.principalId) {
      return { capabilities: new Set() };
    }
    return {
      capabilities: new Set([
        'content:write',
        'spec:publish',
        'run:start',
        'delivery:write',
        'verdict:assert',
        'verdict:revoke',
        'observation:write',
        'read:run_status',
        'read:deliveries',
        'read:verdicts_gated',
      ]),
      assertableVerdictLanes: ['self', 'auto'],
      revocableVerdictLanes: ['self'],
      allowedObservationTypes: ['hint'],
      allowAssetDisclosure: resource.runId === undefined,
    };
  }
  if (role === 'student') {
    // Students may only access runs belonging to themselves
    if (resource.learnerId && resource.learnerId !== actor.principalId) {
      return { capabilities: new Set() };
    }
    return {
      capabilities: new Set([
        'run:start',
        'delivery:write',
        'verdict:assert',
        'verdict:revoke',
        'observation:write',
        'read:run_status',
        'read:deliveries',
        'read:verdicts_gated',
      ]),
      assertableVerdictLanes: ['self'],
      revocableVerdictLanes: ['self'],
      allowedObservationTypes: ['hint'],
    };
  }
  // Fail-closed for any unknown role
  return { capabilities: new Set() };
}
