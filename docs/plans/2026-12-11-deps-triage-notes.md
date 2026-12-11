# Dependency triage implementation handoff

The implementation request covers all phases of 2026-12-11-deps-triage.md and local integration after completion. The base is local develop at 8b4f828b03dcc7880019a4e5250c9db97514ff92. The implementation branch is feat/deps-triage in the sibling sutura-worktrees/deps-triage checkout. The repository has no rpi-implement project overlay. No overlay overrides applied.

## Phase 1 accepted on 11 December 2026

- [x] Unit 1a. Configuration checks validate paths and origins and keep an individual checkout failure visible. See scripts/deps-triage-config.mjs:151.
- [x] Unit 1b. The inventory reads every page of open pull requests, resolves checks at each captured head SHA and preserves every PR association for an update. See scripts/deps-triage-inventory.mjs:139.
- [x] Unit 1c. The CLI writes daily inventories atomically under a private directory and displays check failures, classes and eligibility. See scripts/deps-triage.mjs:36 and package.json:20.

The privacy ignore was the first commit, f54a79f. Phase 1 implementation is 74befc6. The reviewer approved scoped SHA-256 digest 7d238b5cb026e080b96cbeb5d1dc7ad2d458b96392a85dd2f657b611fba20eaa. Compute it from the repository root with the command below. Node was v24.24.0 and pnpm was 11.22.0.

```sh
shasum -a 256 .gitignore package.json docs/adoption/deps-triage-config.example.json scripts/deps-triage*.mjs scripts/__fixtures__/deps-triage/* | shasum -a 256
```

All seven phase checks exited 0 in the specified order. The focused run passed 16 tests. Gitleaks found zero leaks in the public fixture directory. Release contracts passed 668 tests. Typecheck and lint passed. The fast CI command verified the bundle, passed 3 README tests, 260 Action tests and 297 CLI tests, and reran the release contracts. Git confirmed the private configuration path is ignored. Additional focused coverage measured 94.63% of lines and 90.79% of branches across the three new modules. The CLI and focused tests exercised real local Git repositories. The live smoke test used the normal pnpm entry point.

At 08:42 CET, the live inventory had 19 open PRs and 92 repository-scoped update keys. An independent gh pr list query matched the complete set of PR numbers in each pilot repository. The public pilot had 8 PRs and 9 updates. The other pilots had 3 and 8 PRs. Nine of the 19 PRs had failing checks. Per-repository receipts, private configuration, reports and individual logs stay local. The implementation receipts are in the primary checkout under docs/agents/2026-12-11-deps-triage/implementation/.

The independent reviewer required rejection of a public or symlinked configuration. The regression test failed before the fix and passed afterward (scripts/deps-triage-cli.test.mjs:70). The CLI checks the configuration type and permissions before loading it (scripts/deps-triage.mjs:51). In the simplify pass the CLI reused its inventory directory path. The collector already reused the atomic writer and cached results by head SHA. The full phase gates ran after this edit. The private implementation dispatch passed structural validation.

## Deviations

- The plan proposed two CLI reads per PR inventory. The implementation uses paginated GraphQL reads for open PRs and for the check contexts at each immutable head. This avoids fixed result limits. The owner-facing command and the independent live count use the planned interfaces.
- One public transitive update had a valid name and version but no update type in its commit metadata. A matching single-update title supplies the version change. Ambiguous updates stay unclassified.
- The public pilot's checked-in selection script defines a broad dependency profile. The private configuration uses its eight selections individually, preserving per-selection status and the 60-minute PTY timeout.

## Remaining decisions and review findings

The independent pre-implementation review approved Phase 1. It identified a conflict in Phase 2 between the structural no-publication claim and the planned host execution. A linked worktree shares Git metadata, and hooks, install commands and tests inherit the owner account's filesystem access. Inspecting current remote refs cannot establish the history of earlier remote writes or PR actions. Before a live engine run, the owner must select an enforced isolation boundary or accept the precise narrower host guarantee. The one-time Claude probes and real pilot runs also have explicit budgets. No engine call has run in this implementation session.

The following review findings remain open for their respective phases.

- Phase 2 must bind outcomes to actual dependency changes and recheck HEAD and cleanliness after gates. Remote evidence must also run on failure. Retry and decline state must be scoped by repository and update.
- Phase 4 must preserve ambiguous integration evidence and avoid superseding unrelated majors. A schedule installation must preserve existing jobs and plists with an unowned identity.
- Phase 4 requires an approved LaunchAgent and pilot start. Phase 5 requires an explicit set of repositories to pause and separate authorization for any hosted change. Sutura's publication lockdown remains in force.

The implementation worktree and its private inventory remain owned by this task pending continuation. No pilot candidate worktrees, task services, schedulers or hosted changes were created. Preserve the private state before final integration and worktree removal.
