// INV-4: Never-Rollback Tool Consumption Across Backup Restore & Deterministic Memory Override Rebuild
// Mirrors verifyInv4() in specs/verify-models.mjs 1-to-1.
module inv4_cognitive_tool_restore {
  // Invariant 1 (At-Most-Once Across Restore): A tool invocation prepared before backup and executed once
  //   MUST NEVER execute a second time after restoring the older backup (authority.db never rolls back).
  // Invariant 2 (Deterministic Override Survival): Clearing & rebuilding memory_auto_projections preserves
  //   both user_edit and user_delete_tombstone via deterministic memoryId.
}
