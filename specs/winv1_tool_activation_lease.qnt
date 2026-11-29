// W-INV-1: ToolActivationController Freeze Token, Normal Retry (Committed -> ActiveWrite),
// Monotonic Cross-Restore projectionVersion & keepAlive Exclusive Group Safety.
// Mirrors verifyWInv1() in specs/verify-models.mjs 1-to-1.
module winv1_tool_activation_lease {
  // Invariant 1 (Normal Retry Liveness): After first commit under maxAttempts=2, server projection with deliveryAllowed=true
  //   MUST allow second attempt (Committed -> ActiveWrite), never auto-locking on commit.
  // Invariant 2 (Stale Projection Fence): Stale projectionVersion NEVER reverts LockedSubmitted back to writable.
  // Invariant 3 (Single Input Owner): After release_group, keepAlive mounted DOM NEVER holds input ownership.
}
