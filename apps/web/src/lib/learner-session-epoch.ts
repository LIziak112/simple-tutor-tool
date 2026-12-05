export interface LearnerSessionRef {
  readonly origin: string;
  readonly studentId: string;
}

let learnerSession: LearnerSessionRef | null = null;
let sessionEpoch = 0;

export function getLearnerSessionEpoch(): number {
  return sessionEpoch;
}

export function currentLearnerSession(): Readonly<LearnerSessionRef> | null {
  return learnerSession;
}

/** 账号切换或退出登录时推进会话代际，确保在途讲义事件队列不会跨账号写入或补发。 */
export function bindLearnerSession(session: LearnerSessionRef | null): void {
  if (
    learnerSession?.origin === session?.origin &&
    learnerSession?.studentId === session?.studentId
  ) {
    return;
  }
  sessionEpoch += 1;
  learnerSession =
    session === null
      ? null
      : { origin: session.origin, studentId: session.studentId };
}
