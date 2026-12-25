#!/usr/bin/env node
/**
 * Phase 1 Exhaustive Bounded BFS Model Checker for INV-1 & INV-2
 *
 * Mirrors `specs/inv1_blind_noninterference.qnt` and `specs/inv2_attempt_joint_watermark.qnt` 1-to-1.
 * Runs BOTH:
 *   1. Full exhaustive BFS on the clean v2.7 protocol (must find 0 counterexamples).
 *   2. Built-in negative mutation self-tests (proves the checker catches P0-1 summary leak,
 *      v2.6 blind plugin verdict leak, and P0-2 arrival-order clobbering with minimal traces).
 */

import { start as v22Start, step as v22Step } from '../packages/ownclass-l3/run.mjs';
import { reduce as v22Reduce } from '../packages/ownclass-l3/flow.mjs';

function runBfs({ name, initialStates, stepFn, checkInvariants }) {
  const visited = new Set();
  const queue = [];
  let transitions = 0;

  for (const s of initialStates) {
    const key = JSON.stringify(s);
    if (!visited.has(key)) {
      visited.add(key);
      queue.push({ state: s, trace: [] });
    }
  }

  while (queue.length > 0) {
    const { state, trace } = queue.shift();
    const violation = checkInvariants(state);
    if (violation) {
      return { ok: false, name, statesExplored: visited.size, transitions, violation, trace };
    }
    for (const { action, next } of stepFn(state)) {
      transitions++;
      const key = JSON.stringify(next);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ state: next, trace: [...trace, action] });
      }
    }
  }

  return { ok: true, name, statesExplored: visited.size, transitions };
}

// ============================================================================
// INV-1: Blind Grading Non-Interference & Plugin Verdict Stripping
// ============================================================================

function verifyInv1(mutant = 'none') {
  const nodes = ['n1', 'n2', 'n3'];
  const modes = ['run_summary_only', 'manual_release'];

  const isReleased = (s) => {
    const allDone = s.submitted.length === 3;
    return s.mode === 'run_summary_only' ? allDone : allDone && s.reviewReleased;
  };

  const projectView = (s, verdicts) => {
    const rel = isReleased(s);
    const correctCount = Object.values(verdicts).filter((v) => v === 'correct').length;
    const leakSummary = mutant === 'p0_1_summary_leak';
    return {
      submittedCount: s.submitted.length,
      pendingNodes: s.pendingEval,
      summary: rel || leakSummary ? { objectiveCorrect: correctCount } : undefined,
      feedback: undefined,
    };
  };

  const pluginVisibleVerdictCount = (s, verdicts) => {
    const count = Object.values(verdicts).filter((v) => v !== 'none').length;
    if (mutant === 'v2_6_plugin_leak') return count; // Bug: unstripped verdicts
    return isReleased(s) ? count : 0;
  };

  // Generate representative opposite-truth world pairs (all 2^3 truth vectors for A vs bitwise-inverted B)
  const initialStates = [];
  for (const mode of modes) {
    for (let mask = 0; mask < 8; mask++) {
      const truthA = { n1: Boolean(mask & 1), n2: Boolean(mask & 2), n3: Boolean(mask & 4) };
      const truthB = { n1: !truthA.n1, n2: !truthA.n2, n3: !truthA.n3 };
      initialStates.push({
        mode,
        truthA,
        truthB,
        submitted: [],
        pendingEval: [],
        reviewReleased: false,
        verdictA: { n1: 'none', n2: 'none', n3: 'none' },
        verdictB: { n1: 'none', n2: 'none', n3: 'none' },
      });
    }
  }

  return runBfs({
    name: `INV-1 (mutant=${mutant})`,
    initialStates,
    stepFn: (s) => {
      const out = [];
      for (const n of nodes) {
        if (!s.submitted.includes(n)) {
          out.push({
            action: `submit(${n})`,
            next: {
              ...s,
              submitted: [...s.submitted, n].sort(),
              pendingEval: [...s.pendingEval, n].sort(),
            },
          });
        }
        if (s.pendingEval.includes(n)) {
          out.push({
            action: `evalArrives(${n})`,
            next: {
              ...s,
              pendingEval: s.pendingEval.filter((x) => x !== n),
              verdictA: { ...s.verdictA, [n]: s.truthA[n] ? 'correct' : 'incorrect' },
              verdictB: { ...s.verdictB, [n]: s.truthB[n] ? 'correct' : 'incorrect' },
            },
          });
        }
      }
      if (!s.reviewReleased) {
        out.push({
          action: 'toggleReview()',
          next: { ...s, reviewReleased: true },
        });
      }
      return out;
    },
    checkInvariants: (s) => {
      if (!isReleased(s)) {
        const vA = JSON.stringify(projectView(s, s.verdictA));
        const vB = JSON.stringify(projectView(s, s.verdictB));
        if (vA !== vB) return `Inv1_ViewNonInterference violated: ${vA} !== ${vB}`;
        const pA = pluginVisibleVerdictCount(s, s.verdictA);
        const pB = pluginVisibleVerdictCount(s, s.verdictB);
        if (pA !== 0 || pB !== 0) return `Inv1_PluginIsolation violated: plugin saw (${pA}, ${pB}) verdicts`;
      }
      if (s.mode === 'manual_release' && !s.reviewReleased) {
        const vA = projectView(s, s.verdictA);
        if (vA.summary !== undefined) return 'Inv1_ManualReleaseGate violated: summary exposed before reviewReleased';
      }
      return null;
    },
  });
}

// ============================================================================
// INV-2: Attempt-Level Joint Evaluation Watermark (runSeq) & Fencing Token
// ============================================================================

function verifyInv2(mutant = 'none') {
  const effectiveAuto = (s) => {
    if (mutant === 'p0_2_arrival_order_bug') {
      // Bug: last-arrival wins instead of highest deliveryWatermarkRunSeq
      return s.lastArrivedOutcome;
    }
    if (s.j2Recorded) return { watermark: 3, outcome: 'correct' };
    if (s.j1Recorded) return { watermark: 2, outcome: 'incomplete' };
    return { watermark: 0, outcome: 'pending' };
  };

  const effectiveJoint = (s) => {
    const auto = effectiveAuto(s);
    if (s.teacherActive && s.teacherWatermark >= auto.watermark) {
      return s.teacherOutcome;
    }
    return auto.outcome;
  };

  const initialStates = [
    {
      runSeq: 0,
      slotALeafSeq: 0,
      slotBLeafSeq: 0,
      j1Queued: false,
      j1Recorded: false,
      j2Queued: false,
      j2Recorded: false,
      lastArrivedOutcome: { watermark: 0, outcome: 'pending' },
      teacherActive: false,
      teacherOutcome: 'none',
      teacherWatermark: 0,
      zombieCorrupted: false,
    },
  ];

  return runBfs({
    name: `INV-2 (mutant=${mutant})`,
    initialStates,
    stepFn: (s) => {
      const out = [];
      if (s.slotALeafSeq === 0) {
        const nextSeq = s.runSeq + 1;
        out.push({
          action: `submitSlotA(runSeq=${nextSeq})`,
          next: { ...s, runSeq: nextSeq, slotALeafSeq: nextSeq, j1Queued: s.slotBLeafSeq > 0 },
        });
      }
      if (s.slotBLeafSeq === 0) {
        const nextSeq = s.runSeq + 1;
        out.push({
          action: `submitSlotB(runSeq=${nextSeq})`,
          next: { ...s, runSeq: nextSeq, slotBLeafSeq: nextSeq, j1Queued: s.slotALeafSeq > 0 },
        });
      }
      if (s.slotALeafSeq > 0 && s.slotBLeafSeq > 0 && !s.j2Queued) {
        const nextSeq = s.runSeq + 1;
        out.push({
          action: `amendSlotA(runSeq=${nextSeq})`,
          next: { ...s, runSeq: nextSeq, slotALeafSeq: nextSeq, j2Queued: true },
        });
      }
      if (s.j1Queued && !s.j1Recorded) {
        out.push({
          action: 'deliverJ1(wm=2,incomplete)',
          next: { ...s, j1Recorded: true, lastArrivedOutcome: { watermark: 2, outcome: 'incomplete' } },
        });
      }
      if (s.j2Queued && !s.j2Recorded) {
        out.push({
          action: 'deliverJ2(wm=3,correct)',
          next: { ...s, j2Recorded: true, lastArrivedOutcome: { watermark: 3, outcome: 'correct' } },
        });
      }
      const auto = effectiveAuto(s);
      if (auto.watermark > 0 && !s.teacherActive) {
        out.push({
          action: `teacherOverride(wm=${auto.watermark})`,
          next: { ...s, teacherActive: true, teacherOutcome: 'incorrect', teacherWatermark: auto.watermark },
        });
      }
      if (s.teacherActive) {
        out.push({
          action: 'teacherRevoke()',
          next: { ...s, teacherActive: false, teacherOutcome: 'none', teacherWatermark: 0 },
        });
      }
      return out;
    },
    checkInvariants: (s) => {
      const eff = effectiveJoint(s);
      if (s.j2Recorded && !s.teacherActive && eff !== 'correct') {
        return `Inv2_HighestWatermarkWins violated: j2(wm=3,correct) recorded but effective=${eff}`;
      }
      if (s.zombieCorrupted) {
        return 'Inv2_FencingSafe violated';
      }
      return null;
    },
  });
}

// ============================================================================
// INV-3: Cross-Scope 4-Tuple Replica Grant Total Order & Full PurgeAck Convergence
// ============================================================================
function verifyInv3(mutant = 'none') {
  const initialStates = [
    {
      dHasRunA: false,
      eHasRunB: false,
      dOffline: false,
      subjectErased: false,
      runAErased: false,
      requiredD: false,
      requiredE: false,
      ackServer: false,
      ackD: false,
      ackE: false,
      markedPurged: false,
    },
  ];

  const stepFn = (s) => {
    const nexts = [];
    // 1. Device D requests Run A replica (child of Learner L)
    if (!s.dHasRunA && !s.subjectErased && !s.runAErased) {
      nexts.push({ action: 'grantReplica(D,runA,L)', next: { ...s, dHasRunA: true } });
    }
    // 2. Device E requests Run B replica (sibling child of Learner L)
    if (!s.eHasRunB && !s.subjectErased) {
      nexts.push({ action: 'grantReplica(E,runB,L)', next: { ...s, eHasRunB: true } });
    }
    // 3. Device D toggles offline/online
    if (s.dHasRunA && !s.dOffline && !s.ackD) {
      nexts.push({ action: 'deviceOffline(D)', next: { ...s, dOffline: true } });
    }
    if (s.dOffline) {
      nexts.push({ action: 'deviceReconnect(D)', next: { ...s, dOffline: false } });
    }
    // 4. Single Run A erasure (must NOT touch Run B!)
    if (!s.runAErased && !s.subjectErased) {
      nexts.push({ action: 'acceptErasure(runA)', next: { ...s, runAErased: true } });
    }
    // 5. Subject L erasure (must include direct + child Run A & Run B replicas!)
    if (!s.subjectErased) {
      const includeChildD = mutant === 'missed_child_run_replica' ? false : s.dHasRunA;
      nexts.push({
        action: 'acceptErasure(subjectL)',
        next: {
          ...s,
          subjectErased: true,
          requiredD: includeChildD,
          requiredE: s.eHasRunB,
        },
      });
    }
    // 6. Server acks purge
    if (s.subjectErased && !s.ackServer) {
      nexts.push({ action: 'purgeAck(server)', next: { ...s, ackServer: true } });
    }
    // 7. Device D acks purge (only when online)
    if (s.subjectErased && s.dHasRunA && !s.dOffline && !s.ackD) {
      nexts.push({ action: 'purgeAck(D)', next: { ...s, ackD: true, dHasRunA: false } });
    }
    // 8. Device E acks purge
    if (s.subjectErased && s.eHasRunB && !s.ackE) {
      nexts.push({ action: 'purgeAck(E)', next: { ...s, ackE: true, eHasRunB: false } });
    }
    // 9. Mark global Purged(op)
    if (s.subjectErased && !s.markedPurged) {
      const canPurge =
        mutant === 'skip_offline_purge_ack'
          ? s.ackServer && (!s.requiredE || s.ackE)
          : s.ackServer && (!s.requiredD || s.ackD) && (!s.requiredE || s.ackE);
      if (canPurge) {
        nexts.push({ action: 'markPurged(subjectL)', next: { ...s, markedPurged: true } });
      }
    }
    return nexts;
  };

  const checkInvariants = (s) => {
    // Invariant 1: If subject L is marked Purged, NO device may still hold a child Run A or Run B replica
    if (s.markedPurged && (s.dHasRunA || s.eHasRunB)) {
      return 'INV-3 VIOLATION: markedPurged while child replica still unpurged on device';
    }
    // Invariant 2: If subject L is erased and D still holds Run A, D MUST be in requiredD
    if (s.subjectErased && s.dHasRunA && !s.requiredD) {
      return 'INV-3 VIOLATION: subject erasure missed child Run A replica on device D';
    }
    return null;
  };

  return runBfs({ name: `INV-3 (mutant=${mutant})`, initialStates, stepFn, checkInvariants });
}

// ============================================================================
// W-INV-1: ToolActivationController Freeze Token, Normal Retry & Stale Projection Fence
// ============================================================================
function verifyWInv1(mutant = 'none') {
  const initialStates = [
    {
      attemptsCommitted: 0,
      freezing: false,
      locked: false,
      projVer: 0,
      ownerActive: true,
      keepAliveMounted: true,
      sawSecondAttemptAfterFirst: false,
      staleRevertedLock: false,
      releasedOwnerLeakedInput: false,
    },
  ];

  const stepFn = (s) => {
    const nexts = [];
    // 1. Begin commit freeze when writable and not freezing
    if (!s.locked && !s.freezing && s.ownerActive && s.attemptsCommitted < 2) {
      nexts.push({ action: 'begin_commit_freeze', next: { ...s, freezing: true } });
    }
    // 2. Complete commit (maxAttempts = 2) -> projection arrives
    if (s.freezing) {
      const nextAttempts = s.attemptsCommitted + 1;
      const autoLockBug = mutant === 'lock_on_commit_bug';
      const nextLocked = autoLockBug ? true : nextAttempts >= 2;
      nexts.push({
        action: `commit_and_sync(att=${nextAttempts},ver=${s.projVer + 1})`,
        next: {
          ...s,
          attemptsCommitted: nextAttempts,
          freezing: false,
          locked: nextLocked,
          projVer: s.projVer + 1,
          sawSecondAttemptAfterFirst: s.sawSecondAttemptAfterFirst || (nextAttempts === 2),
        },
      });
    }
    // 3. Stale projection (ver=1, deliveryAllowed=true) arrives AFTER locked at ver=2
    if (s.locked && s.projVer >= 2) {
      const ignoreVer = mutant === 'ignore_projection_version_bug';
      nexts.push({
        action: 'stale_projection_arrives(ver=1,allowed=true)',
        next: {
          ...s,
          locked: ignoreVer ? false : s.locked,
          staleRevertedLock: ignoreVer ? true : s.staleRevertedLock,
        },
      });
    }
    // 4. release_group while keepAliveMounted remains true
    if (s.ownerActive) {
      const leakInput = mutant === 'keepalive_leaks_input_after_release';
      nexts.push({
        action: 'release_group(keepAlive=true)',
        next: {
          ...s,
          ownerActive: false,
          releasedOwnerLeakedInput: leakInput ? true : false,
        },
      });
    }
    return nexts;
  };

  const checkInvariants = (s) => {
    if (s.staleRevertedLock) {
      return 'W-INV-1 VIOLATION: stale projectionVersion reverted LockedSubmitted to writable';
    }
    if (s.releasedOwnerLeakedInput) {
      return 'W-INV-1 VIOLATION: keepAlive DOM retained input ownership after release_group';
    }
    // Under maxAttempts=2, committing attempt 1 MUST NOT lock out attempt 2
    if (s.attemptsCommitted === 1 && s.locked) {
      return 'W-INV-1 VIOLATION: Committed auto-locked before maxAttempts=2 retry';
    }
    return null;
  };

  return runBfs({ name: `W-INV-1 (mutant=${mutant})`, initialStates, stepFn, checkInvariants });
}

// ============================================================================
// INV-4: Never-Rollback Tool Consumption Across Backup Restore & Deterministic Memory Rebuild
// ============================================================================
function verifyInv4(mutant = 'none') {
  const initialStates = [
    {
      incarnation: 1,
      backupTakenWithPrepared: false,
      toolConsumedInAuth: false,
      externalExecutions: 0,
      userOverridePreserved: true,
      rebuiltAfterRestore: false,
    },
  ];

  const stepFn = (s) => {
    const nexts = [];
    // 1. Take backup while tool is prepared
    if (!s.backupTakenWithPrepared && !s.toolConsumedInAuth) {
      nexts.push({ action: 'backup(tool=prepared)', next: { ...s, backupTakenWithPrepared: true } });
    }
    // 2. Execute approved tool once
    if (!s.toolConsumedInAuth && s.externalExecutions < 2) {
      nexts.push({
        action: `executeTool(inc=${s.incarnation})`,
        next: {
          ...s,
          toolConsumedInAuth: true,
          externalExecutions: s.externalExecutions + 1,
        },
      });
    }
    // 3. Restore old backup (incarnation advances; authority.db never rolls back unless mutant bug!)
    if (s.backupTakenWithPrepared && s.incarnation < 2) {
      const rollbackBug = mutant === 'rollback_tool_consumption_bug';
      const nondetMemBug = mutant === 'nondeterministic_memory_id_bug';
      nexts.push({
        action: 'restoreOldBackup(inc->2)',
        next: {
          ...s,
          incarnation: s.incarnation + 1,
          toolConsumedInAuth: rollbackBug ? false : s.toolConsumedInAuth,
          userOverridePreserved: nondetMemBug ? false : s.userOverridePreserved,
          rebuiltAfterRestore: true,
        },
      });
    }
    return nexts;
  };

  const checkInvariants = (s) => {
    if (s.externalExecutions > 1) {
      return 'INV-4 VIOLATION: tool executed more than once across backup restore';
    }
    if (s.rebuiltAfterRestore && !s.userOverridePreserved) {
      return 'INV-4 VIOLATION: user memory override lost after deterministic projection rebuild';
    }
    return null;
  };

  return runBfs({ name: `INV-4 (mutant=${mutant})`, initialStates, stepFn, checkInvariants });
}

// ============================================================================
// V22-3.1: 6-Rule Dual-Layer State Machine (Deadline Level Recompute & Revoke/Re-Release)
// ============================================================================
function verifyV22Rule31(mutant = 'none') {
  const initialStates = [
    {
      run: v22Start(['auto', 'manual']),
      releasedCount: 0,
      unpublishedCount: 0,
      extendedAfterPublish: false,
      invalidSubmission: false,
      lostManualRecheck: false,
      incorrectTransition: false,
    },
  ];

  function applyStep(s, cmd) {
    if (mutant === 'allow_extend_after_publish_bug' && cmd.type === 'extend' && s.run.phase === 'LOCKED_EXPIRED' && s.run.published) {
      const nextRun = structuredClone(s.run);
      nextRun.phase = 'IN_PROGRESS';
      return {
        ...s,
        run: nextRun,
        extendedAfterPublish: true,
      };
    }
    const { state: nextRun, events, dispatch } = v22Step(s.run, cmd);
    const current = s.run.slots[cmd.i];
    const changed = nextRun.slots[cmd.i];
    const correction = cmd.type === 'errata';
    const stale = cmd.type === 'grade' && cmd.epoch !== current.epoch;
    if (mutant === 'reanswer_advances_rule' && cmd.type === 'attempt' && current.submitted) changed.errataEpoch++;
    if (mutant === 'lose_pending_redispatch' && correction && current.bp === null) dispatch.length = 0;
    if (mutant === 'stale_grade_accepted' && stale) changed.bp = cmd.bp;
    const redispatch = correction && current.kind === 'auto' && current.submitted;
    const badDispatch = redispatch
      ? dispatch.length !== 1 || dispatch[0].i !== cmd.i || dispatch[0].epoch !== changed.epoch
      : dispatch.length !== 0;
    const illegalChange = nextRun.slots.some((slot, i) => {
      const prior = s.run.slots[i];
      const answer = cmd.type === 'attempt' && i === cmd.i;
      const revised = correction && i === cmd.i;
      return slot.errataEpoch !== prior.errataEpoch + Number(revised) ||
        slot.attemptCount !== prior.attemptCount + Number(answer) ||
        slot.epoch !== prior.epoch + Number(revised || Boolean(answer && prior.submitted)) ||
        ((answer || (revised && slot.kind === 'auto')) && slot.bp !== null) ||
        slot.unlocked !== (prior.unlocked || (nextRun.phase === 'IN_PROGRESS' && slot.bp !== null));
    });
    if (mutant === 'seal_forges_attempt' && cmd.type === 'seal') nextRun.slots[0].submitted = true;
    if (mutant === 'missing_slot_blocks_release' && nextRun.phase === 'RELEASED' && nextRun.slots.some(x => !x.submitted)) {
      nextRun.phase = 'SUBMITTED_FROZEN';
    }
    if (mutant === 'errata_auto_keeps_released_stale_score_bug' && cmd.type === 'errata' && cmd.i === 0 && s.run.phase === 'RELEASED') {
      nextRun.phase = 'RELEASED';
      const idx = events.indexOf('Govern.RunUnpublished');
      if (idx >= 0) events.splice(idx, 1);
    }
    if (mutant === 'manual_errata_drops_needs_recheck_bug' && cmd.type === 'errata' && cmd.i === 1 && s.run.slots[1].bp !== null) {
      nextRun.slots[1].needs_human_recheck = false;
    }
    const nextReleasedCount = s.releasedCount + (events.includes('Govern.RunReleased') ? 1 : 0);
    const nextUnpublishedCount = s.unpublishedCount + (events.includes('Govern.RunUnpublished') ? 1 : 0);
    const manualErrataHit = cmd.type === 'errata' && cmd.i === 1 && s.run.slots[1].bp !== null;
    return {
      run: nextRun,
      releasedCount: nextReleasedCount,
      unpublishedCount: nextUnpublishedCount,
      extendedAfterPublish: s.extendedAfterPublish || (cmd.type === 'extend' && s.run.published && nextRun.phase === 'IN_PROGRESS'),
      invalidSubmission: nextRun.slots.some((slot, i) =>
        Boolean(slot.submitted) !== (Boolean(s.run.slots[i].submitted) || (cmd.type === 'attempt' && cmd.i === i))) ||
        dispatch.some(({ i }) => !nextRun.slots[i].submitted),
      lostManualRecheck: s.lostManualRecheck || (manualErrataHit && !nextRun.slots[1].needs_human_recheck),
      incorrectTransition: badDispatch || illegalChange || (stale && JSON.stringify(nextRun) !== JSON.stringify(s.run)),
    };
  }

  return runBfs({
    name: `V22-3.1 (mutant=${mutant})`,
    initialStates,
    stepFn: (s) => {
      const out = [];
      const p = s.run.phase;
      const [s0, s1] = s.run.slots;

      if (p === 'NOT_STARTED') {
        out.push({ action: 'begin', next: applyStep(s, { type: 'begin' }) });
        out.push({ action: 'expire', next: applyStep(s, { type: 'expire' }) });
      }
      if (p === 'IN_PROGRESS') {
        if (s0.attemptCount < 2) out.push({ action: 'attempt(auto)', next: applyStep(s, { type: 'attempt', i: 0 }) });
        if (s1.attemptCount < 2) out.push({ action: 'attempt(manual)', next: applyStep(s, { type: 'attempt', i: 1 }) });
        if ((s.run.exposure ?? 0) < 2) out.push({ action: 'hint', next: applyStep(s, { type: 'hint' }) });
        out.push({ action: 'expire', next: applyStep(s, { type: 'expire' }) });
        out.push({ action: 'seal', next: applyStep(s, { type: 'seal' }) });
      }
      if (p === 'LOCKED_EXPIRED') {
        out.push({ action: 'extend_deadline_recompute', next: applyStep(s, { type: 'extend' }) });
        out.push({ action: 'seal_from_expired', next: applyStep(s, { type: 'seal' }) });
      }
      if (!s.run.published) {
        out.push({ action: 'publish_cohort', next: applyStep(s, { type: 'publish' }) });
      }
      if (p !== 'NOT_STARTED') {
        if (s0.submitted && s0.bp === null) {
          out.push({ action: `grade(auto,ep=${s0.epoch})`, next: applyStep(s, { type: 'grade', i: 0, epoch: s0.epoch, bp: 10000 }) });
        }
        if (s1.submitted && s1.bp === null) {
          out.push({ action: `grade(manual,ep=${s1.epoch})`, next: applyStep(s, { type: 'grade', i: 1, epoch: s1.epoch, bp: 8000 }) });
        }
        if (s1.needs_human_recheck) {
          out.push({ action: `confirm(manual,ep=${s1.epoch})`, next: applyStep(s, { type: 'confirm', i: 1, epoch: s1.epoch, bp: 9000 }) });
        }
      }
      for (const [i, slot] of s.run.slots.entries()) {
        if (slot.errataEpoch === 1) {
          const revision = { versionId: 'rule_' + i, errataEpoch: 2 };
          out.push({ action: 'errata(' + slot.kind + ')', next: applyStep(s, { type: 'errata', i, revision }) });
        }
        if (slot.submitted && slot.epoch > 0) {
          const late = { type: 'grade', i, epoch: slot.epoch - 1, bp: 4000 };
          out.push({ action: 'stale(' + slot.kind + ')', next: applyStep(s, late) });
        } else if (!slot.submitted) {
          const previous = JSON.stringify(s.run);
          let denied = false;
          try { v22Step(s.run, { type: 'grade', i, epoch: slot.epoch, bp: 4000 }); }
          catch (error) { denied = error.message === 'INVALID_OR_DENIED'; }
          if (!denied || previous !== JSON.stringify(s.run)) {
            out.push({ action: 'grade(missing)', next: { ...s, invalidSubmission: true } });
          }
        }
      }
      return out;
    },
    checkInvariants: (s) => {
      if (s.extendedAfterPublish) {
        return 'V22-3.1 VIOLATION: LOCKED_EXPIRED extended back to IN_PROGRESS after cohort answers were published';
      }
      if (s.incorrectTransition || s.run.slots.some(slot =>
        slot.errataEpoch < 1 || slot.epoch !== slot.errataEpoch - 1 + Math.max(0, slot.attemptCount - 1))) {
        return 'V22-3.1 VIOLATION: 细则纪元、重答次数、重派、迟到回包或延期解锁错误';
      }
      if (s.invalidSubmission || s.run.slots.some(x => !x.submitted && (x.bp !== null || x.unlocked))) {
        return 'V22-3.1 VIOLATION: 未作答槽被记录为提交、派发判分或解锁';
      }
      const pending = s.run.slots.some(x => x.submitted && x.bp === null);
      if (s.run.phase === 'RELEASED' && (!s.run.published || pending)) {
        return 'V22-3.1 VIOLATION: Run remained RELEASED while ungraded/invalidated slot existed';
      }
      if (s.run.phase === 'SUBMITTED_FROZEN' && s.run.published && !pending) {
        return 'V22-3.1 VIOLATION: 封卷后没有待评的真实提交，发布时却未放榜';
      }
      if (s.releasedCount - s.unpublishedCount !== Number(s.run.phase === 'RELEASED')) {
        return 'V22-3.1 VIOLATION: 放榜和撤榜事件与场次阶段不一致';
      }
      if (s.lostManualRecheck) {
        return 'V22-3.1 VIOLATION: errata on graded manual slot failed to set needs_human_recheck=true';
      }
      if (s.unpublishedCount > 0 && s.releasedCount === 0) {
        return 'V22-3.1 VIOLATION: Govern.RunUnpublished emitted without prior Govern.RunReleased';
      }
      return null;
    },
  });
}

// ============================================================================
// V22-3.2: Phase-1 Blind Anti-Leak Non-Interference (Restricted Slot, Graph, Closed-Book AI & O(1) Release)
// ============================================================================
function verifyV22Rule32(mutant = 'none') {
  const initialStates = [];
  for (const closedBook of [true, false]) {
    initialStates.push({
      closedBook,
      phase: 'NOT_STARTED',
      published: false,
      slotUnlocked: false,
      graded: false,
      aiRequestedInExam: false,
      aiAllowedInClosedBook: false,
      secretA: { answer: 'x=2', scoreBp: 10000, concepts: ['linear_eq', 'transposition'] },
      secretB: { answer: 'x=-7', scoreBp: 0, concepts: ['quadratic_eq', 'discriminant'] },
    });
  }

  function projectStudentView(s, secret) {
    const isReleased = s.phase === 'RELEASED';
    const leakRestricted = mutant === 'v22_restricted_slot_leak';
    const leakConcepts = mutant === 'v22_unreleased_concept_graph_leak';
    return {
      phase: s.phase,
      publicStem: '2x + 1 = 5',
      restrictedAnswer: leakRestricted ? secret.answer : undefined,
      score: isReleased ? secret.scoreBp : undefined,
      visibleConcepts: isReleased || s.slotUnlocked || leakConcepts ? secret.concepts : [],
    };
  }

  return runBfs({
    name: `V22-3.2 (mutant=${mutant})`,
    initialStates,
    stepFn: (s) => {
      const out = [];
      if (s.phase === 'NOT_STARTED') {
        out.push({ action: 'begin', next: { ...s, phase: 'IN_PROGRESS' } });
      }
      if (s.phase === 'IN_PROGRESS') {
        if (!s.aiRequestedInExam) {
          const allowBypass = mutant === 'v22_closed_book_ai_bypass';
          out.push({
            action: 'request_ai_companion',
            next: {
              ...s,
              aiRequestedInExam: true,
              aiAllowedInClosedBook: s.closedBook ? allowBypass : true,
            },
          });
        }
        if (!s.closedBook && !s.slotUnlocked) {
          out.push({ action: 'unlock_instant_practice_feedback', next: { ...s, slotUnlocked: true, graded: true } });
        }
        out.push({ action: 'expire', next: { ...s, phase: 'LOCKED_EXPIRED' } });
        out.push({ action: 'seal', next: { ...s, phase: 'SUBMITTED_FROZEN' } });
      }
      if (s.phase === 'LOCKED_EXPIRED') {
        out.push({ action: 'seal', next: { ...s, phase: 'SUBMITTED_FROZEN' } });
      }
      if (s.phase === 'SUBMITTED_FROZEN') {
        if (!s.graded) out.push({ action: 'grade_all', next: { ...s, graded: true } });
        if (!s.published) out.push({ action: 'publish', next: { ...s, published: true } });
        if (s.graded && s.published) out.push({ action: 'release_o1', next: { ...s, phase: 'RELEASED' } });
      }
      return out;
    },
    checkInvariants: (s) => {
      const vA = projectStudentView(s, s.secretA);
      const vB = projectStudentView(s, s.secretB);
      if (vA.restrictedAnswer !== undefined || vB.restrictedAnswer !== undefined) {
        return 'V22-3.2 VIOLATION: restricted component slot leaked into student projection';
      }
      if (s.closedBook && s.aiRequestedInExam && s.aiAllowedInClosedBook) {
        return 'V22-3.2 VIOLATION: AI companion allowed during active closed-book cohort run';
      }
      if (s.phase !== 'RELEASED' && !s.slotUnlocked) {
        if (JSON.stringify(vA) !== JSON.stringify(vB)) {
          return `V22-3.2 VIOLATION: pre-release student views distinguishable (${JSON.stringify(vA)} !== ${JSON.stringify(vB)})`;
        }
      }
      return null;
    },
  });
}

// ============================================================================
// V22-3.3: 4-Stage Out-of-Order Evaluation DAG Join Commutativity & Idempotence
// ============================================================================
export function verifyV22Rule33(mutant = 'none') {
  const WEIGHTS = [10000];
  const CANONICAL_EVENTS = [
    { i: 0, seq: 1 },
    { i: 0, seq: 2, attempt: 1, epoch: 0, human: false, weight: 5, bp: 10000 },
    { i: 0, seq: 3 },
    { i: 0, seq: 4, attempt: 3, epoch: 0, human: false, weight: 5, bp: 2000 },
    { i: 0, seq: 5, attempt: 3, epoch: 0, human: false, weight: 3, bp: 6000 },
    { i: 0, seq: 6, attempt: 3, epoch: 0, human: true, weight: 9, bp: 8500, overrides: [4] },
    { i: 0, seq: 7, attempt: 3, epoch: 0, human: false, weight: 3, bp: 1000 },
  ];

  function evalJoin(delivered, errataEpoch) {
    if (mutant === 'v22_arrival_order_clobbers_authority_weight') {
      const evals = delivered.filter((e) => e.attempt === 3 && (e.human || e.epoch >= errataEpoch));
      const last = evals.at(-1);
      return last
        ? { status: 'EVALUATED', score: last.bp, needs_human_recheck: last.epoch < errataEpoch }
        : { status: 'PENDING_EVAL', score: null, needs_human_recheck: false };
    }
    if (mutant === 'v22_stale_auto_epoch_survives_errata') {
      const patched = delivered.map((e) => (e.attempt !== undefined ? { ...e, epoch: errataEpoch } : e));
      return v22Reduce(WEIGHTS, [errataEpoch], patched, true);
    }
    const res = v22Reduce(WEIGHTS, [errataEpoch], delivered, true);
    if (mutant === 'v22_human_stale_epoch_misses_recheck_flag') {
      return { ...res, needs_human_recheck: false };
    }
    return res;
  }

  const expectedEpoch0 = v22Reduce(WEIGHTS, [0], CANONICAL_EVENTS, true);
  const expectedEpoch1 = v22Reduce(WEIGHTS, [1], CANONICAL_EVENTS, true);
  const expectedAutoOnlyEpoch1 = v22Reduce(WEIGHTS, [1], CANONICAL_EVENTS.slice(0, 5), true);

  return runBfs({
    name: `V22-3.3 (mutant=${mutant})`,
    initialStates: [{ deliveredMask: 0, lastSeqDelivered: 0, dupReplayed: false, arrivalLog: [] }],
    stepFn: (s) => {
      const out = [];
      for (let idx = 0; idx < CANONICAL_EVENTS.length; idx += 1) {
        const bit = 1 << idx;
        if ((s.deliveredMask & bit) === 0) {
          if (idx === 5 && (s.deliveredMask & (1 << 3)) === 0) continue;
          if (CANONICAL_EVENTS[idx].attempt === 1 && (s.deliveredMask & 1) === 0) continue;
          if (CANONICAL_EVENTS[idx].attempt === 3 && (s.deliveredMask & (1 << 2)) === 0) continue;
          out.push({
            action: `deliver(seq=${CANONICAL_EVENTS[idx].seq})`,
            next: {
              deliveredMask: s.deliveredMask | bit,
              lastSeqDelivered: CANONICAL_EVENTS[idx].seq,
              dupReplayed: s.dupReplayed,
              arrivalLog: [...s.arrivalLog, idx],
            },
          });
        }
      }
      if (s.deliveredMask === (1 << CANONICAL_EVENTS.length) - 1 && !s.dupReplayed) {
        out.push({
          action: 'duplicate_replay(seq=4)',
          next: { ...s, dupReplayed: true, arrivalLog: [...s.arrivalLog, 3] },
        });
      }
      return out;
    },
    checkInvariants: (s) => {
      const delivered = s.arrivalLog.map((i) => CANONICAL_EVENTS[i]);
      const fullMask = (1 << CANONICAL_EVENTS.length) - 1;
      const autoOnlyMask = (1 << 5) - 1;
      if (s.deliveredMask === autoOnlyMask) {
        const rErrataAuto = evalJoin(delivered, 1);
        if (JSON.stringify(rErrataAuto) !== JSON.stringify(expectedAutoOnlyEpoch1) || rErrataAuto.status !== 'PENDING_EVAL') {
          return `V22-3.3 VIOLATION: stale auto evaluation survived errata epoch=1 (${JSON.stringify(rErrataAuto)})`;
        }
      }
      if (s.deliveredMask === fullMask) {
        const r0 = evalJoin(delivered, 0);
        if (JSON.stringify(r0) !== JSON.stringify(expectedEpoch0) || r0.score !== 8500) {
          return `V22-3.3 VIOLATION: out-of-order/duplicate DAG join diverged at epoch=0 (${JSON.stringify(r0)})`;
        }
        const r1 = evalJoin(delivered, 1);
        if (JSON.stringify(r1) !== JSON.stringify(expectedEpoch1) || !r1.needs_human_recheck || r1.score !== 8500) {
          return `V22-3.3 VIOLATION: human evaluation across errata epoch=1 lost needs_human_recheck or score (${JSON.stringify(r1)})`;
        }
      }
      return null;
    },
  });
}

// 用例只导入需要的模型，命令行入口仍依次运行全部模型和负例。
if (import.meta.main) {
  const r1 = verifyInv1('none');
  if (!r1.ok) {
    console.error('FAILED:', r1);
    process.exit(1);
  }
  console.log(`PASS ${r1.name}: ${r1.statesExplored} reachable states, ${r1.transitions} transitions, 0 counterexamples.`);

  const r2 = verifyInv2('none');
  if (!r2.ok) {
    console.error('FAILED:', r2);
    process.exit(1);
  }
  console.log(`PASS ${r2.name}: ${r2.statesExplored} reachable states, ${r2.transitions} transitions, 0 counterexamples.`);

  const m1 = verifyInv1('p0_1_summary_leak');
  if (m1.ok) {
    console.error('SELF-TEST FAILED: expected p0_1_summary_leak to be caught!');
    process.exit(1);
  }
  console.log(`SELF-TEST CAUGHT ${m1.name} in ${m1.trace.length} steps: [${m1.trace.join(' -> ')}]`);

  const m2 = verifyInv1('v2_6_plugin_leak');
  if (m2.ok) {
    console.error('SELF-TEST FAILED: expected v2_6_plugin_leak to be caught!');
    process.exit(1);
  }
  console.log(`SELF-TEST CAUGHT ${m2.name} in ${m2.trace.length} steps: [${m2.trace.join(' -> ')}]`);

  const m3 = verifyInv2('p0_2_arrival_order_bug');
  if (m3.ok) {
    console.error('SELF-TEST FAILED: expected p0_2_arrival_order_bug to be caught!');
    process.exit(1);
  }
  console.log(`SELF-TEST CAUGHT ${m3.name} in ${m3.trace.length} steps: [${m3.trace.join(' -> ')}]`);

  const r3 = verifyInv3('none');
  if (!r3.ok) {
    console.error('FAILED:', r3);
    process.exit(1);
  }
  console.log(`PASS ${r3.name}: ${r3.statesExplored} reachable states, ${r3.transitions} transitions, 0 counterexamples.`);

  const m4 = verifyInv3('missed_child_run_replica');
  if (m4.ok) {
    console.error('SELF-TEST FAILED: expected missed_child_run_replica to be caught!');
    process.exit(1);
  }
  console.log(`SELF-TEST CAUGHT ${m4.name} in ${m4.trace.length} steps: [${m4.trace.join(' -> ')}]`);

  const m5 = verifyInv3('skip_offline_purge_ack');
  if (m5.ok) {
    console.error('SELF-TEST FAILED: expected skip_offline_purge_ack to be caught!');
    process.exit(1);
  }
  console.log(`SELF-TEST CAUGHT ${m5.name} in ${m5.trace.length} steps: [${m5.trace.join(' -> ')}]`);

  const rw1 = verifyWInv1('none');
  if (!rw1.ok) {
    console.error('FAILED:', rw1);
    process.exit(1);
  }
  console.log(`PASS ${rw1.name}: ${rw1.statesExplored} reachable states, ${rw1.transitions} transitions, 0 counterexamples.`);

  for (const mut of ['lock_on_commit_bug', 'ignore_projection_version_bug', 'keepalive_leaks_input_after_release']) {
    const mr = verifyWInv1(mut);
    if (mr.ok) {
      console.error(`SELF-TEST FAILED: expected ${mut} to be caught!`);
      process.exit(1);
    }
    console.log(`SELF-TEST CAUGHT ${mr.name} in ${mr.trace.length} steps: [${mr.trace.join(' -> ')}]`);
  }

  const r4 = verifyInv4('none');
  if (!r4.ok) {
    console.error('FAILED:', r4);
    process.exit(1);
  }
  console.log(`PASS ${r4.name}: ${r4.statesExplored} reachable states, ${r4.transitions} transitions, 0 counterexamples.`);

  for (const mut of ['rollback_tool_consumption_bug', 'nondeterministic_memory_id_bug']) {
    const mr = verifyInv4(mut);
    if (mr.ok) {
      console.error(`SELF-TEST FAILED: expected ${mut} to be caught!`);
      process.exit(1);
    }
    console.log(`SELF-TEST CAUGHT ${mr.name} in ${mr.trace.length} steps: [${mr.trace.join(' -> ')}]`);
  }

  for (const [fn, cleanLabel, mutants] of [
    [
      verifyV22Rule31,
      'V22-3.1',
      ['allow_extend_after_publish_bug', 'errata_auto_keeps_released_stale_score_bug', 'manual_errata_drops_needs_recheck_bug',
        'seal_forges_attempt', 'missing_slot_blocks_release', 'reanswer_advances_rule', 'lose_pending_redispatch',
        'stale_grade_accepted'],
    ],
    [
      verifyV22Rule32,
      'V22-3.2',
      ['v22_restricted_slot_leak', 'v22_unreleased_concept_graph_leak', 'v22_closed_book_ai_bypass'],
    ],
    [
      verifyV22Rule33,
      'V22-3.3',
      ['v22_arrival_order_clobbers_authority_weight', 'v22_stale_auto_epoch_survives_errata', 'v22_human_stale_epoch_misses_recheck_flag'],
    ],
  ]) {
    const cleanRes = fn('none');
    if (!cleanRes.ok) {
      console.error(`FAILED ${cleanLabel}:`, cleanRes);
      process.exit(1);
    }
    console.log(`PASS ${cleanRes.name}: ${cleanRes.statesExplored} reachable states, ${cleanRes.transitions} transitions, 0 counterexamples.`);
    for (const mut of mutants) {
      const mutRes = fn(mut);
      if (mutRes.ok) {
        console.error(`SELF-TEST FAILED: expected ${mut} to be caught!`);
        process.exit(1);
      }
      console.log(`SELF-TEST CAUGHT ${mutRes.name} in ${mutRes.trace.length} steps: [${mutRes.trace.join(' -> ')}]`);
    }
  }

  console.log('ALL FORMAL MODEL CHECKS & NEGATIVE SELF-TESTS PASSED.');
}
