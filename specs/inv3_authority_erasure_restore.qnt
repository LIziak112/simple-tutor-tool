// INV-3: Cross-Scope 4-Tuple Replica Grant Total Order & Full PurgeAck Convergence
// Mirrors verifyInv3() in specs/verify-models.mjs 1-to-1.
module inv3_authority_erasure_restore {
  // Entities: Learner L, Run A (child of L), Run B (child of L), Device D (online/offline)
  // Invariant 1 (No Leaked Replica): If subject L is erased and D holds Run A replica (gen <= erasedThroughSeq),
  //   then D MUST be in requiredParticipants(subjectEraseOp) and D cannot gain new grant after erasure.
  // Invariant 2 (Sibling Isolation): Erasing Run A NEVER affects Run B's replica validity.
  // Invariant 3 (Full Ack Termination): Purged(op) holds iff EVERY p in requiredParticipants(op) has durable PurgeAck.
}
