// Learning Kernel v2.7 · Formal Model INV-1
// Blind Grading Information-Flow Non-Interference & Plugin Verdict Stripping
// Run locally with Quint: `quint run specs/inv1_blind_noninterference.qnt --invariant=Inv1_All`

module inv1_blind_noninterference {
  type Node = str
  type Mode = str // "run_summary_only" | "manual_release"

  pure val NODES: Set[Node] = Set("n1", "n2", "n3")

  // Two parallel worlds with arbitrary distinct hidden ground truths
  var mode: Mode
  var truthA: Node -> bool
  var truthB: Node -> bool

  // Shared observable learner actions (identical inputs in World A and World B)
  var submitted: Set[Node]
  var pendingEval: Set[Node]
  var reviewReleased: bool

  // World-specific hidden verdicts written by async EvaluatorDriver
  var verdictA: Node -> str // "none" | "correct" | "incorrect"
  var verdictB: Node -> str

  pure def isReleased(m: Mode, sub: Set[Node], rev: bool): bool = {
    val allDone = (sub == NODES)
    if (m == "run_summary_only") allDone
    else allDone and rev
  }

  // Abstracted ProjectedView for a viewer WITHOUT read:verdicts_raw
  pure def projectView(
    m: Mode,
    sub: Set[Node],
    pend: Set[Node],
    rev: bool,
    verdicts: Node -> str
  ): {
    submittedCount: int,
    pendingNodes: Set[Node],
    summaryVisible: bool,
    objectiveCorrect: int,
    feedbackVisible: bool
  } = {
    val rel = isReleased(m, sub, rev)
    val correctCount = NODES.filter(n => verdicts.get(n) == "correct").size()
    {
      submittedCount: sub.size(),
      pendingNodes: pend,
      summaryVisible: rel,
      objectiveCorrect: if (rel) correctCount else -1,
      feedbackVisible: false
    }
  }

  // v2.7 A7: CustomPolicyPlugin receives a verdict-stripped FactSnapshot during blind mode
  pure def pluginVisibleVerdictCount(
    m: Mode,
    sub: Set[Node],
    rev: bool,
    verdicts: Node -> str
  ): int = {
    if (isReleased(m, sub, rev)) NODES.filter(n => verdicts.get(n) != "none").size()
    else 0
  }

  action init = {
    nondet m = oneOf(Set("run_summary_only", "manual_release"))
    nondet tA1 = oneOf(Set(true, false))
    nondet tA2 = oneOf(Set(true, false))
    nondet tA3 = oneOf(Set(true, false))
    nondet tB1 = oneOf(Set(true, false))
    nondet tB2 = oneOf(Set(true, false))
    nondet tB3 = oneOf(Set(true, false))
    all {
      mode' = m,
      truthA' = Map("n1" -> tA1, "n2" -> tA2, "n3" -> tA3),
      truthB' = Map("n1" -> tB1, "n2" -> tB2, "n3" -> tB3),
      submitted' = Set(),
      pendingEval' = Set(),
      reviewReleased' = false,
      verdictA' = Map("n1" -> "none", "n2" -> "none", "n3" -> "none"),
      verdictB' = Map("n1" -> "none", "n2" -> "none", "n3" -> "none"),
    }
  }

  action submitNode(n: Node): bool = all {
    not(submitted.contains(n)),
    submitted' = submitted.union(Set(n)),
    pendingEval' = pendingEval.union(Set(n)),
    mode' = mode,
    truthA' = truthA,
    truthB' = truthB,
    reviewReleased' = reviewReleased,
    verdictA' = verdictA,
    verdictB' = verdictB,
  }

  action evalArrives(n: Node): bool = all {
    pendingEval.contains(n),
    pendingEval' = pendingEval.exclude(Set(n)),
    verdictA' = verdictA.set(n, if (truthA.get(n)) "correct" else "incorrect"),
    verdictB' = verdictB.set(n, if (truthB.get(n)) "correct" else "incorrect"),
    mode' = mode,
    truthA' = truthA,
    truthB' = truthB,
    submitted' = submitted,
    reviewReleased' = reviewReleased,
  }

  action toggleReview: bool = all {
    not(reviewReleased),
    reviewReleased' = true,
    mode' = mode,
    truthA' = truthA,
    truthB' = truthB,
    submitted' = submitted,
    pendingEval' = pendingEval,
    verdictA' = verdictA,
    verdictB' = verdictB,
  }

  action step = any {
    nondet n = oneOf(NODES)
    submitNode(n),
    nondet n = oneOf(NODES)
    evalArrives(n),
    toggleReview,
  }

  // INV-1a: Before release, World A and World B produce byte-identical ProjectedViews
  val Inv1_ViewNonInterference: bool =
    not(isReleased(mode, submitted, reviewReleased)) implies (
      projectView(mode, submitted, pendingEval, reviewReleased, verdictA) ==
      projectView(mode, submitted, pendingEval, reviewReleased, verdictB)
    )

  // INV-1b: Before release, CustomPolicyPlugin sees 0 hidden verdicts in both worlds
  val Inv1_PluginIsolation: bool =
    not(isReleased(mode, submitted, reviewReleased)) implies (
      pluginVisibleVerdictCount(mode, submitted, reviewReleased, verdictA) == 0 and
      pluginVisibleVerdictCount(mode, submitted, reviewReleased, verdictB) == 0
    )

  // INV-1c: In manual_release, completing all nodes without reviewReleased still hides summary
  val Inv1_ManualReleaseGate: bool =
    (mode == "manual_release" and not(reviewReleased)) implies (
      not(projectView(mode, submitted, pendingEval, reviewReleased, verdictA).summaryVisible)
    )

  val Inv1_All: bool = Inv1_ViewNonInterference and Inv1_PluginIsolation and Inv1_ManualReleaseGate
}
