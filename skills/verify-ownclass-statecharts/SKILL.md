---
name: verify-ownclass-statecharts
description: Exhaustively verify OwnClass live state machines (AI companion tasks & v2.2 staging_proposals isolation INV-AI-1..8, dual-DB/dual-pool authority recovery & 4-scope erasure replay INV-REC-1..3, and Principal/Space/origin scoped offline event outbox INV-OUTBOX-1..5) and compile Chinese Mermaid statecharts. Trigger when editing guarded AI, authority-recovery, or web outbox files, or auditing concurrency, lease, staging-proposal, recovery, or outbox drift.
---

# Verify OwnClass Statecharts

## Sync Anchor

- **sync_commit**: `6ba039451eed3b28444a208796bc5485f4c457c2`
- **Known findings baseline**: `specs/statechart/known-findings.json`
- **Real-code scratch mutations (19 mutations / 17 invariants)**: `specs/statechart/mutations.mjs`

## Guarded Production Code

| Target | Production Files | Invariants |
| :--- | :--- | :--- |
| `formal-ai-task` | `apps/server/src/formal-ai-task-service.ts`, `apps/server/src/formal-ai-task-channels.ts`, `apps/server/src/formal-ai-task-context.ts`, `apps/server/src/ai-policy-service.ts`, `apps/server/v22/server.mjs`, `packages/contract/src/student-ai.ts` | `INV-AI-1..4`, `INV-AI-5A`, `INV-AI-5B`, `INV-AI-6..8` |
| `recovery-coordinator` | `packages/authority-store/src/recovery-coordinator.ts`, `packages/authority-store/src/authority-store.ts`, `packages/authority-store/v22/storage.mjs`, `apps/server/v22/replay.mjs` | `INV-REC-1..3` |
| `scoped-event-outbox` | `apps/web/src/lib/event-queue-core.ts`, `apps/web/src/portals/clients/scoped-event-outbox-client.ts`, `apps/web/src/portals/subject-scope.ts` | `INV-OUTBOX-1..5` |

## Bounds & Companion Verifier

- **Bounds**: 1 learner/question, `<= 2` turns, `1` retry, 10-min MCP lease, `open_study -> guided_only` tightening, `v2.2` `/ai -> staging_proposals` isolation (`INV-AI-8`); `workspace + artifacts_principal` authoritative stores + `entity_facets` rebuildable projection with 4-scope erasures; single-tab online/offline/beacon/5xx/partial-ack/403/dispose interleavings across Principal, Space, and `:443/:8787` origins.
- **Domain-3/4 pure kernel BFS (`3.1`, `3.2`, `3.3`, `INV-1..4`, `W-INV-1`)**: run `npm run gate:models` (`specs/verify-models.mjs`) and `node scripts/run-mutant-audit.mjs`.

## Commands

```bash
# Bidirectional CI regression gate against specs/statechart/known-findings.json
npm run gate:statechart

# Strict zero-violation BFS + Mermaid/report output (write outside checkout)
npm run verify:statechart -- --out /tmp/ownclass-statecharts

# Single target with custom view
node --disable-warning=ExperimentalWarning --experimental-transform-types specs/statechart/cli.mjs recovery-coordinator --view specs/statechart/recovery-coordinator.view.mjs --out /tmp/ownclass-recovery-chart

# Prove all 19 built-in mutations break all 17 invariants against live source
node --disable-warning=ExperimentalWarning --experimental-transform-types specs/statechart/cli.mjs --self-audit-mutations
```

### Exit Codes

- `0`: Invariants hold (or match `specs/statechart/known-findings.json` in `--regression`) and view soundness passes.
- `1`: Invariant violation or stale entry in `specs/statechart/known-findings.json`. Read `<out>/<target>/report.md` and `<out>/<target>/chart.mmd`: `breaks` = all underlying states in that chart node violate the invariant; `mayBreak` = coarse `view.state()` merged clean and broken states (split `view.state()` until `breaks` is exact).
- `2`: Invalid CLI flag or view soundness error (partial step hiding, false dead-end, or unreachable chart state). Fix the `.view.mjs` module first.

## Upkeep Workflow

1. Run `npm run verify:statechart -- --out /tmp/ownclass-statecharts` before editing anything and record baseline output.
2. Diff guarded files from `sync_commit` (`git log <sync_commit>..HEAD --oneline -- <guarded_files>`) and classify each change: no effect, stale model/view, intentional promise change (cite code/doc/test evidence), or real bug.
3. Update models/views from the code, never to force a pass. Do not weaken invariants or edit product code unless requested.
4. Apply a 1-line scratch break to the real guarded `.ts`/`.mjs` file (or via `STATECHART_OVERLAY_JSON`), run `specs/statechart/cli.mjs`, confirm exit `1` with a `breaks` node, then revert.
5. Split product/model commits from sync commits to satisfy `specs/tests/formal-statecharts.test.mjs`:
   - Commit `C_prod` first (any guarded source or model change, removing fixed entries from `specs/statechart/known-findings.json`).
   - Commit `C_sync` second updating `sync_commit` in this file and `syncCommit` in `specs/statechart/known-findings.json` to `C_prod`'s 40-char SHA.

## Constraints

- Never import `specs/statechart/live-ts-loader.mjs` in-process inside `specs/tests/*.test.mjs` (`scripts/run-unit-nobuild.mjs` uses `--test-isolation=none`); spawn `specs/statechart/cli.mjs` in a child process.
- Keep `visibleArrowCount <= 20` per chart; disclose hidden `null` steps in `report.md`.
