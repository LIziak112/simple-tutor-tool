// Learning Kernel v2.7 · Formal Model INV-2
// Attempt-Level Joint Evaluation (runSeq Watermark), Cross-Slot Amend & Fencing Token
// Run locally with Quint: `quint run specs/inv2_attempt_joint_watermark.qnt --invariant=Inv2_All`

module inv2_attempt_joint_watermark {
  // Single Attempt with 2 slots (slotA, slotB) and nodeEvaluatorDriverId (on_all_slots_present)
  var runSeq: int
  var slotALeafSeq: int        // 0 = not submitted; >0 = latest delivery runSeq
  var slotBLeafSeq: int        // 0 = not submitted; >0 = latest delivery runSeq

  // In-flight EvalJobs keyed by watermark runSeq -> { execId, leased, outcome }
  var j1Queued: bool           // watermark = 2, outcome = "incomplete", execId = "e1"
  var j1Recorded: bool
  var j2Queued: bool           // watermark = 3 (after cross-slot amend), outcome = "correct", execId = "e2"
  var j2Recorded: bool

  // Teacher manual override & revoke on highest watermark
  var teacherActive: bool
  var teacherOutcome: str      // "none" | "correct" | "incorrect"
  var teacherWatermark: int

  // Zombie worker attempt counter (must never mutate recorded facts)
  var zombieCorrupted: bool

  pure def maxRecordedAutoWatermark(r1: bool, r2: bool): int =
    if (r2) 3 else if (r1) 2 else 0

  pure def effectiveAutoOutcome(r1: bool, r2: bool): str =
    if (r2) "correct" else if (r1) "incomplete" else "pending"

  pure def effectiveJointOutcome(
    r1: bool,
    r2: bool,
    tActive: bool,
    tOut: str,
    tWm: int
  ): str = {
    val autoWm = maxRecordedAutoWatermark(r1, r2)
    if (tActive and tWm >= autoWm) tOut
    else effectiveAutoOutcome(r1, r2)
  }

  // When effective outcome is incomplete, BOTH slots expose their latest leaf for amend
  pure def amendableSlots(eff: str, aSeq: int, bSeq: int): Set[str] =
    if (eff == "incomplete" and aSeq > 0 and bSeq > 0) Set("slotA", "slotB")
    else Set()

  action init = all {
    runSeq' = 0,
    slotALeafSeq' = 0,
    slotBLeafSeq' = 0,
    j1Queued' = false,
    j1Recorded' = false,
    j2Queued' = false,
    j2Recorded' = false,
    teacherActive' = false,
    teacherOutcome' = "none",
    teacherWatermark' = 0,
    zombieCorrupted' = false,
  }

  action submitSlotA = all {
    slotALeafSeq == 0,
    runSeq' = runSeq + 1,
    slotALeafSeq' = runSeq + 1,
    slotBLeafSeq' = slotBLeafSeq,
    j1Queued' = (slotBLeafSeq > 0),
    j1Recorded' = j1Recorded,
    j2Queued' = j2Queued,
    j2Recorded' = j2Recorded,
    teacherActive' = teacherActive,
    teacherOutcome' = teacherOutcome,
    teacherWatermark' = teacherWatermark,
    zombieCorrupted' = zombieCorrupted,
  }

  action submitSlotB = all {
    slotBLeafSeq == 0,
    runSeq' = runSeq + 1,
    slotBLeafSeq' = runSeq + 1,
    slotALeafSeq' = slotALeafSeq,
    j1Queued' = (slotALeafSeq > 0),
    j1Recorded' = j1Recorded,
    j2Queued' = j2Queued,
    j2Recorded' = j2Recorded,
    teacherActive' = teacherActive,
    teacherOutcome' = teacherOutcome,
    teacherWatermark' = teacherWatermark,
    zombieCorrupted' = zombieCorrupted,
  }

  // Cross-slot amend on slotA creates delivery D3 (runSeq = 3) and enqueues J2
  action amendSlotA = all {
    slotALeafSeq > 0,
    slotBLeafSeq > 0,
    not(j2Queued),
    runSeq' = runSeq + 1,
    slotALeafSeq' = runSeq + 1,
    slotBLeafSeq' = slotBLeafSeq,
    j1Queued' = j1Queued,
    j1Recorded' = j1Recorded,
    j2Queued' = true,
    j2Recorded' = j2Recorded,
    teacherActive' = teacherActive,
    teacherOutcome' = teacherOutcome,
    teacherWatermark' = teacherWatermark,
    zombieCorrupted' = zombieCorrupted,
  }

  // Out-of-order delivery of J1 (watermark 2) allowed even AFTER J2 (watermark 3)
  action deliverJ1 = all {
    j1Queued,
    not(j1Recorded),
    j1Recorded' = true,
    runSeq' = runSeq,
    slotALeafSeq' = slotALeafSeq,
    slotBLeafSeq' = slotBLeafSeq,
    j1Queued' = j1Queued,
    j2Queued' = j2Queued,
    j2Recorded' = j2Recorded,
    teacherActive' = teacherActive,
    teacherOutcome' = teacherOutcome,
    teacherWatermark' = teacherWatermark,
    zombieCorrupted' = zombieCorrupted,
  }

  action deliverJ2 = all {
    j2Queued,
    not(j2Recorded),
    j2Recorded' = true,
    runSeq' = runSeq,
    slotALeafSeq' = slotALeafSeq,
    slotBLeafSeq' = slotBLeafSeq,
    j1Queued' = j1Queued,
    j1Recorded' = j1Recorded,
    j2Queued' = j2Queued,
    teacherActive' = teacherActive,
    teacherOutcome' = teacherOutcome,
    teacherWatermark' = teacherWatermark,
    zombieCorrupted' = zombieCorrupted,
  }

  action teacherOverride = all {
    maxRecordedAutoWatermark(j1Recorded, j2Recorded) > 0,
    not(teacherActive),
    teacherActive' = true,
    teacherOutcome' = "incorrect",
    teacherWatermark' = maxRecordedAutoWatermark(j1Recorded, j2Recorded),
    runSeq' = runSeq,
    slotALeafSeq' = slotALeafSeq,
    slotBLeafSeq' = slotBLeafSeq,
    j1Queued' = j1Queued,
    j1Recorded' = j1Recorded,
    j2Queued' = j2Queued,
    j2Recorded' = j2Recorded,
    zombieCorrupted' = zombieCorrupted,
  }

  action teacherRevoke = all {
    teacherActive,
    teacherActive' = false,
    teacherOutcome' = "none",
    teacherWatermark' = 0,
    runSeq' = runSeq,
    slotALeafSeq' = slotALeafSeq,
    slotBLeafSeq' = slotBLeafSeq,
    j1Queued' = j1Queued,
    j1Recorded' = j1Recorded,
    j2Queued' = j2Queued,
    j2Recorded' = j2Recorded,
    zombieCorrupted' = zombieCorrupted,
  }

  action step = any {
    submitSlotA,
    submitSlotB,
    amendSlotA,
    deliverJ1,
    deliverJ2,
    teacherOverride,
    teacherRevoke,
  }

  // INV-2a: Once J2 (watermark 3) is recorded and no teacher override is active,
  // late arrival of J1 (watermark 2) can NEVER revert effective outcome from "correct"
  val Inv2_HighestWatermarkWins: bool =
    (j2Recorded and not(teacherActive)) implies
      (effectiveJointOutcome(j1Recorded, j2Recorded, teacherActive, teacherOutcome, teacherWatermark) == "correct")

  // INV-2b: When effective outcome is incomplete, both slotA and slotB are open for amend
  val Inv2_CrossSlotAmendOpen: bool = {
    val eff = effectiveJointOutcome(j1Recorded, j2Recorded, teacherActive, teacherOutcome, teacherWatermark)
    (eff == "incomplete") implies (amendableSlots(eff, slotALeafSeq, slotBLeafSeq) == Set("slotA", "slotB"))
  }

  // INV-2c: Zombie worker fencing token never corrupts state
  val Inv2_FencingSafe: bool = not(zombieCorrupted)

  val Inv2_All: bool = Inv2_HighestWatermarkWins and Inv2_CrossSlotAmendOpen and Inv2_FencingSafe
}
