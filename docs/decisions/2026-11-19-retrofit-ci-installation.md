# Retrofit CI installation under Sutura routing

Date: 2026-11-19. Status: decided by Sutura CI-routing review; implementation pending in Retrofit; the push needs owner authorization.

## Request

The Retrofit session asked Sutura to plan CI for `juan294/retrofit`, which has no `.github/workflows/`. Source: Retrofit local `develop` `91e5e82` and handoff `docs/development/ci-handoff.md`. The owner asked for CI/CD on 2026-11-19 because gh-glance shows nothing for this repository.

State read on 2026-11-19 (VERIFIED by `git ls-remote`, `gh repo view` and `gh api`):

- Public repository. Default branch `develop`. Hosted `develop` is `924d209` and hosted `main` is `e6cc1f3`. Local `develop` is 8 commits ahead of hosted `develop`. The handoff names `17b19e2` as `origin/develop`; that commit is an ancestor of `924d209`, two commits behind it.
- No rulesets, no Actions variables, no Actions secrets. Actions are enabled with all actions allowed.
- `.rpi/policy.json` lists 15 checks. `rpi-installation` needs `/Users/juan/code/cc-rpi` and stays local. `whitespace` diffs against the fixed commit `a26865a`, so the hosted checkout needs full history.
- `tools/gate-db.mjs` builds its lock path from `os.homedir()`, so the macOS-looking path is an ordinary directory on Linux (VERIFIED by source read, line 47; not run on Linux).

## Decision

1. Install a standard `CI` workflow. Do not install routing v2. [Automatic CI routing](../ci-routing.md) is an opt-in installation for repositories with an existing cadence policy, and Retrofit has none. Standard-CI repositories need no mode migration. Every push and pull request to `develop` or `main` runs the full gate. Retrofit is public, so standard hosted runners do not bill minutes (INFERRED from GitHub's public-repository policy; not measured).
2. Name the workflow `CI`. The fleet's Sutura repair monitor triggers on `workflow_run` of `CI`, so a later monitor installation needs no workflow rename.
3. Use two jobs. `Gate` runs the 14 hosted checks in policy order with `fetch-depth: 0`. The policy runs `db-tests` between `coverage` and `build`; this order moves it to `Database`, which runs `pnpm test:db` with Docker and the Supabase CLI. The other 13 checks keep their policy order. Use the fleet's current action majors (`actions/checkout@v7`, `actions/setup-node@v7`, `pnpm/action-setup@v6.0.10`, `supabase/setup-cli@v3`), not the older versions in the handoff proposal.
4. The reviewed draft is `retrofit-ci/.github/workflows/ci.yml` in this session's scratchpad. `actionlint` passes on it. The Retrofit session commits it in Retrofit as `ci: add hosted gate workflow`.
5. Defer the Sutura repair monitor (`sutura.yml`). It needs the Sutura GitHub App installed on the repository and five Actions variables and secrets (`SUTURA_APP_CLIENT_ID`, `SUTURA_APP_PRIVATE_KEY`, `NEBIUS_API_KEY`, `CONTREE_TOKEN`, `CONTREE_PROJECT`). Those are credential and setting changes with their own authorization. Retrofit is not in `.sutura/fleet-dogfood-config.json`; adding it is part of that later step.
6. Defer branch protection. A required-check ruleset is a repository setting change and waits until the hosted gate has a green run.

## Consequences

- The first hosted push also publishes the 8 unpushed local `develop` commits. Before it, run `bash /Users/juan/code/archy/scripts/strix-scan.sh /Users/juan/code/retrofit` on the frozen candidate and follow its exit code.
- No Vercel project exists, so the push cannot create a Preview. `vercel.json` already disables Git deployments for `develop` and `sutura/*`.
- Hosted-only risks, none run yet: `test:perf` thresholds on runners 3 to 5 times slower than the local machine; `test:e2e` with `retries: 0`; the `Database` job on Linux Docker. A failure there goes to Sutura with the run URL; repair the test or job, not the routing.
- gh-glance shows Retrofit runs after the first push (INFERRED; not checked against gh-glance source).

## Ownership and authority

Adding a standard workflow to a repository with no cadence policy is an ordinary workflow installation, not a routing change. Retrofit owns its tree and commits the file. This decision does not authorize a push, the App installation, secrets, variables or branch protection. Each needs the owner's authorization.
