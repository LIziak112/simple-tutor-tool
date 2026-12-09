---
name: verify-ownclass-statecharts
description: Exhaustively verify OwnClass v3 three-plane live TypeScript state machines (FormalAiTaskService multi-channel leases/policies/followups, Plane 2 ProductRecoveryCoordinator fail-closed backup restore and erasure replay, and Web ScopedEventOutboxClient / EventQueueCore offline outbox) and compile plain-Chinese Mermaid statecharts. Trigger whenever modifying guarded AI task, authority recovery, or web event outbox files, or when auditing concurrency, retry, lease, recovery, or outbox bugs and model drift.
---

# Verify OwnClass Statecharts

Runs bounded exhaustive BFS directly against live unlocked TypeScript modules in this worktree and compiles plain-Chinese operator `flowchart TD` Mermaid statecharts and shortest counterexample reports.

## Sync Anchor

- **sync_commit**: `6b892362a6cefffb0258d8f65d54ecb6c2539159`

## When to Use

- Editing any file listed under **Guarded Production Code** or under `specs/statechart/`
- Investigating multi-step ordering, retry, lease expiration, policy downgrade, multi-store backup rollback, or offline outbox bugs
- Bringing formal models and views back into alignment after commits that skipped verification

## Guarded Production Code

| Target | Production Files | Guarded Entry Symbols | Invariants |
| :--- | :--- | :--- | :--- |
| `formal-ai-task` | `apps/server/src/formal-ai-task-service.ts`, `apps/server/src/formal-ai-task-channels.ts`, `apps/server/src/formal-ai-task-context.ts`, `apps/server/src/ai-policy-service.ts`, `packages/contract/src/student-ai.ts` | `FormalAiTaskService`, `consumeFormalAiInappTask`, `claimFormalAiMcpTaskUnlocked`, `submitFormalAiMcpReplyUnlocked`, `createFormalAiShareTicketUnlocked`, `openFormalAiShareTicket`, `revokeFormalAiShareTicketsUnlocked`, `assembleFormalAiContextSnapshot`, `contextForDispatch`, `requireUsableMode`, `allowedActionsForChannel`, `readStudentAiPolicy` | `INV-AI-1..4`, `INV-AI-5A`, `INV-AI-5B`, `INV-AI-6`, `INV-AI-7` |
| `recovery-coordinator` | `packages/authority-store/src/recovery-coordinator.ts`, `packages/authority-store/src/authority-store.ts` | `ProductRecoveryCoordinator`, `SqliteAuthorityStore` | `INV-REC-1..3` |
| `scoped-event-outbox` | `apps/web/src/lib/event-queue-core.ts`, `apps/web/src/portals/clients/scoped-event-outbox-client.ts`, `apps/web/src/portals/subject-scope.ts` | `createEventQueueCore`, `isDeniedError`, `createScopedEventOutboxClient`, `createSubjectScope` | `INV-OUTBOX-1..5` |

## Scope and Out-of-Bounds

- **Verified bounds**: Single learner and question up to 2 turns, 1 explicit retry, 10-minute MCP lease expiration, `open_study` to `guided_only` tightening, 2 authoritative stores plus 1 rebuildable projection with/without erasure ledger, and single-tab online/offline/hidden/403/dispose outbox interleavings.
- **Not covered here**: TLS socket transport, multi-tab IndexedDB lock contention, external LLM answer quality, and locked Plane 1 kernel invariants (`specs/verify-models.mjs` covers `INV-1..4` and `W-INV-1`).

## Commands

Run CI regression gate (compares findings bi-directionally against `specs/statechart/known-findings.json`, exits `0` when matched):

```bash
npm run gate:statechart
```

Run strict audit across all 3 targets and write `chart.mmd` plus Chinese `report.md` into a scratch folder outside the checkout:

```bash
npm run verify:statechart -- --out /tmp/ownclass-statecharts
```

Run a single target with an explicit `--view` module:

```bash
node --disable-warning=ExperimentalWarning --experimental-transform-types specs/statechart/cli.mjs recovery-coordinator --view specs/statechart/recovery-coordinator.view.mjs --out /tmp/ownclass-recovery-chart
```

Run all 18 built-in real-code scratch mutations (`specs/statechart/mutations.mjs`) to prove every one of all 16 invariants fails when its real `.ts` guard breaks:

```bash
node --disable-warning=ExperimentalWarning --experimental-transform-types specs/statechart/cli.mjs --self-audit-mutations
```

### Exit Codes and Reading Statecharts

- `0`: All invariants hold (or match `specs/statechart/known-findings.json` in `--regression` mode) and view soundness checks pass.
- `1`: Invariant violation (or a resolved stale entry left in `specs/statechart/known-findings.json`). Inspect `<out>/<target>/report.md` and `<out>/<target>/chart.mmd` with the `/statechart` workflow: solid red `breaks` means every underlying model state in that box violates the rule; dashed amber `mayBreak` means a coarse view label merged clean and broken states (split `view.state(vars)` so `breaks` stays exact).
- `2`: CLI usage error or view soundness error (partial step hiding, orphaned chart state, or hidden outgoing steps creating a false dead-end). Fix the `--view` module before trusting the chart.

## Open Findings at Sync Commit

Zero (`0`) open findings exist at `6b892362a6cefffb0258d8f65d54ecb6c2539159`. All 16 invariants across `formal-ai-task` (`8/8`), `recovery-coordinator` (`3/3`), and `scoped-event-outbox` (`5/5`) hold with `0` violations in both strict (`npm run verify:statechart`) and regression (`npm run gate:statechart`) modes, and all 6 previously caught findings (`F-AI-1..4`, `F-OUTBOX-1..2`) are resolved and locked by `18/18` real-code scratch mutations.

## Steps for Verifying Changes and Upkeep

1. **Run as-is first**: Execute `npm run verify:statechart -- --out /tmp/ownclass-statecharts` before editing models or views and record the baseline output.
2. **Diff guarded files from `sync_commit`**: Inspect `git log <sync_commit>..HEAD --oneline -- <guarded_files>` and classify each change per `/maintain-formal-verification-skill` into one of four cases: no effect, model/harness stale, intentional promise change (requires commit/doc/test evidence), or broken promise (real code bug).
3. **Update from code, never to force green**: Findings stay findings. Never weaken an invariant or hide a transition to make a broken property pass, and do not change product code unless the user asks.
4. **Prove changes can still fail**: Apply a 1-line scratch break to the real `.ts` guard in your isolated worktree (or via `STATECHART_OVERLAY_JSON`), run `specs/statechart/cli.mjs`, confirm exit code `1` with a `breaks` state in `chart.mmd`, then revert the scratch break.
5. **Advance `sync_commit` without circular SHA deadlock**: `sync_commit` always records the 40-char SHA of the latest ancestor commit that modified guarded production code (never the verification commit's own SHA). Keep product fixes and verification sync updates in separate commits: commit the product fix first (`C_prod`, removing resolved entries from `specs/statechart/known-findings.json`), then commit the skill/model sync update (`C_sync`) setting `sync_commit` to `C_prod`.

## Gotchas

- Never import `specs/statechart/live-ts-loader.mjs` in-process inside `specs/tests/*.test.mjs`; `scripts/run-unit-nobuild.mjs` runs `shared-unit` with `--test-isolation=none`, so unit tests must invoke `specs/statechart/cli.mjs` in a child process.
- Keep visible arrows at `<= 20` per chart and disclose any hidden `null` actions in `report.md`.
