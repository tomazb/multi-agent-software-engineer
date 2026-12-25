# Issue #3 Phase B1 Authenticated GitHub Approval Comments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement Phase B1 of Issue #3 (`Refs #3`): allow an authorized GitHub actor to approve an isolated managed-worktree MASWE run's `02-brainstorm.md` or `03-specification-and-design.md` artifact via a single-line `/maswe approve <brainstorm|design> <run-id> <run-version> <sha256>` comment on an already-associated, open, same-repository PR, committed deterministically through the MASWE core with exact-byte digest binding, unconditional directory-durability reconfirmation, semantic comment-operation receipts, and finite B1 retry/exhaustion recovery — leaving B2–B4 write authority disabled and keeping `maswe run <run-id>` manual.

**Architecture:** Extract/share bounded raw-byte artifact verification, `RunStore` absence probing, and parent-directory durability reconfirmation first as small prerequisite PRs alongside the `handlePullRequestEvent` `snapshot.baseSha` fix. Add a single commit-only `Orchestrator.commitApproval` boundary that both remote B1 approvals and the local `maswe approve` wrapper use (preserving local `approve` + `runUntilBlocked` behavior). Layer closed `githubApp.approvalComments` config intersection, strict `issue_comment.created` candidate parsing with `performed_via_github_app` validation, finite B1 delivery retries (`retry-exhausted` + `retryDeadlineAt`), `<githubRoot>/approval-comments/<key>.json` receipts serialized by an `approval-operation` ownership journal, narrowed `pull-request-read` REST readers, and ordered adapter routing on top — gated by an upfront live GitHub App qualification probe (`B1-22`) and validated end-to-end by a seeded same-repository pilot (`B1-24`).

**Tech Stack:** TypeScript (Node `--experimental-strip-types` compatible — no `enum`, no parameter properties), Node.js built-in test runner (`node --test`), JSON Schema 2020-12, GitHub REST API (`https://api.github.com`), immutable ticket journals (`src/lock-journal.ts`, `src/github/journal.ts`), `writeDurableAtomic` / `syncDurableDirectory` (`src/durable-file.ts`), `FileRunStore`, `GitHubAssociationIndex`, and `GitHubDeliveryInbox`.

**Spec:** [`docs/superpowers/specs/2026-11-03-issue-3-b1-github-approvals-design.md`](../specs/2026-11-03-issue-3-b1-github-approvals-design.md) (owner-approved 2026-12-03, keeping the separate semantic comment-operation receipt store and unconditionally requiring the `handlePullRequestEvent` `snapshot.baseSha` prerequisite).

## Global Constraints

- **Runtime baseline:** `main@85ae3e4fa89e328525100e3fd18e73f7eab92eea` (post-PR #56 `@types/node` bump); approved B1 spec/plan commits are documentation ancestry.
- **Worktrees & writer authority:** Create an isolated implementation worktree/branch per PR slice from `main` before editing code; never implement directly on `main`. One designated writer owns each mutable branch/worktree at a time.
- **Strict TDD:** Write a focused behavioral test first, run it and confirm the intended assertion fails (**RED** — never `ERR_MODULE_NOT_FOUND`, missing file path, or unrelated compile error), implement the smallest production change, rerun focused tests (**GREEN**), run `npm run _typecheck`, and commit. Every task must leave the entire repository typechecking (`npm run _typecheck` exits `0`).
- **Node strip-types compatibility:** Tests and `npm run dev` run TypeScript via `node --experimental-strip-types`. Do not use TypeScript `enum` or constructor parameter properties.
- **Least-privilege tokens & read-only checks:** Keep `githubApp.readOnlyChecks === true` when enabled. Do **not** broaden `REPOSITORY_TOKEN_PERMISSIONS["pull-request-read"]` (`{ metadata: "read", pull_requests: "read" }` in `src/github/token.ts`) or add `issues`, `contents`, or `pull_requests: write` permissions to minted tokens.
- **Schema & compatibility boundary:** Keep `$id` URLs, `schemaVersion: 1`, and `version: 1` constants unchanged. Historical runs without `githubApp.approvalComments`, historical `APPROVE_*` events without receipts, and Phase A delivery retry semantics remain readable and intact without mutating historical snapshots.
- **Exact lock ordering (never invert or recursively reacquire):**
  1. `approval-operation` (outermost B1 semantic receipt lock; keyed by semantic receipt key digest)
  2. `repository-identity(repositoryId)` (released before longer PR/comment work)
  3. `publication(repositoryId#pullRequestNumber)`
  4. `association-identity(repositoryId#pullRequestNumber)`
  5. `run target mutation fence(runId)` (inside `Orchestrator.commitApproval` when not already held, or reused via verified `RunMutationLease` without recursive claim)
  6. Global association transaction (bounded snapshot/check only, **never** held during network requests) / `FileRunStore` data lock (`store-write`)
  7. `delivery(deliveryId)` fence acquired **only after** releasing all application fences (`approval-operation` / `repository-identity` / `publication` / `association-identity` / `run target` / association transaction).
- **Monotonic approval history:** Never put approval transitions inside `saveGitHubAssociationMutation` or register them for association rollback.
- **Unconditional parent-directory durability reconfirmation:** Because `writeDurableAtomic` renames before `syncDurableDirectory`, always reconfirm parent-directory durability and re-verify the canonical record before advancing on any pathname-visible `run.json` receipt (via `RunStore.confirmRunDurability` using `syncDurableDirectory`), semantic operation receipt (`pending`/`final` via `syncDurableDirectory`), or inbox state record (`complete()` fast path, duplicate `200`/`202` ack, queue-marker removal, and startup recovery via `GitHubDeliveryInbox`'s injected `syncDirectoryPath`, defaulting to `syncDurableDirectory`).
- **GitHub PR hygiene (`Refs #3`):** B1 does not complete Issue #3 (B2–B4 remain). Never pair GitHub closing keywords (`close`/`fix`/`resolve`) with `#3` (even negated) in PR titles or descriptions; use `Refs #3` only.
- **Simplification & dual-Node gates:** Complete the `AGENTS.md` Builder Simplification Gate before declaring any PR ready. Final validation per PR runs `npm run check`, `npm run pack:dry`, and `git diff --check` on exact Node `24.18.0` (canonical) and exact Node `22.22.2` (compatibility floor), recording `command -v node`, `node --version`, `node -p 'process.execPath'`, and `npm --version`, plus exact-head CI (including `unsupported-node-25-negative`).

## File Structure / Responsibility Map

New production modules:

- `src/github/approval-command.ts` — pure strict single-line 512-byte `/maswe approve <brainstorm|design> <run-id> <run-version> <sha256>` parser and candidate recognizer (independent of configured prefix/flags/allowlists), reusing `assertSafeRunId` and strict safe-integer / 64-char lowercase hex SHA-256 validation.
- `src/github/approval-receipt-store.ts` — closed, versioned `<githubRoot>/approval-comments/<key>.json` persistence (64 KiB byte cap, `O_NOFOLLOW`, `writeDurableAtomic`, `approval-operation` journal fence, unconditional parent-dir `syncDurableDirectory` reconfirmation, immutable request-identity conflict checks, `pending` / `final` states, `applied` / `rejected` outcomes without `already-satisfied`).
- `src/github/approval-readers.ts` — deterministic `https://api.github.com` B1 REST readers using the existing `pull-request-read` token: same-repository PR reader (`head.repo.id === baseRepositoryId`, keeping `src/github/pull-request.ts` fork support unchanged), live issue-comment reader (requiring explicit `performed_via_github_app === null`; `undefined`/malformed/`404` retryable), and collaborator permission reader (requiring matching numeric `user.id` and base `write`/`admin` permission; ignoring `role_name` and `author_association`).

New test fixtures & B1 suites:

- `test/fixtures/github-pre-b1-validators.ts` — frozen test-only pre-B1 inbox validator proving older binaries reject `retry-exhausted` / `retryDeadlineAt` persisted records.
- `test/github-b1-config.test.ts` — `B1-01`, `B1-06` config/schema and dual-config intersection tests.
- `test/github-b1-artifact-durability.test.ts` — `B1-08` (`probeRunPresence`), `B1-11` (raw-byte `SHA-256`, `ignoreBOM: true`, fatal UTF-8), `B1-15` (`confirmRunDurability`).
- `test/github-b1-inbox-durability-retry.test.ts` — `B1-15` (inbox `complete()` fast-path/marker-removal sync), `B1-18` (5-min backoff, 1-hour `retryDeadlineAt`, `retry-exhausted`, exact-redelivery reset, restart/downtime recovery, Phase A preservation).
- `test/github-b1-core-approval.test.ts` — `B1-02`, `B1-04`, `B1-11`, `B1-15`, `B1-16`, `B1-17`, `B1-19`, `B1-21` (`Orchestrator.commitApproval`, typed `APPROVE_*` receipts, local `maswe approve` wrapper reconciliation, CAS/race/outcome-unknown recovery).
- `test/github-b1-normalize.test.ts` — `B1-03`, `B1-04`, `B1-05` (`issue_comment.created` candidate ingress, `performed_via_github_app` HTTP `400` fail-closed vs `200` unsupported non-candidate, disk replay closed validation).
- `test/github-b1-receipt-store.test.ts` — `B1-12`, `B1-13`, `B1-14`, `B1-15`, `B1-19` (key derivation, `pending`/`final`, conflict immutability, 64 KiB cap, post-rename sync fault injection).
- `test/github-b1-readers.test.ts` — `B1-05`, `B1-06`, `B1-08`, `B1-10`, `B1-18` (same-repo `head.repo.id`, live `performed_via_github_app`, `404`/malformed retryability, collaborator permission `user.id` + `write`/`admin`).
- `test/github-b1-adapter.test.ts` — `B1-01` through `B1-21` end-to-end adapter protocol, lock ordering, deterministic barriers with deadlock timeouts, fault injection at every boundary, and read-only `designer` overlap in managed worktrees vs `operator-checkout`.
- `test/github-b1-rendering.test.ts` — `B1-20`, `B1-21` (`maswe status` approval projection & suppression rules, `GITHUB_WEBHOOK_RETRY_EXHAUSTED` diagnostic rendering).

Existing files modified across PR slices:

- **Slice 1 (Shared prerequisites):** `src/github/adapter.ts` (`handlePullRequestEvent` `snapshot.baseSha`), `src/durable-file.ts`, `src/store.ts` (+ 14 compiler-required `RunStore` test doubles), `src/github/delivery-inbox.ts`, `docs/ARTIFACT_CONTRACTS.md`, plus focused tests.
- **Slice 2 (Core approval boundary):** `src/domain.ts`, `src/run-record-validation.ts`, `schemas/run-record.schema.json`, `src/orchestrator.ts` (exporting runtime-free `commitRunApproval` shared by both `Orchestrator.commitApproval` and the GitHub adapter's injected callback), `src/git-workspace.ts` (if helper extracted), plus core/schema tests.
- **Slice 3 (B1 GitHub feature):** `src/domain.ts`, `src/config.ts`, `schemas/config.schema.json`, `src/lock-journal.ts`, `src/github/journal.ts`, `src/github/types.ts`, `src/github/normalize.ts`, `src/github/delivery-inbox-record.ts`, `src/github/delivery-inbox.ts`, `src/github/dispatch-disposition.ts`, `src/github/webhook-worker.ts`, `src/github/webhook-diagnostic.ts`, `src/github/adapter.ts`, `src/run-rendering.ts`, `src/cli-runner.ts`, `docs/ARCHITECTURE.md`, `docs/GITHUB_APP.md`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.
- **Slice 4 (Pilot & release):** `docs/ROADMAP.md`, `docs/GITHUB_APP.md`, Issue #3 progress update (`Refs #3`).

---

## Slice 0 — Live GitHub App Qualification Probe (Pre-code Gate, `B1-22`)

> **Sequencing note:** Slices 1 and 2 touch only shared durability/base-SHA/core-commit primitives and can proceed ahead of or in parallel with Slice 0. Do **not** start Slice 3 until Task 0 confirms the live GitHub App payload and token assumptions below.

### Task 0: Execute `B1-22` upfront live qualification probe

**Files:**
- Read-only / external test GitHub App installation & scratch test repository (commit zero repository code; store sanitized redacted probe notes only in scratch/verification notes if desired, never credentials or unredacted raw tokens).

**Consumes:** Owner-controlled test GitHub App installation with `Issues: read`, `Pull requests: read`, `Metadata: read`, `Checks: write`, and `issue_comment` webhook subscription enabled against a private/sandbox test repository.

**Produces:** Verified empirical answers for every GitHub-side assumption in Spec §§4–6 and row `B1-22`.

- [ ] **Step 1: Verify ordinary-user `issue_comment.created` webhook payload.** Trigger an ordinary user PR conversation comment on an open PR in the sandbox repository and inspect the delivered raw webhook JSON (`X-GitHub-Event: issue_comment`, `action: "created"`):
  - Confirm `issue.pull_request` is present on PR comments and absent on regular issue comments.
  - Confirm `comment.performed_via_github_app` is explicitly present and equal to `null` (not omitted/`undefined`).
  - Confirm `sender.id`, `sender.type`, `comment.user.id`, and `comment.user.type`.

- [ ] **Step 2: Verify GitHub App user-to-server attribution (`performed_via_github_app !== null`).** Post a comment using a GitHub App user-to-server OAuth token and verify `comment.performed_via_github_app` is a non-null plain object containing a positive safe integer `id`, even when `comment.user.type === "User"`.

- [ ] **Step 3: Verify narrowed `pull-request-read` installation token against REST endpoints.** Mint an installation access token scoped strictly to `repository_ids: [<testRepoId>]` and `permissions: { metadata: "read", pull_requests: "read" }` (no `issues: read` permission in the token request) using `createRepositoryInstallationAccessToken` (`src/github/token.ts`):
  - `GET /repos/{owner}/{repo}/issues/comments/{comment_id}`: confirm HTTP `200` and confirm `performed_via_github_app` is explicitly `null` (or plain object for App-attributed comments).
  - `GET /repos/{owner}/{repo}/collaborators/{username}/permission`: confirm HTTP `200`, `permission` values (`admin`/`write`/`read`/`none`), and `user.id` matching the numeric user ID.
  - Deleted comment vs revoked access: delete a test comment and re-read it (confirm HTTP `404`); test a non-collaborator/unauthorized case to observe exact status code.

- [ ] **Step 4: Observe `ready_for_review` `base.sha` after base-branch drift.** Advance the target base branch on GitHub while leaving an open PR untouched, convert PR to draft and mark `ready_for_review`, and compare webhook `pull_request.base.sha` vs REST `GET /pulls/{pr}` `base.sha`. (Task 1 lands the unconditional `snapshot.baseSha` fix regardless; this confirms live GitHub behavior for the pilot runbook.)

- [ ] **Step 5: Evaluate hard gate before Slice 3.**
  - **Pass:** All 4 steps match the approved B1 spec (`performed_via_github_app` explicitly `null` on ordinary-user webhook + REST reads; narrowed `pull-request-read` token succeeds on comment + permission GETs). Proceed to Slice 3.
  - **Hard Stop / Re-spec:** If `performed_via_github_app` is omitted on ordinary-user webhook or REST payloads, OR if `pull-request-read` receives `403` on either `GET /issues/comments/{id}` or `GET /collaborators/{username}/permission`, **stop Slice 3** and return to specification review (do not silently default `undefined` to `null` or broaden `pull-request-read` unapproved).

---

## Slice 1 — Shared-Behavior Prerequisite PRs (Zero B1 Feature Surface)

> **Serialization & branching:** Land Task 1 (PR 1A) and Task 2 (PR 1B) **sequentially** (land PR 1A to `main` first, then branch/rebase PR 1B from updated `main`), because both modify `test/issue28-github-reconciliation.test.ts` (and PR 1B also modifies `test/github-adapter.integration.test.ts`), complying with `AGENTS.md` single-writer ownership. Task 3 (PR 1C) touches only `src/github/delivery-inbox.ts` and `test/github-b1-inbox-durability-retry.test.ts` and may land independently on its own branch from `main@85ae3e4fa89e328525100e3fd18e73f7eab92eea`.

### Task 1 (PR 1A): Persist live `snapshot.baseSha` in `handlePullRequestEvent`

**Files:**
- Modify: `src/github/adapter.ts`
- Modify: `test/issue28-github-reconciliation.test.ts`

**Consumes:** Live `snapshot` already returned by `readGitHubPullRequestSnapshot(...)` at `src/github/adapter.ts:1361`.

**Produces:** `handlePullRequestEvent` persists `snapshot.baseSha` instead of stale `event.baseSha` (`src/github/adapter.ts:1486`), while leaving the unassociated synthetic check-publication path (`src/github/adapter.ts:1574`) and `publishChecksForRun` untouched.

- [ ] **Step 1: Write failing regression test (RED).** Inspect `test/issue28-github-reconciliation.test.ts` to locate the existing `handlePullRequestEvent` / `ready_for_review` association tests. Add a test where an associated PR's target base advances on GitHub (`snapshot.baseSha === newBaseSha`), a `pull_request.ready_for_review` (or delayed same-head PR event) arrives carrying `event.baseSha === oldBaseSha`, and the test asserts `run.github.baseSha === newBaseSha` and association index `baseSha === newBaseSha`.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/issue28-github-reconciliation.test.ts
```

Expected: fails because `targetRun.github.baseSha` persisted `event.baseSha` (`oldBaseSha`) instead of `snapshot.baseSha` (`newBaseSha`).

- [ ] **Step 3: Implement minimal fix in `src/github/adapter.ts:1486`.** Change:
  `baseSha: event.baseSha ?? targetRun.github?.baseSha ?? targetRun.workspace?.baseSha ?? headSha`
  to `baseSha: snapshot.baseSha`. Keep `src/github/adapter.ts:1574` (`synthetic` unassociated check payload) and `publishChecksForRun` (`src/github/adapter.ts:385-530`) unchanged.

- [ ] **Step 4: Run GREEN & full check.**

```bash
node --experimental-strip-types --test test/issue28-github-reconciliation.test.ts test/github-adapter.integration.test.ts
npm run check && npm run pack:dry && git diff --check
```

- [ ] **Step 5: Simplify, validate on Node `24.18.0` and `22.22.2`, commit & open PR 1A (`Refs #3`).**

```bash
git add src/github/adapter.ts test/issue28-github-reconciliation.test.ts
git commit -m "fix(github): persist live snapshot.baseSha on PR association events"
```

---

### Task 2 (PR 1B): Raw-byte `FileRunStore.readArtifact`, `RunStore.probeRunPresence`, and `RunStore.confirmRunDurability`

**Files:**
- Modify: `src/durable-file.ts`
- Modify: `src/store.ts`
- Modify: `docs/ARTIFACT_CONTRACTS.md`
- Modify the 14 compiler-required `RunStore` test doubles so `npm run _typecheck` passes on commit:
  - `test/issue28-bootstrap.test.ts`
  - `test/issue28-github-reconciliation.test.ts`
  - `test/issue28-retry-publication.test.ts`
  - `test/issue28-transition-bound.test.ts`
  - `test/issue30-bootstrap-supersede-concurrency.test.ts`
  - `test/issue30-terminal-cleanup-concurrency.test.ts`
  - `test/issue30-terminal-cleanup-orchestrator.test.ts`
  - `test/issue30-terminal-cleanup-revalidation-concurrency.test.ts`
  - `test/issue30-terminal-publication.test.ts`
  - `test/github-adapter.integration.test.ts` (wrapStore helpers near lines 1680, 1732)
  - `test/github-association-mutation.test.ts`
  - `test/github-repository-identity-migration.test.ts` (`tracked` wrapper near lines 1040–1062)
  - `test/github-repository-identity-migration-crash.test.ts`
  - `test/github-suspend-reconcile.test.ts`
  *(Note: `test/issue29-prompt-rendering.test.ts` and `test/issue43-review-governance.test.ts` use `as RunStore` casts and compile unchanged; only update them if expanding test coverage later.)*
- Create: `test/github-b1-artifact-durability.test.ts`

**Consumes:** `readBoundedOrdinaryFile`, `requireOrdinaryDirectory`, `syncDurableDirectory` (`src/durable-file.ts`); `FileRunStore` (`src/store.ts`).

**Produces:**
1. `readBoundedOrdinaryFileBytes(filePath, label, maxBytes, options): Promise<Buffer>` in `src/durable-file.ts` (shared internal helper with `readBoundedOrdinaryFile`, preserving `O_NOFOLLOW`, path/lstat/identity stability checks, and `maxBytes`; `readBoundedOrdinaryFile` stays unchanged for JSON callers).
2. `FileRunStore.readArtifact(run, name)` computes `SHA-256` directly over raw `Buffer` bytes **before** decoding with `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` (applies across all roles; valid BOM-bearing UTF-8 artifacts decode identically to existing callers while raw-byte corruption or invalid UTF-8 fails closed).
3. `RunStore` interface & `FileRunStore` methods:
   - `probeRunPresence(runId: string): Promise<"absent" | "present" | "unsettled">` — checks `assertSafeRunId(runId)`, verifies `.maswe` and `.maswe/runs` exist as ordinary directories (any missing/non-ordinary parent returns `"unsettled"` — **never** `"absent"`!), `lstat`s `.maswe/runs/<runId>` (only direct `ENOENT` beneath verified ordinary store parents returns `"absent"`; symlink/non-directory returns `"unsettled"`), and loads/validates `run.json` (any missing/corrupt/oversized/unreadable `run.json` or ID mismatch returns `"unsettled"`; valid record returns `"present"`).
   - `confirmRunDurability(runId: string): Promise<void>` — verifies `requireOrdinaryRunNamespace(runId)` and calls `syncDurableDirectory(this.runDirectory(runId), this.durableOptions)`.
4. `docs/ARTIFACT_CONTRACTS.md` read-side contract update specifying raw-byte `SHA-256` computation before fatal `ignoreBOM: true` UTF-8 decoding on every artifact read.

- [ ] **Step 1: Write failing tests in `test/github-b1-artifact-durability.test.ts` (RED).** Cover:
  - `B1-11`: valid BOM-bearing UTF-8 artifact returns BOM-preserved text identical to existing UTF-8 consumers (matching `sha256(rawBytes)` because `ignoreBOM: true` disables BOM removal); raw-byte corruption (e.g., invalid UTF-8 sequence replacing/matching lossy U+FFFD text) fails digest/UTF-8 decoding definitively; path escape and symlink fail closed; unreadable/missing file throws I/O error.
  - `B1-08`: `probeRunPresence` returns `"absent"` when `.maswe` and `.maswe/runs` are ordinary dirs and `.maswe/runs/<runId>` is missing (`ENOENT`); returns `"unsettled"` when `.maswe` is missing, `.maswe/runs` is missing, `.maswe/runs/<runId>` is a symlink or file, or `.maswe/runs/<runId>` exists without `run.json` or with corrupt/oversized `run.json`; returns `"present"` for a valid run.
  - `B1-15`: `confirmRunDurability` calls `syncDurableDirectory` on the run directory and rejects if `syncDirectory` fails or namespace is not an ordinary directory.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-artifact-durability.test.ts
```

- [ ] **Step 3: Implement `readBoundedOrdinaryFileBytes`, tighten `FileRunStore.readArtifact`, add `probeRunPresence` & `confirmRunDurability` to `RunStore`/`FileRunStore`, update `docs/ARTIFACT_CONTRACTS.md`, and update all 14 `RunStore` test doubles in the same step so the entire repo typechecks.**
  - Extract a shared private helper `readBoundedOrdinaryBytesInternal` in `src/durable-file.ts` so `readBoundedOrdinaryFile` and `readBoundedOrdinaryFileBytes` share zero duplicated logic.
  - Add `sha256Bytes(bytes: Uint8Array | string)` helper in `src/store.ts` and use `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` in `FileRunStore.readArtifact` (leaving `confirmUncertainArtifactPublication` consistent with raw bytes/UTF-8 too if reading bytes).

- [ ] **Step 4: Run GREEN & full typecheck/regression.**

```bash
node --experimental-strip-types --test test/github-b1-artifact-durability.test.ts test/artifact-cas.test.ts test/issue29-artifact-confinement.test.ts test/store.test.ts test/store-locking.test.ts
npm run check && npm run pack:dry && git diff --check
```

- [ ] **Step 5: Simplify, validate on Node `24.18.0` and `22.22.2`, commit & open PR 1B (`Refs #3`).**

```bash
git add src/durable-file.ts src/store.ts docs/ARTIFACT_CONTRACTS.md test/github-b1-artifact-durability.test.ts \
  test/issue28-bootstrap.test.ts test/issue28-github-reconciliation.test.ts \
  test/issue28-retry-publication.test.ts test/issue28-transition-bound.test.ts \
  test/issue30-bootstrap-supersede-concurrency.test.ts test/issue30-terminal-cleanup-concurrency.test.ts \
  test/issue30-terminal-cleanup-orchestrator.test.ts test/issue30-terminal-cleanup-revalidation-concurrency.test.ts \
  test/issue30-terminal-publication.test.ts test/github-adapter.integration.test.ts \
  test/github-association-mutation.test.ts test/github-repository-identity-migration.test.ts \
  test/github-repository-identity-migration-crash.test.ts test/github-suspend-reconcile.test.ts
git commit -m "hardening(store): verify raw artifact bytes and add run presence and durability probes"
```

---

### Task 3 (PR 1C): Shared `GitHubDeliveryInbox` durability reconfirmation on `complete()` fast path and marker removal

**Files:**
- Modify: `src/github/delivery-inbox.ts`
- Create: `test/github-b1-inbox-durability-retry.test.ts` (initial durability tests; Task 8 extends this file with retry/exhaustion tests)
- Inspect: `test/github-durable-ingress.test.ts`, `test/github-inbox-lease.test.ts`, `test/github-webhook-delivery-semantics.test.ts`

**Consumes:** `GitHubDeliveryInbox.complete()`, `claimNextPage()`, `initializeOnce()`, and `removeQueueMarker()` (`src/github/delivery-inbox.ts`).

**Produces:** Unconditional `this.syncDirectoryPath(stateDirectory)` reconfirmation under the `delivery` fence before:
1. `complete()`'s fast path (`current?.status === "completed"`) returns `true` (and ensure any lingering queue marker is removed only after state-dir sync);
2. `claimNextPage()` calls `removeQueueMarker(hash)` when observing an already-terminal record (`completed`, `legacy-completed`, `awaiting-redelivery`, and later `retry-exhausted`) — only removing the marker after confirming `stateDirectory` sync inside the `delivery` fence;
3. startup recovery (`initializeOnce()`) removes queue markers for terminal state records (`completed`, `legacy-completed`, `awaiting-redelivery`).

**Critical pitfall to avoid (`inbox-startup` vs `delivery` deadlock):** `initializeOnce()` currently holds `withGitHubJournal(this.githubRoot, "delivery", "inbox-startup", ...)` at `src/github/delivery-inbox.ts:198`. Do **not** call `withGitHubJournal(this.githubRoot, "delivery", deliveryId, ...)` nested inside `"inbox-startup"` (an external webhook with `X-GitHub-Delivery: inbox-startup` would self-deadlock on the exact same journal key!). Either run per-delivery startup `stateDirectory` sync + marker cleanup in a follow-up loop right after releasing the `"inbox-startup"` scan lock (before `initialize()` resolves and before the HTTP listener accepts traffic), or acquire `"inbox-startup"` on a non-delivery scope while keeping per-delivery fencing strictly non-nested. Verify this explicitly in a test!

- [ ] **Step 1: Write failing durability-reconfirmation tests in `test/github-b1-inbox-durability-retry.test.ts` (RED).**
  - Inject a `syncDirectory` failure strictly on the post-rename `syncDirectoryPath` call of `complete()` so `state.json` is pathname-visible as `completed` while its parent `stateDirectory` sync failed. Assert:
    - Subsequent `complete()` fast-path call rejects/fails if `syncDirectory` still fails (never returns `true`), and succeeds (`true`) once `syncDirectory` recovers, syncing `stateDirectory` before removing the lingering queue marker.
    - Subsequent `claimNextPage()` observing the visible `completed` `state.json` refuses to remove the `.queued` marker while `syncDirectory` fails, and removes it once `syncDirectory` succeeds under the `delivery` fence.
    - Startup `initialize()` observing a `completed` state record with a `.queued` marker fails closed if `stateDirectory` sync fails before unlinking the marker, and succeeds once sync succeeds (including for an adversarial `deliveryId: "inbox-startup"` without self-deadlock).

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-inbox-durability-retry.test.ts
```

- [ ] **Step 3: Implement shared durability reconfirmation in `src/github/delivery-inbox.ts`.**
  - In `complete()` when `current?.status === "completed"`: call `await this.syncDirectoryPath(this.paths(deliveryId).stateDirectory);` and `await this.removeQueueMarker(deliveryHash(deliveryId));` before returning `true`.
  - Extract a small helper `reconfirmAndRemoveQueueMarker(deliveryId, hash)` (or inline under `delivery` fence) used in `claimNextPage()` and in post-scan startup recovery (outside any nested `"inbox-startup"` `delivery` journal!).

- [ ] **Step 4: Run GREEN & full check.**

```bash
node --experimental-strip-types --test test/github-b1-inbox-durability-retry.test.ts test/github-durable-ingress.test.ts test/github-inbox-lease.test.ts test/github-webhook-delivery-semantics.test.ts
npm run check && npm run pack:dry && git diff --check
```

- [ ] **Step 5: Simplify, validate on Node `24.18.0` and `22.22.2`, commit & open PR 1C (`Refs #3`).**

```bash
git add src/github/delivery-inbox.ts test/github-b1-inbox-durability-retry.test.ts
git commit -m "hardening(github): reconfirm inbox directory sync before fast-path completion and marker removal"
```

---

## Slice 2 — Core Commit-Only Approval Boundary (PR 2)

> **Entry prerequisite:** PR 2 consumes **PR 1B** (`RunStore.probeRunPresence`, `RunStore.confirmRunDurability`, and raw-byte `FileRunStore.readArtifact`). Branch/rebase PR 2 onto updated `main` after PR 1B merges.

### Task 4: Closed typed `APPROVE_*` receipt schema and event validation

**Files:**
- Modify: `src/domain.ts`
- Modify: `src/run-record-validation.ts`
- Modify: `schemas/run-record.schema.json`
- Modify: `test/schema.test.ts`
- Create: `test/github-b1-core-approval.test.ts`

**Consumes:** `WorkflowEvent`, `WORKFLOW_EVENTS` (`src/domain.ts`), `validateEvents` (`src/run-record-validation.ts`), `workflowEventRecord` (`schemas/run-record.schema.json`).

**Produces:** Closed typed `ApprovalReceipt` persisted on `APPROVE_BRAINSTORM` / `APPROVE_DESIGN` event `details.approvalReceipt` matching Spec §8:
- `schemaVersion: 1`
- `gate: "brainstorm" | "design"`
- `source: "local-cli" | "github-pr-comment"`
- `requestedRunVersion: number` (positive safe integer)
- `artifact`: `{ logicalName: "02-brainstorm.md" | "03-specification-and-design.md", name: string, attempt: number, sha256: string }`
- Source-conditional closed `actor`, `githubContext`, and `workspaceContext` enforced identically in `src/run-record-validation.ts` (`validateEvents`) and `schemas/run-record.schema.json`:
  - When `source === "github-pr-comment"`:
    - `actor`: closed `{ kind: "github-user", userId: number, login: string, repositoryId: number, commentId: number, deliveryId: string, semanticKey: string, requestIdentityDigest: string, performedViaGitHubApp: false, observedPermission: "write" | "admin", policyObservationDigest: string, observedAt: string }`
    - `githubContext` (**required**): closed `{ installationId: number, repositoryId: number, repository: string, pullRequestNumber: number, baseSha: string, headSha: string, branch: string }`
    - `workspaceContext` (**required**): closed `{ baseSha: string, headSha: string, branch: string, useIsolatedWorktree: true }` (distinct from `githubContext.baseSha`/`headSha`, requiring isolated managed worktree mode)
  - When `source === "local-cli"`:
    - `actor`: closed `{ kind: "local-user" }`
    - `githubContext?`: optional closed `{ installationId: number, repositoryId?: number, repository: string, pullRequestNumber: number, baseSha: string, headSha: string, branch: string }` (present when associated)
    - `workspaceContext?`: optional closed `{ baseSha: string, headSha: string, branch: string, useIsolatedWorktree: boolean }`
- Historical `APPROVE_BRAINSTORM` / `APPROVE_DESIGN` events with `details === undefined` or without `details.approvalReceipt` remain valid and loadable, and are **never** upgraded into remote approval receipts.
- `APPROVE_*` events that carry `details.approvalReceipt` undergo strict closed validation in both `src/run-record-validation.ts` (`validateEvents`) and `schemas/run-record.schema.json`, forbidding unknown fields, credential material, or malformed SHA-256 digests.

- [ ] **Step 1: Write failing schema & validation tests in `test/schema.test.ts` and `test/github-b1-core-approval.test.ts` (RED).**
  - Historical run record with `APPROVE_BRAINSTORM` and no `details` still loads and passes schema validation.
  - Valid `APPROVE_BRAINSTORM` and `APPROVE_DESIGN` `details.approvalReceipt` (both `local-cli` and `github-pr-comment`) pass `migrateRunRecord` and JSON Schema validation.
  - Negative `github-pr-comment` fixtures fail both `migrateRunRecord` and JSON Schema validation: removing `workspaceContext` from an otherwise valid remote receipt, removing `githubContext`, setting `useIsolatedWorktree: false`, omitting `observedPermission` or `policyObservationDigest`, setting `performedViaGitHubApp: true`, or omitting `semanticKey`/`requestIdentityDigest`.
  - Unknown fields inside `details.approvalReceipt`, invalid `sha256`, mismatched gate vs event type (`APPROVE_BRAINSTORM` with `gate: "design"`), and non-positive `requestedRunVersion` fail both `migrateRunRecord` and JSON Schema validation.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/schema.test.ts test/github-b1-core-approval.test.ts
```

- [ ] **Step 3: Implement `ApprovalReceipt` types in `src/domain.ts`, closed source-conditional validation in `src/run-record-validation.ts`, and matching `$defs.approvalReceipt` / `allOf` / `if-then` constraints in `schemas/run-record.schema.json`.**

- [ ] **Step 4: Run GREEN & typecheck.**

```bash
node --experimental-strip-types --test test/schema.test.ts test/github-b1-core-approval.test.ts
npm run _typecheck
```

- [ ] **Step 5: Commit.**

```bash
git add src/domain.ts src/run-record-validation.ts schemas/run-record.schema.json test/schema.test.ts test/github-b1-core-approval.test.ts
git commit -m "feat(domain): add closed typed approval receipt contract for APPROVE_* events"
```

---

### Task 5: Public runtime-free `commitRunApproval` / `Orchestrator.commitApproval` & local `maswe approve` wrapper reconciliation

**Files:**
- Modify: `src/orchestrator.ts`
- Modify: `test/github-b1-core-approval.test.ts`
- Modify: `test/orchestrator.test.ts`
- Inspect `.approve(` callers: `src/cli-runner.ts:377`, `test/issue29-runtime-policy.test.ts:64`, `test/issue29-cursor-cli-identity.test.ts:279`

**Consumes:** `RunStore` (`probeRunPresence`, `confirmRunDurability`, raw-byte `readArtifact`, `applyEvent`), `withRunMutationFence` & `assertRunMutationLease` (`src/run-mutation.ts`), `assertExactCurrentHeadGate` managed-worktree registration logic (`src/orchestrator.ts:2576-2630`).

**Produces:**
1. Reusable helper extracted from `assertExactCurrentHeadGate` (`verifyManagedWorktreeRegistration` or similar) that verifies `useIsolatedWorktree === true`, checkpointed `run.workspace.worktreePath`, `plannedWorktreePath` agreement, canonical branch `maswe/<run-id>`, Git worktree registration (non-prunable, path/branch bijective), and exact HEAD equality — **without** imposing a blanket clean-tree check during approval commit (preserving existing applicable dirty-workspace policy, and keeping `workspace.baseSha` distinct from `run.github.baseSha`).
2. Shared runtime-free exported core function `commitRunApproval(store: RunStore, input: CommitApprovalInput, options?: { runTargetLease?: RunMutationLease }): Promise<CommitApprovalResult>` in `src/orchestrator.ts`, with thin public method `Orchestrator.commitApproval(input, options)` delegating directly to `commitRunApproval(this.store, input, options)`. Define `CommitApprovalInput`, `CommitApprovalResult`, and `CommitApprovalRejectReason` in `src/domain.ts` (or import them type-only) so `src/github/adapter.ts` never value-imports `src/orchestrator.ts`. Exporting `commitRunApproval` separately from `Orchestrator` (whose constructor requires `AgentRuntime`) provides the single commit seam so `GitHubAppAdapter` invokes the exact same core commit operation via an injected callback without ever constructing an `AgentRuntime` (`CursorCliRuntime`) in the webhook listener path (`B1-02`). Returns a closed typed discriminated union:
   - `{ outcome: "applied"; run: RunRecord; receipt: ApprovalReceipt; eventId: string }`
   - `{ outcome: "already-applied"; run: RunRecord; receipt: ApprovalReceipt; eventId: string }`
   - `{ outcome: "rejected"; reason: CommitApprovalRejectReason; runVersion: number; message: string }` (e.g., `run-superseded`, `wrong-state`, `stale-run-version`, `unsupported-workspace-mode`, `artifact-missing`, `artifact-digest-mismatch`, `stale-context`)
   - Throws on unresolved/retryable errors (damaged/missing expected managed worktree checkpoint on `useIsolatedWorktree === true`, unreadable/corrupt `run.json`, artifact I/O failure, `confirmRunDurability` failure, unresolved `DurableAtomicWriteOutcomeUnknownError`).
   - Exact sequence inside `commitRunApproval`:
     - Load initial run location `location = await store.load(runId)`; if `options?.runTargetLease` is provided, execute under that held lease **without recursively acquiring the run target fence**, reload `authoritative = await store.load(runId)`, and verify `await assertRunMutationLease(options.runTargetLease, authoritative.repositoryPath, runId, "target")` against `authoritative.repositoryPath` (matching `src/github/adapter.ts:613-615`); otherwise acquire `withRunMutationFence(location.repositoryPath, runId, "target", ...)` and verify `authoritative.repositoryPath === location.repositoryPath`.
     - Reload authoritative `RunRecord` via `store.load(runId)`.
     - **Recovery-first check (Spec §7 / §8):** if `input.matchExistingReceipt` / `semanticKey` + `requestIdentityDigest` matches an existing `APPROVE_*` event's `details.approvalReceipt` on `authoritative.events`, validate the receipt, call `await store.confirmRunDurability(runId)`, and return `{ outcome: "already-applied", ... }` **before** checking current state/version/workspace (so replays after advancement or terminal worktree cleanup succeed).
     - Validate `!authoritative.supersededBy`, expected `runVersion === authoritative.version` (never rebase!), exact waiting state (`WAITING_FOR_BRAINSTORM_APPROVAL` for `brainstorm`, `WAITING_FOR_DESIGN_APPROVAL` for `design`), workspace mode (`useIsolatedWorktree === false` → `{ outcome: "rejected", reason: "unsupported-workspace-mode", ... }` when `source === "github-pr-comment"`), managed-worktree checks when `source === "github-pr-comment"`, GitHub context match (`githubContext` vs `authoritative.github`), artifact resolution (`02-brainstorm.md` or `03-specification-and-design.md`) via raw-byte `store.readArtifact` + exact `ArtifactReference.sha256` + `input.expectedArtifactSha256` + `attempt` match (treat `artifact-missing`/unreadable I/O vs hash mismatch strictly per Spec §6.7–6.8: raw-byte digest mismatch or invalid UTF-8 → definitive `artifact-digest-mismatch`, whereas I/O unavailability throws retryable).
     - Commit approval Boolean (`approvals.brainstorm = true` / `approvals.design = true`), `APPROVE_*` event, and typed `details.approvalReceipt` in **one** `store.applyEvent(...)` CAS save, verify the canonical receipt on the committed run, and unconditionally call `await store.confirmRunDurability(runId)` under the still-held run target fence before returning `{ outcome: "applied", ... }` (ensuring full parent-directory-chain crash durability on ordinary saves as well as recovery paths, so neither local continuation nor GitHub settlement proceeds on a sync failure).
     - Handle `DurableAtomicWriteOutcomeUnknownError`: reload `RunRecord` under the same run target fence; if the exact matching `approvalReceipt` is present on disk, call `await store.confirmRunDurability(runId)` and return `{ outcome: "applied", ... }`; if intact prior version without receipt, rethrow so caller retries safely; if unreadable or sync fails, throw retryable.
     - **Never** call `this.runUntilBlocked(...)`.
3. Reconciled `Orchestrator.approve(runId, gate)`: loads run, resolves the verified current artifact (`02-brainstorm.md` / `03-specification-and-design.md`) and raw-byte digest via `this.store.readArtifact`, calls `this.commitApproval(...)` with `{ kind: "local-user" }` provenance (allowing `operator-checkout` and unassociated runs locally without requiring `useIsolatedWorktree: true` or GitHub context), throws clear contextual errors if rejected, then calls `return this.runUntilBlocked(runId)`. Preserve trusted policy auto-approval (`src/orchestrator.ts:2022` and `:2036`, applying `APPROVE_BRAINSTORM` / `APPROVE_DESIGN` with `actor: "policy"` and no `approvalReceipt`) unchanged (`B1-21`).

- [ ] **Step 1: Write failing tests in `test/github-b1-core-approval.test.ts` and `test/orchestrator.test.ts` (RED).** Cover:
  - `B1-02`: `commitRunApproval` / `commitApproval` commits `APPROVE_BRAINSTORM` and `APPROVE_DESIGN`, advances state to `DESIGNING` / `BUILDING`, sets `approvals.* = true`, embeds typed `details.approvalReceipt`, and requires zero `AgentRuntime`.
  - `B1-11`: byte-identical replacement attempt at bumped version rejected (`stale-run-version`); raw-byte digest mismatch rejected (`artifact-digest-mismatch`); invalid UTF-8 rejected; unreadable I/O throws retryable.
  - `B1-15`: `DurableAtomicWriteOutcomeUnknownError` after rename where `run.json` contains exact receipt fails until `confirmRunDurability` succeeds, then reconciles to `applied`; missing receipt after thrown save throws without advancing.
  - `B1-16`: concurrent `commitApproval` calls (or `approve` vs `commitApproval`) under deterministic run-mutation/CAS barrier yield exactly one `applied` and one `stale-run-version`, while exact replay of winner returns `already-applied`.
  - `B1-17`: concurrent `cancel` / `supersede` behind run-mutation barrier rejects stale approval; passing held `runTargetLease` reuses fence on `authoritative.repositoryPath` cleanly without recursive deadlock.
  - `B1-21`: existing local `maswe approve` tests pass for both `operator-checkout` and isolated worktree runs, verify artifact digest before transition, still trigger `runUntilBlocked`, and preserve `actor: "policy"` auto-approval.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-core-approval.test.ts test/orchestrator.test.ts
```

- [ ] **Step 3: Implement `commitRunApproval`, `Orchestrator.commitApproval`, refactor `approve()`, and share `verifyManagedWorktreeRegistration` in `src/orchestrator.ts`.**

- [ ] **Step 4: Run GREEN & full check.**

```bash
node --experimental-strip-types --test test/github-b1-core-approval.test.ts test/orchestrator.test.ts test/schema.test.ts test/issue29-runtime-policy.test.ts test/issue29-cursor-cli-identity.test.ts
npm run check && npm run pack:dry && git diff --check
```

- [ ] **Step 5: Simplify, validate on Node `24.18.0` and `22.22.2`, commit & open PR 2 (`Refs #3`).**

```bash
git add src/orchestrator.ts src/domain.ts src/run-record-validation.ts schemas/run-record.schema.json \
  test/schema.test.ts test/github-b1-core-approval.test.ts test/orchestrator.test.ts
git commit -m "feat(core): add commit-only verified approval boundary and reconcile local approve"
```

---

## Slice 3 — B1 GitHub Configuration, Ingress, Finite Retry, Semantic Receipts, Live Readers, Adapter & Operator Experience (PR 3)

> **Entry prerequisite:** Slice 0 (`B1-22` upfront probe) passed, and Slice 1 + Slice 2 merged to `main` (or branched cleanly sequentially). Tasks 6–12 below build PR 3 incrementally with TDD at every task so `npm run _typecheck` stays green after every commit.

### Task 6: Closed `githubApp.approvalComments` config, JSON Schema, and dual-config policy intersection

**Files:**
- Modify: `src/domain.ts`
- Modify: `src/config.ts`
- Modify: `schemas/config.schema.json`
- Modify: `test/config.test.ts`
- Modify: `test/schema.test.ts`
- Create: `test/github-b1-config.test.ts`

**Consumes:** `GitHubAppConfig` (`src/domain.ts`), `normalizeGitHubAppConfig` / `assertGitHubAppConfig` (`src/config.ts`), `schemas/config.schema.json`.

**Produces:**
1. `GitHubApprovalCommentsConfig` interface on `GitHubAppConfig.approvalComments?: GitHubApprovalCommentsConfig` (omitting `githubApp.approvalComments` means disabled):
   - When present, `approvalComments` is a closed object requiring `enabled: boolean` and `commandPrefix: string` matching `^/[a-z][a-z0-9-]{0,31}$`, plus optional `allowedActorIds?: number[]` (unique positive safe integers; omitted permits any actor meeting the `write`/`admin` floor; `[]` permits nobody).
   - Reject `approvalComments.enabled === true` in config normalization/validation and JSON Schema unless `githubApp.enabled === true`, `githubApp.readOnlyChecks === true`, and `githubApp.allowedRepositoryIds.length >= 1`.
2. Exported pure evaluator `evaluateB1PolicyIntersection(options: { listenerApp: GitHubAppConfig | undefined; runApp: GitHubAppConfig | undefined; repositoryId: number; commandPrefix: string; actorUserId?: number }): { allowed: true } | { allowed: false; reason: ... }` enforcing all 5 Spec §4 rules:
   - `listenerApp.enabled === true && listenerApp.readOnlyChecks === true && runApp?.enabled === true && runApp?.readOnlyChecks === true`
   - Both `allowedRepositoryIds` contain `repositoryId`
   - `listenerApp.approvalComments?.enabled === true && runApp.approvalComments?.enabled === true`
   - Exact `commandPrefix` equality across listener, run, and incoming command
   - Independent `allowedActorIds` evaluation on listener and run (if `actorUserId` supplied).

- [ ] **Step 1: Write failing tests in `test/github-b1-config.test.ts`, `test/config.test.ts`, and `test/schema.test.ts` (RED).** Cover `B1-01` and `B1-06` config rules (invalid combinations, regex rejections like `/MASWE` or `/maswe foo`, non-integer/duplicate/0 actor IDs, empty `[]` vs omitted `undefined` `allowedActorIds`, historical config without `approvalComments` remaining valid).

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-config.test.ts test/config.test.ts test/schema.test.ts
```

- [ ] **Step 3: Implement `GitHubApprovalCommentsConfig`, `normalizeGitHubAppConfig` / `assertGitHubAppConfig`, `evaluateB1PolicyIntersection`, and `schemas/config.schema.json` updates.**

- [ ] **Step 4: Run GREEN & typecheck.**

```bash
node --experimental-strip-types --test test/github-b1-config.test.ts test/config.test.ts test/schema.test.ts
npm run _typecheck
```

- [ ] **Step 5: Commit.**

```bash
git add src/domain.ts src/config.ts schemas/config.schema.json test/config.test.ts test/schema.test.ts test/github-b1-config.test.ts
git commit -m "feat(config): add closed githubApp.approvalComments configuration and intersection policy"
```

---

### Task 7: Strict command parser, `issue_comment.created` normalizer helper, and closed inbox event validation (ingress activation deferred to Task 11)

**Files:**
- Create: `src/github/approval-command.ts`
- Modify: `src/github/types.ts`
- Modify: `src/github/normalize.ts`
- Modify: `src/github/delivery-inbox-record.ts`
- Create: `test/github-b1-normalize.test.ts`
- Modify: `test/github-normalize.test.ts`

**Consumes:** `normalizeGitHubWebhook` (`src/github/normalize.ts`), `prepareWebhookRequest` (`src/github/webhook-request.ts`), `validEvent` / `parseRecord` (`src/github/delivery-inbox-record.ts`), `assertSafeRunId` (`src/git-workspace.ts`).

**Produces:**
1. `src/github/approval-command.ts`:
   - `parseApprovalCommandCandidate(body: string): ParsedApprovalCommand | null`:
     - Recognizes candidate shape **independently** of configured prefix/flags/allowlists:
     - Strip at most one trailing `\r\n` or `\n`. Multi-line comments, quoted Markdown (`>`), code fences, leading whitespace, or text not starting with a slash token followed by an ASCII space and `approve` are non-candidates (`return null` → `UnsupportedGitHubWebhookError` → HTTP `200`, with no command text retained).
     - Recognized single-line candidates validate `<= 512` UTF-8 bytes, exact 6 single-space tokens (`<prefix> approve <brainstorm|design> <run-id> <run-version> <sha256>`), prefix `^/[a-z][a-z0-9-]{0,31}$`, `gate` (`brainstorm` | `design`), `assertSafeRunId(runId)`, positive safe decimal `runVersion` without leading zero (`^[1-9][0-9]*$` and `Number.isSafeInteger`), and `^[0-9a-f]{64}$` SHA-256; any violation throws `MalformedGitHubWebhookError` (`400`).
   - Also provide `sha256Hex(text: string): string` for exact originating `commentBodyDigest`.
2. `GitHubInternalEventType` adds the exact closed persisted type `"issue_comment.pr_approval_candidate"` (closed to PR approval command candidates only!).
   - Closed fields on `GitHubInternalEvent` for `"issue_comment.pr_approval_candidate"`: `eventId`, `type`, `receivedAt`, `repository`, `repositoryId`, `installationId`, `pullRequestNumber`, `commentId`, `senderUserId`, `senderAccountType`, `commentAuthorUserId`, `commentAuthorAccountType`, `actorLogin` (routing login), `performedViaGitHubApp` (`boolean`), `commentCreatedAt`, `commentUpdatedAt`, `commentBodyDigest` (`sha256:...`), `approvalCommand: { prefix, gate, runId, runVersion, artifactSha256 }`. (No raw comment prose/body stored!)
3. In `src/github/normalize.ts`, export pure helper `normalizeApprovalCommentWebhook(input: NormalizeInput): GitHubInternalEvent`:
   - Only `action === "created"` and `isRecord(payload.issue?.pull_request)` and exact candidate match proceed; everything else (`edited`, `deleted`, non-PR issues, non-candidate comments) throws `UnsupportedGitHubWebhookError` (`200`, zero command text stored).
   - For recognized PR command candidates, **strictly** validate `comment.performed_via_github_app`: `null` → `false`; plain object with positive safe integer `id` → `true`; `undefined`, primitive, array, or object without valid positive safe integer `id` → throws `MalformedGitHubWebhookError` (`400`) before enqueue!
   - Reject missing/unsafe `sender.id`, `comment.user.id`, `comment.id`, `issue.number`, `repository.id`, `installation.id`, timestamps, or missing/empty `user.type`/`sender.type`/`login` as `400` (`MalformedGitHubWebhookError`). Note: mismatched `sender.id !== comment.user.id`, `Bot`/non-`User` account type, or `performedViaGitHubApp === true` are **admitted** into the normalized event so they reach the semantic receipt path and receive a durable rejection (`B1-05`) rather than escaping as an unrecorded `400`!
   - **Important sequencing guard:** Keep `normalizeGitHubWebhook()` returning `UnsupportedGitHubWebhookError` (`200`) for `input.eventName === "issue_comment"` in Task 7! Do **not** activate production `issue_comment` enqueue in `normalizeGitHubWebhook()` until **Task 11**, where `GitHubAppAdapter.dispatch()` routing lands in the same commit; otherwise intermediate commits would enqueue signed approval commands into `src/github/adapter.ts:825` which currently completes unknown event types as `{ kind: "applied" }` with zero approval or rejection!
4. Extend `validEvent` in `src/github/delivery-inbox-record.ts` with exact closed validation of `"issue_comment.pr_approval_candidate"` (rejecting extra fields, missing `performedViaGitHubApp`, unsafe integers, non-canonical digests, invalid timestamps, or non-matching `eventName !== "issue_comment"`).

- [ ] **Step 1: Write failing tests in `test/github-b1-normalize.test.ts` and `test/github-normalize.test.ts` (RED).** Cover `B1-03`, `B1-04`, `B1-05` via direct `parseApprovalCommandCandidate`, `normalizeApprovalCommentWebhook`, and `parseRecord`/`validEvent` (plus `GitHubDeliveryInbox.enqueue` / disk replay validation of `"issue_comment.pr_approval_candidate"`, while asserting `normalizeGitHubWebhook` still throws `UnsupportedGitHubWebhookError` for `issue_comment` until Task 11).

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-normalize.test.ts test/github-normalize.test.ts
```

- [ ] **Step 3: Implement `src/github/approval-command.ts`, `src/github/types.ts`, `normalizeApprovalCommentWebhook` in `src/github/normalize.ts` (keeping `normalizeGitHubWebhook` throwing `UnsupportedGitHubWebhookError` for `issue_comment`), and closed `validEvent` checks in `src/github/delivery-inbox-record.ts`.**

- [ ] **Step 4: Run GREEN & typecheck.**

```bash
node --experimental-strip-types --test test/github-b1-normalize.test.ts test/github-normalize.test.ts test/github-durable-ingress.test.ts
npm run _typecheck
```

- [ ] **Step 5: Commit.**

```bash
git add src/github/approval-command.ts src/github/types.ts src/github/normalize.ts src/github/delivery-inbox-record.ts \
  test/github-b1-normalize.test.ts test/github-normalize.test.ts
git commit -m "feat(github): add B1 approval command parser, candidate normalizer helper, and closed inbox event validation"
```

---

### Task 8: B1-only finite retry policy, `retry-exhausted`, `retryDeadlineAt`, inspection tombstone, and downgrade fixture

**Files:**
- Modify: `src/github/delivery-inbox-record.ts`
- Modify: `src/github/delivery-inbox.ts`
- Modify: `src/github/dispatch-disposition.ts`
- Modify: `src/github/webhook-worker.ts`
- Modify: `src/github/webhook-diagnostic.ts`
- Modify: `src/cli-runner.ts`
- Create: `test/fixtures/github-pre-b1-validators.ts`
- Modify: `test/github-b1-inbox-durability-retry.test.ts`
- Modify: `test/github-b1-normalize.test.ts` (update Task 7's B1 `queued`/`processing` disk-replay fixtures to include required `retryDeadlineAt`)
- Modify: `test/github-webhook-worker.test.ts`

**Consumes:** `InboxDeliveryRecord`, `parseRecord`, `GitHubDeliveryInbox`, `GitHubWebhookWorker`, `settleGitHubDispatchResult`, `GitHubWebhookDiagnosticError`.

**Produces:**
1. `InboxDeliveryStatus` gains `"retry-exhausted"` (B1-only; Phase A records never enter `retry-exhausted` or carry `retryDeadlineAt`).
2. `InboxDeliveryRecord` gains optional closed fields `retryDeadlineAt?: string`, `exhaustedAt?: string`, and `completionOutcome?: { kind: "approval-applied" | "approval-rejected" | "approval-conflict"; semanticKey: string; reasonCode?: string; eventId?: string }`:
   - `retryDeadlineAt` is required on B1 `queued`, `processing`, and `retry-exhausted` records (forbidden on Phase A, legacy, and `completed` records);
   - `exhaustedAt` is required on `retry-exhausted` and forbidden on all other statuses;
   - `completionOutcome` is allowed optionally on B1 `status === "completed"` tombstones for inspection (specifically recording `approval-conflict` where the semantic receipt itself stays unmodified, plus bounded `approval-applied` / `approval-rejected` correlation per Spec §8), and is forbidden on non-`completed` statuses and Phase A deliveries; unsupported `issue_comment` deliveries written by `completeWithoutDispatch()` keep omitting `completionOutcome`;
   - `completed` tombstones omit `event`, `nextAttemptAt`, `leaseId`, `leaseExpiresAt`, `retryDeadlineAt`, and `exhaustedAt` (and `retry-exhausted` retains `event` and `retryDeadlineAt` per Spec §8).
3. Constants:
   - `B1_RETRY_WINDOW_MS = 60 * 60 * 1000` (1 hour wall-clock)
   - `B1_MAX_BACKOFF_MS = 5 * 60 * 1000` (5-minute ceiling; Phase A retains `30_000` ms ceiling and unbounded retry count)
4. Uniform wall-clock deadline enforcement at **every** lifecycle point under the `delivery` fence (`nowMs >= Date.parse(current.retryDeadlineAt)`):
   - Initial `enqueue()` (including the `awaiting-redelivery` → `queued` branch when re-enqueuing a B1 event): sets `retryDeadlineAt = new Date(Date.parse(input.receivedAt) + B1_RETRY_WINDOW_MS).toISOString()` (matching Spec §8 `retryDeadlineAt = receivedAt + 1h`, while preserving original `record.receivedAt` and `event.receivedAt`).
   - Duplicate `enqueue()` on `"queued"` or `"processing"`: **preserves** existing active `retryDeadlineAt` (never extends it).
   - Redelivery `enqueue()` observing `"retry-exhausted"` with matching `eventName` & `rawBodyDigest`: resets `retryDeadlineAt = new Date(redeliveryNowMs + B1_RETRY_WINDOW_MS).toISOString()`, sets `status: "queued"`, `nextAttemptAt`, preserves original `record.receivedAt` & `event.receivedAt`, clears `exhaustedAt`, ensures queue marker, returns `{ outcome: "enqueued", status: "queued" }` (adapter returns HTTP `202`). Mismatched `eventName`/`rawBodyDigest` returns `{ outcome: "conflict", status: "retry-exhausted" }` (`409`).
   - `claimNextPage()`, lease reclaim, startup recovery (`initializeOnce()`), and `retry()`: if `nowMs >= Date.parse(current.retryDeadlineAt)`, durably transition to `status: "retry-exhausted"` (keeping `event` and `retryDeadlineAt`, setting `exhaustedAt`, removing lease fields/`nextAttemptAt`), sync `stateDirectory`, remove queue marker, and return `{ exhausted: true, ... }` (never starting another attempt). When transitioning to `retry-exhausted` in worker/startup/claim, emit best-effort sanitized diagnostic `GITHUB_WEBHOOK_RETRY_EXHAUSTED` (diagnostic callback errors never undo durable `retry-exhausted`). Note: in `claimNextPage()`, don't double-emit or fail the worker loop — let `inbox.exhaust(...)` / `retry()` return `{ status: "retry-exhausted" }` cleanly so `GitHubWebhookWorker` emits `GITHUB_WEBHOOK_RETRY_EXHAUSTED` once per transition!
5. Extend `GitHubDeliveryInbox.complete(deliveryId, leaseId, nowMs = Date.now(), options?: { completionOutcome?: ... })` and `GitHubDispatchResult` / `settleGitHubDispatchResult` (`src/github/dispatch-disposition.ts`, used by both `GitHubWebhookWorker` and synchronous webhook dispatch) to persist bounded `completionOutcome` on `completed` tombstones and emit bounded sanitized B1 completion diagnostics (`GITHUB_WEBHOOK_APPROVAL_APPLIED`, `GITHUB_WEBHOOK_APPROVAL_REJECTED`, `GITHUB_WEBHOOK_APPROVAL_CONFLICT`) via `onWebhookDiagnostic` only **after** `complete()` returns `true` (never incrementing `permanentRepositoryDropsSinceStart`). Add safe rendering for those diagnostic codes in `src/cli-runner.ts` (`emitGitHubDiagnostic`).
6. Frozen downgrade fixture `test/fixtures/github-pre-b1-validators.ts` verifying older `parseRecord` rejects `retry-exhausted`, `retryDeadlineAt`, `exhaustedAt`, and `completionOutcome`.

- [ ] **Step 1: Create `test/fixtures/github-pre-b1-validators.ts`, update Task 7's B1 disk-replay fixtures in `test/github-b1-normalize.test.ts` for required `retryDeadlineAt`, and add failing retry/exhaustion/completion-outcome tests to `test/github-b1-inbox-durability-retry.test.ts` and `test/github-webhook-worker.test.ts` (RED).** Cover every scenario in `B1-18` plus `B1-20` diagnostics wiring:
  - 250 ms doubling up to 5-minute B1 ceiling vs 30s Phase A ceiling;
  - 1-hour wall-clock `retryDeadlineAt` (anchored to `receivedAt + 1h` initially, including on `awaiting-redelivery` → `queued` for B1 events) exhaustion across simulated process downtime/restart (`initializeOnce()`);
  - Exhaustion at claim, lease reclaim, startup recovery, and `retry()`;
  - Crash between `retry-exhausted` write and `.queued` marker removal recovered cleanly on next claim/startup after confirming `stateDirectory` sync;
  - Exact redelivery on `retry-exhausted` establishes one new `retryDeadlineAt` (`redeliveryNowMs + 1h`, preserving original `record.receivedAt` and `event.receivedAt` across restart!) and returns `202`;
  - Concurrent/subsequent duplicates on `queued` or `processing` preserve active `retryDeadlineAt`;
  - Conflicting digest on `retry-exhausted` returns `409`;
  - Best-effort `GITHUB_WEBHOOK_RETRY_EXHAUSTED` emission (throwing diagnostic callback does not roll back `retry-exhausted`);
  - Closed `completionOutcome` persisted on B1 `completed` tombstones (including `approval-conflict`) and bounded sanitized `GITHUB_WEBHOOK_APPROVAL_APPLIED` / `GITHUB_WEBHOOK_APPROVAL_REJECTED` / `GITHUB_WEBHOOK_APPROVAL_CONFLICT` emitted strictly post-`complete()`, plus an unsupported `issue_comment` `completeWithoutDispatch()` tombstone fixture (`status: "completed"`, `eventName: "issue_comment"`, no `completionOutcome`) confirming `completionOutcome` stays strictly optional;
  - Phase A `pull_request` / `push` deliveries retain 30s cap and have no `retryDeadlineAt` / `retry-exhausted` / `completionOutcome`;
  - Pre-B1 frozen parser rejects `retry-exhausted`, `retryDeadlineAt`, and `completionOutcome`.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-inbox-durability-retry.test.ts test/github-b1-normalize.test.ts test/github-webhook-worker.test.ts
```

- [ ] **Step 3: Implement B1 finite retry policy, `retry-exhausted`, `completionOutcome` + `settleGitHubDispatchResult` diagnostics (`GITHUB_WEBHOOK_RETRY_EXHAUSTED`, `GITHUB_WEBHOOK_APPROVAL_APPLIED`, `GITHUB_WEBHOOK_APPROVAL_REJECTED`, `GITHUB_WEBHOOK_APPROVAL_CONFLICT`), safe renderer in `src/cli-runner.ts` (`emitGitHubDiagnostic`), and strict `parseRecord` checks.**

- [ ] **Step 4: Run GREEN & typecheck.**

```bash
node --experimental-strip-types --test test/github-b1-inbox-durability-retry.test.ts test/github-b1-normalize.test.ts test/github-webhook-worker.test.ts test/github-durable-ingress.test.ts test/github-inbox-lease.test.ts
npm run _typecheck
```

- [ ] **Step 5: Commit.**

```bash
git add src/github/delivery-inbox-record.ts src/github/delivery-inbox.ts src/github/dispatch-disposition.ts \
  src/github/webhook-worker.ts src/github/webhook-diagnostic.ts src/cli-runner.ts \
  test/fixtures/github-pre-b1-validators.ts test/github-b1-inbox-durability-retry.test.ts \
  test/github-b1-normalize.test.ts test/github-webhook-worker.test.ts
git commit -m "feat(github): add B1 finite retry deadline, retry-exhausted recovery, and completion diagnostics"
```

---

### Task 9: Semantic comment-operation receipt store and `approval-operation` journal

**Files:**
- Modify: `src/lock-journal.ts`
- Modify: `src/github/journal.ts`
- Create: `src/github/approval-receipt-store.ts`
- Create: `test/github-b1-receipt-store.test.ts`
- Modify: `test/github-journal.test.ts`

**Consumes:** `withGitHubJournal` (`src/github/journal.ts`), `ClaimOperation` / `CLAIM_OPERATIONS` (`src/lock-journal.ts`), `readBoundedOrdinaryFileBytes` / `writeDurableAtomic` / `syncDurableDirectory` (`src/durable-file.ts`).

**Produces:**
1. `ClaimOperation` and `CLAIM_OPERATIONS` in `src/lock-journal.ts` add `"github-approval-operation"`.
2. `GitHubJournalKind`, `JOURNAL_KINDS`, and `OPERATION_BY_KIND` in `src/github/journal.ts` add `"approval-operation": "github-approval-operation"`. In `withGitHubJournal`, validate `"approval-operation"` logical keys as `logicalKey === "preflight" || /^[0-9a-f]{64}$/.test(logicalKey)` (matching the `"preflight"` convention at `src/github/adapter.ts:188-189` while keeping all real semantic keys strict 64-char lowercase hex).
3. `src/github/approval-receipt-store.ts`:
   - `MAX_APPROVAL_RECEIPT_BYTES = 64 * 1024` (64 KiB strict per-record cap).
   - `approvalCommentSemanticKey(repositoryId: number, commentId: number): string` — `sha256` of `JSON.stringify(["github-approval-comment", 1, repositoryId, commentId])`.
   - `approvalRequestIdentityDigest(identity: ApprovalCommentRequestIdentity): string` — canonical SHA-256 over immutable request identity tuple (originating installation, repositoryId, PR number, commentId, numeric sender/author IDs & account types, `performedViaGitHubApp`, created/updated timestamps, command prefix/gate/runId/requestedVersion/artifactSha256, and `commentBodyDigest` — distinct from per-delivery `rawBodyDigest`).
   - Closed validated record persisted at `<githubRoot>/approval-comments/<key>.json`:
     - `format: 1`, `record: "github-approval-comment"`, `semanticKey`, `repositoryId`, `commentId`, `requestIdentityDigest`, `requestIdentity`, `firstDeliveryId`, `state: "pending" | "final"`, `createdAt`, `updatedAt`.
     - When `state === "final"`: `outcome: "applied" | "rejected"` (no `already-satisfied`!), bounded observation/context fields per Spec §8 (`performedViaGitHubAppChecked: boolean`, optional `observedPermission?: "admin" | "write" | "read" | "none"`, optional `policyObservationDigest?: string`, optional bounded `context?: { runId: string, requestedRunVersion: number, artifactSha256: string, pullRequestNumber: number, prHeadSha?: string, prBaseSha?: string, workspaceHeadSha?: string, workspaceBaseSha?: string }`), plus:
       - if `"applied"`: `{ runId, eventId, eventType, approvedAttempt, artifactSha256, completedDeliveryId }`;
       - if `"rejected"`: bounded `{ reasonCode, message }` (never credential material).
   - Unconditional parent-directory durability reconfirmation (`syncDurableDirectory(path.dirname(recordPath))`) under the held `approval-operation` lock before returning any existing `pending` or `final` record or after outcome-unknown write recovery (`DurableAtomicWriteOutcomeUnknownError` re-reads exact canonical record + reconfirms directory sync).
   - Request-identity conflict check on both `pending` and `final` records: a different request identity returns `{ kind: "conflict" }` without modifying the record. (Task 11 connects `GitHubAppAdapter.initialize()` preflight of `"approval-operation"` with `"preflight"`).

- [ ] **Step 1: Write failing tests in `test/github-b1-receipt-store.test.ts` and `test/github-journal.test.ts` (RED).** Cover `B1-12`, `B1-13`, `B1-14`, `B1-15`, `B1-19`:
  - Exact semantic key derivation `["github-approval-comment",1,repositoryId,commentId]` and `"approval-operation"` journal key validation (`"preflight"` and 64-hex pass; invalid strings rejected);
  - `pending` → `final` (`applied` / `rejected`) transitions including bounded observation/context fields;
  - `64 KiB` byte bound enforced before write and on read (`64 * 1024 + 1` fails closed);
  - Tampered/corrupt JSON, unknown fields, mismatched embedded `(repositoryId, commentId)` vs filename key, symlink path, or `already-satisfied` rejected fail-closed;
  - Immutable request identity conflict on both `pending` and `final` records leaves existing record byte-identical;
  - Fault-injected post-rename `syncDurableDirectory` failure on `pending` write, `final` write, and replay read: refuses to report/advance until `syncDurableDirectory` succeeds.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-receipt-store.test.ts test/github-journal.test.ts
```

- [ ] **Step 3: Implement `ClaimOperation`, `"approval-operation"` journal kind + key check, and `src/github/approval-receipt-store.ts`.**

- [ ] **Step 4: Run GREEN & typecheck.**

```bash
node --experimental-strip-types --test test/github-b1-receipt-store.test.ts test/github-journal.test.ts
npm run _typecheck
```

- [ ] **Step 5: Commit.**

```bash
git add src/lock-journal.ts src/github/journal.ts src/github/approval-receipt-store.ts \
  test/github-b1-receipt-store.test.ts test/github-journal.test.ts
git commit -m "feat(github): add 64 KiB semantic approval receipt store and approval-operation journal"
```

---

### Task 10: Narrow B1 live GitHub REST readers (same-repo PR, live comment, collaborator permission)

**Files:**
- Create: `src/github/approval-readers.ts`
- Create: `test/github-b1-readers.test.ts`

**Consumes:** `GitHubHttpClient` (`src/github/http.ts`), `parseOwnerRepo` (`src/github/adapter-identities.ts`), existing `pull-request-read` installation token (unchanged). Note: keep `src/github/pull-request.ts` (`readGitHubPullRequestSnapshot`) completely untouched so Phase A fork PR support stays intact.

**Produces:**
1. `readB1SameRepoPullRequestSnapshot(options)` (`GET https://api.github.com/repos/{owner}/{repo}/pulls/{pullRequestNumber}`):
   - Parses `state` (`open`/`closed`), `head.sha`, `head.ref`, `head.repo`, `base.sha`, `base.ref`, `base.repo.id`, `base.repo.full_name`.
   - Distinguishes proven fork/non-same-repo (`head.repo === null` OR valid positive safe integer `head.repo.id !== expectedRepositoryId` → returns `{ kind: "fork-or-non-same-repo", ... }` for definitive B1 rejection) and wrong `base.repo.id !== expectedRepositoryId` (`repository-identity-conflict`), while throwing retryable errors (leaving no final semantic receipt per Spec §6) when `head.repo` or `head.repo.id` is omitted/`undefined` or malformed (e.g., truncated response, non-object `head.repo`, or non-positive-safe-integer `head.repo.id`), or on HTTP `404`/429/5xx/malformed responses.
2. `readB1LiveIssueComment(options)` (`GET https://api.github.com/repos/{owner}/{repo}/issues/comments/{commentId}`):
   - Built deterministically from canonical `{ owner, repo, commentId }`; any `issue_url`/`html_url` returned in JSON is parsed/validated strictly as data (e.g. verifying PR/issue number in `issue_url` equals expected `pullRequestNumber` without ever fetching payload-provided URLs!).
   - Validates `id === commentId`, `user.id` (positive safe integer), `user.type`, `user.login`, `created_at`, `updated_at`, string `body`, and `commentBodyDigest`.
   - Strict `performed_via_github_app` handling (Spec §6.4):
     - Explicit `null` → `performedViaGitHubApp: false`
     - Plain object with positive safe integer `id` → `performedViaGitHubApp: true` (definitive App-attribution rejection)
     - Omitted (`undefined`) or malformed shape → throws retryable error (never defaulted to `null`!)
     - HTTP `404` / 429 / 5xx / timeout → throws retryable error (Spec §6.4 / §6 retryable classification).
3. `readB1CollaboratorPermission(options)` (`GET https://api.github.com/repos/{owner}/{repo}/collaborators/{encodeURIComponent(username)}/permission`):
   - Validates numeric `user.id` matches admitted actor user ID (catches reused logins!), and checks `permission === "write" || permission === "admin"` (ignoring `role_name` and `author_association`). `404` / 429 / 5xx / malformed response throws retryable error; `read`/`none` returns definitive insufficient-permission outcome.

- [ ] **Step 1: Write failing tests in `test/github-b1-readers.test.ts` (RED).** Cover `B1-05`, `B1-06`, `B1-08`, `B1-10`, `B1-18`:
  - Same-repo `head.repo.id === base.repo.id` vs proven fork `head.repo.id !== base.repo.id` (definitive rejection) and deleted-fork `head.repo: null` (definitive rejection), paired with retryable throws (no final rejection) for omitted `head.repo`, missing `head.repo.id`, or malformed `head.repo.id`;
  - Live comment `performed_via_github_app: null` vs App object `{ id: 99 }` (definitive) vs omitted `undefined` (throws retryable) vs malformed `{}` (throws retryable);
  - Live comment HTTP `404` throws retryable;
  - Live `issue_url` pointing to wrong PR/issue or non-matching `id` rejected;
  - Collaborator permission: `write`/`admin` pass, `read`/`none` rejected even when `role_name: "maintain"` or custom role text exists, `user.id` mismatch rejected, `404`/malformed throws retryable.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-readers.test.ts test/github-pull-request.test.ts
```

- [ ] **Step 3: Implement `src/github/approval-readers.ts`.**

- [ ] **Step 4: Run GREEN & typecheck.**

```bash
node --experimental-strip-types --test test/github-b1-readers.test.ts test/github-pull-request.test.ts
npm run _typecheck
```

- [ ] **Step 5: Commit.**

```bash
git add src/github/approval-readers.ts test/github-b1-readers.test.ts
git commit -m "feat(github): add narrow B1 REST readers for same-repo PR, comment provenance, and permission"
```

---

### Task 11: Ordered B1 protocol in `GitHubAppAdapter`, atomic ingress/CLI wiring, and comprehensive fault/barrier test suite

**Files:**
- Modify: `src/github/normalize.ts` (activate `issue_comment` routing to `normalizeApprovalCommentWebhook` in the same commit as adapter dispatch!)
- Modify: `src/github/adapter.ts`
- Modify: `src/cli-runner.ts` (wire runtime-free `commitRunApproval` callback in `githubAdapterForCommand`)
- Create: `test/github-b1-adapter.test.ts`
- Modify: `test/github-b1-normalize.test.ts` and `test/github-normalize.test.ts` (flip Task 7's assertion that `normalizeGitHubWebhook` still throws unsupported for `issue_comment`)
- Modify: `test/github-durable-ingress.test.ts` (add normal-entry-point HTTP webhook → durable inbox → worker settlement tests)
- Modify: `test/github-adapter.integration.test.ts` (if needed for any regression assertions; keep existing Phase A tests intact)

**Consumes:** `parseApprovalCommandCandidate` (`approval-command.ts`), `normalizeApprovalCommentWebhook` (`normalize.ts`), `ApprovalReceiptStore` (`approval-receipt-store.ts`), B1 REST readers (`approval-readers.ts`), `evaluateB1PolicyIntersection` (`config.ts`), runtime-free `commitRunApproval` (`src/orchestrator.ts`) via type-only `CommitApprovalInput` / `CommitApprovalResult` (`src/domain.ts`), `settleGitHubDispatchResult` (`dispatch-disposition.ts`), `RunStore.probeRunPresence` / `confirmRunDurability`, `withRunMutationFence`.

**Produces:**
1. Narrow runtime-free core seam on `GitHubAppAdapter`:
   - Add optional constructor callback `commitApproval?: (input: CommitApprovalInput, options?: { runTargetLease?: RunMutationLease }) => Promise<CommitApprovalResult>` on `GitHubAppAdapter` using type-only imports from `src/domain.ts` (never value-importing `src/orchestrator.ts` and never importing/constructing `Orchestrator` or `AgentRuntime`; if an unwired adapter receives an eligible remote approval reaching commit, fail closed with an explicit retryable error rather than constructing a runtime).
   - Wire `githubAdapterForCommand` (`src/cli-runner.ts:284-298`) with `commitApproval: (input, options) => commitRunApproval(store, input, options)` directly from `src/orchestrator.ts`, invoking zero runtime factory calls (`createRuntime` is not called on `github-webhook`!).
2. Listener initialization (`GitHubAppAdapter.initialize()`): initializes `"approval-operation"` journal via `withGitHubJournal(this.root, "approval-operation", "preflight", async () => undefined)` and receipt directory; `initializeManualPublisher()` does **not** touch `approval-operation` or `delivery` journals.
3. Production ingress + `GitHubAppAdapter.dispatch()` routing (atomic activation in the same commit):
   - Activate `input.eventName === "issue_comment"` → `normalizeApprovalCommentWebhook(input)` in `normalizeGitHubWebhook()` (`src/github/normalize.ts`) so candidates enter the durable inbox only once dispatch handles them.
   - Route `event.type === "issue_comment.pr_approval_candidate"` in `GitHubAppAdapter.dispatch()` to `handleApprovalCommentEvent(event, app)` **before** the ordinary Phase A early exits (`!push && !pull_request.*` and mutable repository allowlist/ID checks at `src/github/adapter.ts:825-848`) so disabled flags, mismatched prefixes, non-allowlisted repos, or ineligible actors still reach the semantic receipt store under Spec §8!
   - Also verify in `handleWebhook()` that duplicate `200` / `202` acknowledgements and `retry-exhausted` → `queued` redeliveries go through inbox directory-sync reconfirmation (`src/github/delivery-inbox.ts:478`).
4. Exact `handleApprovalCommentEvent` protocol (Spec §§6–8):
   - **Step 1 (`approval-operation` lock):** Load semantic receipt.
     - If `final`: on mismatched `requestIdentityDigest`, leave semantic receipt untouched and return B1 conflict disposition `{ kind: "approval-settled", outcome: "approval-conflict", semanticKey, reasonCode: "request-identity-conflict" }` (which persists `completionOutcome` in the inbox completion tombstone and emits `GITHUB_WEBHOOK_APPROVAL_CONFLICT` post-`complete()`). On identical identity, reconfirm `approval-comments/` dir sync; if `applied`, verify referenced run exists and is readable, load run and verify exact matching `APPROVE_*` receipt, call `store.confirmRunDurability(runId)` under run target fence (throw retryable if missing/corrupt/contradictory!), then return `{ kind: "approval-settled", outcome: "approval-applied", semanticKey, eventId }`; if `rejected`, return `{ kind: "approval-settled", outcome: "approval-rejected", semanticKey, reasonCode }`.
     - If `pending`: on mismatched `requestIdentityDigest`, leave semantic receipt untouched and return `{ kind: "approval-settled", outcome: "approval-conflict", semanticKey, reasonCode: "request-identity-conflict" }`; on identical identity, reconfirm `approval-comments/` dir sync and continue at Step 3 without rewriting `pending`.
   - **Step 2:** Persist `pending` receipt durably (reconfirming dir sync if `DurableAtomicWriteOutcomeUnknownError`).
   - **Step 3 (No-fence run presence probe + recovery-only run-receipt check):**
     - Call `await this.store.probeRunPresence(runId)`:
       - `"absent"` → finalize `rejected` (`no-such-run`) in `approval-comments/<key>.json` and return `{ kind: "approval-settled", outcome: "approval-rejected", semanticKey, reasonCode: "no-such-run" }`, without incrementing Phase A's `permanentRepositoryDropsSinceStart` counter.
       - `"unsettled"` → throw retryable error (never finalize `no-such-run`).
       - `"present"` → acquire run target fence (`withRunTargetMutationFence`) strictly for historical receipt check: scan `run.events` for an `APPROVE_*` receipt whose `semanticKey` and `requestIdentityDigest` match this operation. If found, call `store.confirmRunDurability(runId)`, **release the run target fence**, settle `final` receipt as `applied`, and return `{ kind: "approval-settled", outcome: "approval-applied", semanticKey, eventId }`! Otherwise **release the recovery-only run fence** before acquiring full ordered application fences.
   - **Step 4 (Pre-GitHub static rejections, repository reconciliation, then post-ownership live GitHub reads & commit — `B1-07`):**
     - Check static ingress actor rejections (`Bot`/non-`User` account, `senderUserId !== commentAuthorUserId`, `performedViaGitHubApp === true`), initial listener config enablement (`enabled && readOnlyChecks && allowedRepositoryIds.includes(repositoryId) && approvalComments?.enabled`), command prefix match, and initial listener `allowedActorIds`. Note: if policy is disabled, prefix mismatches, repo is non-allowlisted, or static webhook actor is ineligible, finalize a definitive rejection **without** minting GitHub tokens or creating associations.
     - Reconcile canonical repository under `withRepositoryIdentityFence(repositoryId, ...)` (released before PR/comment/run work; if `reconcileCanonicalRepository` returns `absent` — proven installation access loss — finalize a definitive rejection without granting approval).
     - Acquire ordered ownership fences: `withPublicationFence(repositoryId, pullRequestNumber)` → `withAssociationIdentityFence(repositoryId, pullRequestNumber)` → `withRunMutationFence(authoritativeLocation.repositoryPath, runId, "target", lease => ...)`:
       - **Inside those ownership fences (and strictly outside any `this.associations.withTransaction`, which must never wrap network requests per Spec §7):**
         1. Invoke optional post-ownership barrier hook (for `B1-07` tests behind ownership fences), re-read effective in-memory listener config via `this.githubApp()` (reads injected `this.config.githubApp`, consistent with Spec §4 no hot-reload; `B1-07` listener-config change tests mutate that injected config object while blocked at the barrier), read non-transactional association index snapshot (`findStable` / `findLegacy`), and reload authoritative `RunRecord` (`this.store.load(runId)`). Verify active non-suspended matching tuple, `!authoritative.supersededBy`, `authoritative.version === expectedRunVersion`, exact waiting gate, `run.config.policy.useIsolatedWorktree === true` (if `false` → return definitive `unsupported-workspace-mode`; if `true` and checkpointed worktree missing/damaged → throw retryable unresolved!), and non-actor Spec §4 dual-config intersection before making API calls when already ineligible.
         2. Mint `pull-request-read` token (scoped to `repositoryId`) and perform the **decisive fresh live GitHub reads** (`readB1SameRepoPullRequestSnapshot`, `readB1LiveIssueComment`, `readB1CollaboratorPermission`) — strictly post-ownership so revocation, PR movement, comment edit, installation removal, or listener config updates occurring while waiting for ownership fences govern the transition (`B1-07`)!
         3. Re-validate live PR `head.repo.id === repositoryId`, `base.repo.id === repositoryId`, `state === "open"`, head/base/branch alignment, live comment body digest / timestamps / PR number / explicit `performed_via_github_app === null` / matching author ID, live collaborator `user.id` + `write`/`admin` permission, and full listener+run config intersection including `actorUserId` (Spec §4).
         4. Call `this.commitApproval(request, { runTargetLease: lease })` (passing `lease` avoids recursive fence acquisition on `authoritative.repositoryPath`!).
     - Release application fences (`run target`, `association-identity`, `publication`).
     - On `applied` / `already-applied`: write `final` `applied` receipt inside the still-held outermost `approval-operation` lock (recording `performedViaGitHubAppChecked`, `observedPermission`, `policyObservationDigest`, and PR/workspace head/base context; never compensating a committed run event if receipt write fails!), and return `{ kind: "approval-settled", outcome: "approval-applied", semanticKey, eventId }`.
     - On definitive rejection from post-ownership checks or `commitApproval` (e.g., `stale-run-version`, `wrong-state`, `artifact-digest-mismatch`, `stale-context`, `run-superseded`, `unsupported-workspace-mode`, `insufficient-permission`, `comment-body-mismatch`): finalize `final` `rejected` receipt with bounded `reasonCode` and return `{ kind: "approval-settled", outcome: "approval-rejected", semanticKey, reasonCode }`.
     - Notice **lock order check**: `handleApprovalCommentEvent` holds `approval-operation` outermost while acquiring `repository-identity` (then releasing), then `publication` → `association-identity` → `run target`. Zero network requests hold `associations.withTransaction`. After `handleApprovalCommentEvent` and `dispatch()` return, `settleGitHubDispatchResult` calls `this.inbox.complete(deliveryId, leaseId, nowMs, { completionOutcome })` which acquires `delivery` — **strictly after** all application locks including `approval-operation` are released — and only then emits bounded sanitized `GITHUB_WEBHOOK_APPROVAL_*` diagnostics! Zero lock inversion!
5. Add deterministic test barrier hooks (optional constructor hooks on `GitHubAppAdapter` for behind-ownership-fence mutation tests, with explicit deadlock deadlines in tests).

- [ ] **Step 1: Write comprehensive failing tests in `test/github-b1-adapter.test.ts`, `test/github-b1-normalize.test.ts`, `test/github-normalize.test.ts`, and `test/github-durable-ingress.test.ts` (RED).** Cover `B1-01` through `B1-21` and `B1-23`:
  - `B1-01`: invalid listener/run opt-in combinations, historical run without `approvalComments`, mismatched prefix, replay after config enable returns original final rejection;
  - `B1-02`: full end-to-end HTTP webhook → durable inbox → worker → `APPROVE_BRAINSTORM` & `APPROVE_DESIGN` commit → `maswe run` continuation using approved artifact (asserting `githubAdapterForCommand` / listener path constructs zero `AgentRuntime` and makes zero runtime calls!);
  - `B1-03`, `B1-04`, `B1-05`: flip Task 7's assertion so `normalizeGitHubWebhook` accepts `issue_comment.pr_approval_candidate`, keeps non-candidate `200`, rejects malformed `400`, settles Bot/`performed_via_github_app`/sender mismatch as definitive rejection, keeps missing live `performed_via_github_app` retryable, and rejects contradictory webhook vs REST attribution;
  - `B1-06`, `B1-07`: base `write`/`admin` vs `read`/`none`/triage/`role_name`, independent `allowedActorIds`, behind-ownership-fence barrier (`publication` / `run target`) asserting **zero `APPROVE_*` events** in every mutation case — actor permission revocation (`read`/`none`), comment edit, or effective listener config disablement (mutating the injected config object) settles definitive rejection immediately, whereas a post-fence installation-scope change returning HTTP `404` / token failure leaves the operation `pending`/retryable per Spec §6 until a subsequent retry's `reconcileCanonicalRepository` proves installation access is `absent` and settles definitive rejection; run snapshot immutability tested separately;
  - `B1-08`: wrong repo/install/PR/run, missing/suspended/legacy/fork association, `useIsolatedWorktree: false` (`unsupported-workspace-mode`) vs missing/damaged managed worktree (unresolved), absent run dir (`no-such-run`) vs missing `.maswe/runs` or missing `run.json` (unsettled);
  - `B1-09`: PR head/base/branch movement, base-only retarget + draft→`ready_for_review` refresh + delayed event preserving `snapshot.baseSha`, `workspace.baseSha` vs `run.github.baseSha` independence, version bump invalidation;
  - `B1-10`: comment edit (changed body with **unchanged timestamp**) rejected definitively; comment `404` retried under finite B1 policy;
  - `B1-11`: stale/replaced/corrupt/BOM/unavailable artifact handling;
  - `B1-12`, `B1-13`, `B1-14`: same-delivery duplicate (`200`/`202`), synthetic distinct-delivery replay of `applied` & `rejected` after later privilege/state change, conflicting request identity under same `(repositoryId, commentId)` (semantic receipt stays byte-identical while inbox completion tombstone records `approval-conflict`);
  - `B1-15`: fault injection at every `pending`/`run`/`final`/`inbox` boundary + replay after permission revocation and terminal worktree cleanup;
  - `B1-16`, `B1-17`: competing remote comments & local CLI vs remote race, concurrent cancel/supersede/association/artifact mutation behind deterministic barriers with deadlock timeouts;
  - `B1-18`, `B1-19`: 5-min backoff, 1-hr exhaustion, exact redelivery reset, corrupt/oversized >64 KiB receipt, missing/contradictory run receipt;
  - `B1-20`: normal-entry-point HTTP webhook → worker settlement emits bounded redacted `GITHUB_WEBHOOK_APPROVAL_APPLIED`, `GITHUB_WEBHOOK_APPROVAL_REJECTED`, and `GITHUB_WEBHOOK_APPROVAL_CONFLICT` diagnostics (with stable correlation IDs, no tokens/prose), and HTTP client spy asserts **zero GitHub write requests** (`POST`/`PATCH`/`PUT`/`DELETE` replies/reactions/labels forbidden; only token mint + read-only `GET`s);
  - `B1-21`: deterministic barrier overlapping webhook worker receipt settlement with read-only `designer` execution in an isolated managed worktree (passes!) vs `operator-checkout` remote rejection + read-only `.maswe/github/` boundary test.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-adapter.test.ts test/github-b1-normalize.test.ts test/github-normalize.test.ts test/github-durable-ingress.test.ts
```

- [ ] **Step 3: Activate `issue_comment` ingress in `src/github/normalize.ts`, implement `handleApprovalCommentEvent`, `commitApproval` option, and `"approval-operation"` preflight in `src/github/adapter.ts`, and wire `commitRunApproval` in `src/cli-runner.ts`.** Keep helper functions clean, small, and single-purpose.

- [ ] **Step 4: Run GREEN & full check.**

```bash
node --experimental-strip-types --test test/github-b1-adapter.test.ts test/github-b1-normalize.test.ts test/github-normalize.test.ts test/github-durable-ingress.test.ts test/github-adapter.integration.test.ts test/github-concurrency.test.ts test/github-authoritative-state.test.ts
npm run check && npm run pack:dry && git diff --check
```

- [ ] **Step 5: Commit.**

```bash
git add src/github/normalize.ts src/github/adapter.ts src/cli-runner.ts \
  test/github-b1-adapter.test.ts test/github-b1-normalize.test.ts test/github-normalize.test.ts \
  test/github-durable-ingress.test.ts test/github-adapter.integration.test.ts
git commit -m "feat(github): implement B1 ordered approval-comment protocol, ingress wiring, and barrier suite"
```

---

### Task 12: `maswe status` decision projection, CLI diagnostics, and operator documentation

**Files:**
- Modify: `src/run-rendering.ts`
- Modify: `src/cli-runner.ts`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/GITHUB_APP.md`
- Modify: `docs/OPERATIONS.md`
- Modify: `docs/SECURITY.md`
- Create: `test/github-b1-rendering.test.ts`

**Consumes:** `renderRun` (`src/run-rendering.ts`), `cli-runner.ts` (`status` command + `emitGitHubDiagnostic`), verified raw-byte `FileRunStore.readArtifact`.

**Produces:**
1. Advisory B1 decision view in `src/run-rendering.ts` (and wired into `maswe status` for human text / optional advisory projection without mutating persisted `RunRecord`):
   - Renders the exact Spec §9 decision block **only** when all preconditions hold:
     - `run.state === "WAITING_FOR_BRAINSTORM_APPROVAL"` or `"WAITING_FOR_DESIGN_APPROVAL"`
     - `run.config.policy.useIsolatedWorktree === true` and `run.workspace?.worktreePath` is present
     - `run.github` is present, non-suspended, and carries `repositoryId`
     - `run.config.githubApp?.enabled === true`, `readOnlyChecks === true`, `allowedRepositoryIds.includes(run.github.repositoryId)`, and `approvalComments?.enabled === true`
     - Current artifact (`02-brainstorm.md` or `03-specification-and-design.md`) is verified on read (`readArtifact` raw-byte digest verified against `ArtifactReference.sha256`!)
   - Suppresses the remote `/maswe approve ...` action for `useIsolatedWorktree === false` (`operator-checkout`), unassociated runs, disabled B1 config, suspended associations, or damaged/unverified artifacts; also renders recorded `APPROVE_*` remote approval receipt summary when present without misreporting implementation/verification success (always notes *"approval recorded; continue with `maswe run <run-id>`"* or *"After acceptance: <nextState>; continue with `maswe run <run-id>`"*).
   - Preserves `#48` boundary (never fabricates retry eligibility from a terminal-state label).
2. `emitGitHubDiagnostic` verification & CLI formatting in `src/cli-runner.ts`: bounded redacted rendering for `GITHUB_WEBHOOK_RETRY_EXHAUSTED`, `GITHUB_WEBHOOK_APPROVAL_APPLIED`, `GITHUB_WEBHOOK_APPROVAL_REJECTED`, and `GITHUB_WEBHOOK_APPROVAL_CONFLICT` (stable correlation IDs such as `delivery`, `event`, `semanticKey`, `reasonCode`, `runId`, `attempt`, zero raw tokens/comment prose).
3. Documentation synchronization across `docs/ARCHITECTURE.md`, `docs/GITHUB_APP.md`, `docs/OPERATIONS.md`, and `docs/SECURITY.md`:
   - `docs/ARCHITECTURE.md`: `.maswe/github/journals/approval-operation/` ownership journal layout, `.maswe/github/approval-comments/<key>.json` semantic receipts, `commitRunApproval` core boundary, and lock ordering;
   - B1 operational prerequisites (`Issues: read` App subscription, `githubApp.approvalComments`, dual-config intersection, isolated managed worktree only, pilot operating restriction against concurrent `operator-checkout` runs);
   - Seeded same-repo PR setup & draft→`ready_for_review` base-refresh runbook;
   - Storage monitoring, B1 ingress pause headroom threshold guidance, and safe B1 disable/pause instructions preserving existing inbox/receipt state and recovery capability;
   - Fail-closed 60 s lock-acquisition timeout behavior in `docs/OPERATIONS.md` if concurrent local `maswe` commands contend with slow GitHub API reads while B1 holds the run target fence (`retry`/`run`/`cancel` retry safely once released);
   - Bounded 5-min backoff / 1-hour `retryDeadlineAt` / `retry-exhausted` exact-redelivery recovery and non-downgrade warning.

- [ ] **Step 1: Write failing tests in `test/github-b1-rendering.test.ts` (RED).** Cover `B1-20` and `B1-21`:
  - Renders exact Spec §9 command block (configured `commandPrefix`, gate, `run.id`, `run.version`, verified raw-byte `sha256`, `maswe run <run-id>` continuation) only when all preconditions pass;
  - Suppresses remote command when `useIsolatedWorktree === false`, association is missing/suspended/legacy, `approvalComments.enabled !== true`, or artifact fails raw-byte verification;
  - Renders recorded approval receipt without claiming build/verify completion;
  - Renders `GITHUB_WEBHOOK_RETRY_EXHAUSTED`, `GITHUB_WEBHOOK_APPROVAL_APPLIED`, `GITHUB_WEBHOOK_APPROVAL_REJECTED`, and `GITHUB_WEBHOOK_APPROVAL_CONFLICT` safely with redaction, stable correlation IDs, and zero raw tokens/comment bodies.

- [ ] **Step 2: Run RED.**

```bash
node --experimental-strip-types --test test/github-b1-rendering.test.ts
```

- [ ] **Step 3: Implement `src/run-rendering.ts`, `src/cli-runner.ts` rendering refinements, and sync `docs/ARCHITECTURE.md`, `docs/GITHUB_APP.md`, `docs/OPERATIONS.md`, `docs/SECURITY.md`.**

- [ ] **Step 4: Run GREEN & full check.**

```bash
node --experimental-strip-types --test test/github-b1-rendering.test.ts
npm run check && npm run pack:dry && git diff --check
```

- [ ] **Step 5: Simplify PR 3 (`Refs #3`), run dual-Node check (Task 13 Steps 3–4), and open PR 3 (or merge Slice 3 after exact-head CI & independent review).**

```bash
git add src/run-rendering.ts src/cli-runner.ts docs/ARCHITECTURE.md docs/GITHUB_APP.md docs/OPERATIONS.md docs/SECURITY.md test/github-b1-rendering.test.ts
git commit -m "feat(cli,docs): render B1 approval decision status and update architecture and operator docs"
```

---

## Slice 4 — Live Qualification, Seeded Pilot, and Dual-Node Release Gate

### Task 13: Full `B1-22` + `B1-24` live pilot verification, exact-head dual-Node validation, and documentation completion

**Files:**
- Modify only for defects uncovered during live qualification or independent review (no unapproved feature expansion).
- Update `docs/ROADMAP.md` and `docs/GITHUB_APP.md` status from *"implementation planned"* to *"implemented"* only after exact-head CI, dual-Node checks, `B1-22`, and `B1-24` pass.
- GitHub Issue #3 progress update (`Refs #3`; leave `#3` **open** for B2 → B3 → B4).

- [ ] **Step 1: Full `B1-22` live GitHub App verification against built B1 code.** Execute the built `maswe github-webhook` listener against the test GitHub App installation and verify end-to-end:
  - Real `Issues: read` subscription + `issue_comment.created` webhook payload accepted;
  - Ordinary user comment (`performed_via_github_app: null`) verified on both webhook and live `pull-request-read` REST read;
  - App user-to-server comment (`performed_via_github_app !== null`) definitively rejected in semantic receipt store;
  - Collaborator permission check with narrowed `pull-request-read` token;
  - Deleted comment (`404`) retries within B1 deadline vs revoked repository access.

- [ ] **Step 2: Execute `B1-24` live seeded same-repository PR pilot.**
  1. Start an isolated managed-worktree run (`useIsolatedWorktree: true`, `githubApp.approvalComments.enabled: true`) from a clean local feature commit already divergent from the intended PR base; confirm bootstrap creates `maswe/<run-id>` at that commit.
  2. Push `maswe/<run-id>` without moving the managed worktree `HEAD`, open a same-repository PR against the target base, and verify Phase A association (`draft` → `ready_for_review` base refresh if needed).
  3. Inspect `maswe status <run-id>`, copy the rendered `/maswe approve brainstorm <run-id> <version> <sha256>` command, and post it on the PR conversation.
  4. Confirm `WAITING_FOR_BRAINSTORM_APPROVAL` → `DESIGNING` (`APPROVE_BRAINSTORM` with typed receipt) and zero runtime execution during the webhook callback.
  5. Run `maswe run <run-id>` to generate `03-specification-and-design.md` (`DESIGNING` → `WAITING_FOR_DESIGN_APPROVAL` via `DESIGN_COMPLETED`), inspect `maswe status <run-id>` to capture the waiting-state `version` and `sha256`, post `/maswe approve design <run-id> <version> <sha256>`, confirm `WAITING_FOR_DESIGN_APPROVAL` → `BUILDING`, and continue via `maswe run <run-id>`.
  6. Archive sanitized/redacted pilot evidence (never commit tokens or private payload secrets).

- [ ] **Step 3: Exact Node `24.18.0` canonical validation from clean dev dependencies.**

```bash
nvm use 24.18.0
command -v node && node --version && node -p 'process.execPath' && npm --version
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run check
npm run pack:dry
git diff --check
```

Expected: `v24.18.0`; all commands exit `0`.

- [ ] **Step 4: Exact Node `22.22.2` compatibility validation.**

```bash
nvm use 22.22.2
command -v node && node --version && node -p 'process.execPath' && npm --version
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run check
npm run pack:dry
git diff --check
```

Expected: `v22.22.2`; all commands exit `0`.

- [ ] **Step 5: Re-run the complete focused B1 + Phase A regression suite on both Node baselines.**

```bash
node --experimental-strip-types --test \
  test/github-b1-config.test.ts \
  test/github-b1-artifact-durability.test.ts \
  test/github-b1-inbox-durability-retry.test.ts \
  test/github-b1-core-approval.test.ts \
  test/github-b1-normalize.test.ts \
  test/github-b1-receipt-store.test.ts \
  test/github-b1-readers.test.ts \
  test/github-b1-adapter.test.ts \
  test/github-b1-rendering.test.ts \
  test/config.test.ts \
  test/schema.test.ts \
  test/orchestrator.test.ts \
  test/github-durable-ingress.test.ts \
  test/github-adapter.integration.test.ts \
  test/issue28-github-reconciliation.test.ts
```

- [ ] **Step 6: Builder simplification gate, exact-head CI, independent review, and governed merge.**
  - Inspect changed files and directly affected collaborators for any safe local simplification; re-verify after any edit.
  - Ensure all PRs use `Refs #3` only (no `close/fix/resolve #3`).
  - Confirm `canonical-node-24-18-0`, `node-22-22-2-compat`, and `unsupported-node-25-negative` CI pass on the exact final head.
  - Obtain independent exact-head review, resolve all review threads, revalidate `main` post-merge, and update Issue #3 (`Refs #3`) with B1 completion evidence while keeping `#3` open for **B2 (branch/PR publication)** → **B3** → **B4**.

---

## B1 Acceptance-Matrix Traceability (`B1-01`–`B1-24`)

| Spec Row | Scenario Summary | Slice / Task | Primary Verification Target |
|---|---|---|---|
| `B1-01` | Invalid opt-in config, historical disabled config, mismatched prefix, single-side opt-in | Slice 3 / Tasks 6, 11 | `test/github-b1-config.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-02` | Valid created comment for `brainstorm` & `design`, zero runtime in webhook, `maswe run` continuation | Slice 2 / Tasks 4–5, Slice 3 / Task 11 | `test/github-b1-core-approval.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-03` | Non-PR issue comment, label, reaction, review comment, edit/delete, prose/quoted/fenced/multiple commands | Slice 3 / Tasks 7, 11 | `test/github-b1-normalize.test.ts`, `test/github-durable-ingress.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-04` | Invalid ID/digest/prefix/encoding/size, tampered raw bytes, missing/malformed `performed_via_github_app`, closed fields | Slice 2 / Task 4, Slice 3 / Tasks 7, 11 | `test/github-b1-normalize.test.ts`, `test/github-durable-ingress.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-05` | Bot/placeholder, App user-token attribution, sender-author mismatch, reused login, missing/malformed live `performed_via_github_app` | Slice 3 / Tasks 7, 10, 11 | `test/github-b1-normalize.test.ts`, `test/github-b1-readers.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-06` | Base permissions `read`/`none`/triage vs `write`/`admin`/maintain, custom `role_name`, independent `allowedActorIds` | Slice 3 / Tasks 6, 10, 11 | `test/github-b1-config.test.ts`, `test/github-b1-readers.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-07` | Permission, installation scope, or listener config change behind ownership barrier; immutable run snapshot | Slice 3 / Tasks 6, 11 | `test/github-b1-adapter.test.ts` |
| `B1-08` | Wrong repo/install/PR/run; missing/suspended/legacy/fork; `useIsolatedWorktree: false` vs damaged worktree; `probeRunPresence` | Slice 1 / Task 2, Slice 3 / Tasks 10, 11 | `test/github-b1-artifact-durability.test.ts`, `test/github-b1-readers.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-09` | PR head/base/branch drift, `snapshot.baseSha` prerequisite, draft→`ready_for_review` refresh, delayed old-base event, distinct `workspace.baseSha` | Slice 1 / Task 1, Slice 3 / Task 11 | `test/issue28-github-reconciliation.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-10` | Live re-observation: body edit with unchanged timestamp vs comment deletion (`404`) retryable | Slice 3 / Tasks 10, 11 | `test/github-b1-readers.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-11` | Stale artifact ref, byte-identical replacement behind barrier, BOM UTF-8, lossy byte corruption, invalid UTF-8, I/O error, symlink | Slice 1 / Task 2, Slice 2 / Task 5, Slice 3 / Task 11 | `test/github-b1-artifact-durability.test.ts`, `test/github-b1-core-approval.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-12` | Same `X-GitHub-Delivery` duplicate (`200`/`202`) & synthetic distinct-delivery semantic replay | Slice 3 / Tasks 9, 11 | `test/github-b1-receipt-store.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-13` | Final rejection followed by later valid state/permission under new delivery ID | Slice 3 / Tasks 9, 11 | `test/github-b1-receipt-store.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-14` | Distinct request identity under existing `(repositoryId, commentId)` key | Slice 3 / Tasks 8, 9, 11 | `test/github-b1-receipt-store.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-15` | Post-rename `syncDurableDirectory` fault injection across run, receipt, and inbox boundaries + replay after revocation/cleanup | Slice 1 / Tasks 2–3, Slice 2 / Task 5, Slice 3 / Tasks 9, 11 | `test/github-b1-artifact-durability.test.ts`, `test/github-b1-inbox-durability-retry.test.ts`, `test/github-b1-core-approval.test.ts`, `test/github-b1-receipt-store.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-16` | Competing remote comments and local CLI vs remote approval race under deterministic barriers | Slice 2 / Task 5, Slice 3 / Task 11 | `test/github-b1-core-approval.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-17` | Concurrent cancel, supersession, association/artifact mutation, and non-recursive run-lease guard | Slice 2 / Task 5, Slice 3 / Task 11 | `test/github-b1-core-approval.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-18` | Rate limit, timeout, comment `404`, malformed API, 5-min backoff, 1-hr `retryDeadlineAt`, `retry-exhausted`, exact redelivery reset, Phase A preserved | Slice 3 / Tasks 8, 10, 11 | `test/github-b1-inbox-durability-retry.test.ts`, `test/github-b1-readers.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-19` | Tampered/corrupt/oversized (>64 KiB) receipt, missing/contradictory run receipt, damaged run namespace | Slice 2 / Task 4, Slice 3 / Tasks 9, 11 | `test/github-b1-core-approval.test.ts`, `test/github-b1-receipt-store.test.ts`, `test/github-b1-adapter.test.ts` |
| `B1-20` | `maswe status` command projection & suppression + bounded redacted completion/rejection/conflict diagnostics + zero GitHub write calls | Slice 3 / Tasks 8, 11, 12 | `test/github-b1-rendering.test.ts`, `test/github-b1-adapter.test.ts`, `test/github-webhook-worker.test.ts` |
| `B1-21` | Local `maswe approve` CLI, `maswe run`, auto-approval gates, worker overlap with read-only `designer` in managed worktree vs `operator-checkout` | Slice 2 / Task 5, Slice 3 / Tasks 11, 12 | `test/github-b1-core-approval.test.ts`, `test/github-b1-adapter.test.ts`, `test/github-b1-rendering.test.ts` |
| `B1-22` | **Live GitHub App qualification** (`Issues: read`, `performed_via_github_app`, narrowed token REST reads, `404` vs revocation, `ready_for_review` `base.sha`) | Slice 0 / Task 0, Slice 4 / Task 13 | Live GitHub App qualification run |
| `B1-23` | Phase A and broader workflow regressions (including shared `complete()` durability reconfirmation and Phase A fork support) | Slice 1 / Tasks 1–3, Slice 3 / Tasks 8, 11, 12 | Full `npm run check` across existing suites |
| `B1-24` | **Live seeded same-repository pilot** (divergent commit → `maswe/<run-id>` push → Phase A assoc → brainstorm/design remote approvals → `maswe run`) | Slice 4 / Task 13 | Live pilot execution evidence |

---

## Plan Self-Review Checklist

- [ ] Every section of the owner-approved B1 spec (`§§1–12`) maps to concrete tasks above without inventing unapproved workflow states, outboxes, schedulers, or GitHub reply/label capabilities (including mandatory source-conditional `workspaceContext` and `githubContext` on `github-pr-comment` receipts, and zero GitHub write assertions for `B1-20`).
- [ ] All 24 rows (`B1-01`–`B1-24`) map to explicit tasks and verification targets (including `B1-20` completion/rejection/conflict diagnostics across Tasks 8, 11, and 12).
- [ ] Upfront `B1-22` live qualification probe gates Slice 3 before GitHub-payload/token-dependent code is finalized.
- [ ] Shared-behavior prerequisites (`snapshot.baseSha`, raw-byte `readArtifact` + `RunStore` probes, shared `GitHubDeliveryInbox` durability sync) land cleanly in serialized Slice 1 PRs (`PR 1A` → `PR 1B`; `PR 1C` independent) ahead of B1 feature PRs, and PR 2 states its PR 1B dependency.
- [ ] Every task leaves `npm run _typecheck` passing across the entire repo: all 14 compiler-required `RunStore` doubles updated in Task 2 (`PR 1B`), `ClaimOperation` / `GitHubJournalKind` updated in Task 9, runtime-free `commitRunApproval` wired into `githubAdapterForCommand` (`src/cli-runner.ts`) without `AgentRuntime`, and production `issue_comment` ingress activation deferred from Task 7 to Task 11 so no intermediate commit silently completes signed approval commands.
- [ ] No nested `delivery` journal acquisition inside `"inbox-startup"` in Task 3.
- [ ] Exact lock ordering preserved (`approval-operation` → `repository-identity` released → `publication` → `association-identity` → `run target`; post-ownership live GitHub reads strictly inside ownership fences and outside any global `associations.withTransaction`; `delivery` acquired strictly after application locks release), and `commitRunApproval` / `Orchestrator.commitApproval` reuses `RunMutationLease` on `authoritative.repositoryPath` without recursive claim.
- [ ] `Refs #3` hygiene enforced on every PR so Issue #3 stays open until Phase B finishes.
