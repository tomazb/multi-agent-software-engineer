# Artifact contracts

Artifacts are the durable handoff protocol between roles. A later API or database may change storage, but these meanings should remain stable. MH-00 additionally defines a **planned** harness-attempt/evidence vocabulary below; that future execution evidence is distinct from role handoff artifacts and does not change the current schema-version-1 persistence contract.

## General rules

- Every artifact is UTF-8 Markdown in v0.1+.
- The store records logical name, attempt number, repository-relative path, creation timestamp, and SHA-256 digest.
- Retries write attempt-scoped immutable files (`*.attempt-<n>.md`) and keep a latest logical pointer by name.
- Digests are recomputed over the stored bytes and compared on every read; mismatches fail closed.
- A stored reference names exactly one portable direct child of
  `.maswe/runs/<run-id>/artifacts/`. Its physical leaf is ASCII `[A-Za-z0-9._-]+`, neither `.` nor
  `..`, does not end in `.`, and has no Windows reserved device stem, including a stem before an
  extension or an `¹`/`²`/`³` device-number variant. The writer preserves lowercase portable
  generated leaves and uses an injective hexadecimal escape namespace for all other generated
  leaves, including names already shaped like that namespace. This keeps distinct logical names
  distinct on case-insensitive filesystems. Publication rejects any physical path owned by another
  logical artifact and any unexpected existing target instead of overwriting it. Existing
  schema-version-1 physical names remain valid. Absolute paths, nested paths, separator tricks,
  and other non-portable physical filenames are rejected; historical `\\` separators are
  normalized to `/` before validation.
- Artifact publication redacts content first, then measures the exact UTF-8 bytes that would be
  stored. Post-redaction content above the shared 1 MiB authoritative-file bound is rejected before
  artifact-file or run-record publication; content at exactly 1 MiB is allowed. Artifact reads use
  the same 1 MiB bound, so an artifact accepted by the writer cannot later be rejected solely for
  exceeding it. Reads still require every namespace ancestor to be an ordinary directory, require
  an ordinary final file opened with no-follow support, recheck the namespace after the bounded
  read, then recompute the SHA-256 digest over the raw stored bytes and compare it with the recorded
  one. Only then are the bytes decoded, as strict UTF-8 that keeps a leading byte order mark; invalid
  UTF-8 fails closed instead of decoding to replacement characters. This independent read-side check
  protects against tampering, historical malformed data, filesystem replacement, and bypassed
  writers. Lack of no-follow support fails closed. The trusted-local-user boundary does not claim
  to prevent every concurrent same-user ancestor-replacement race between filesystem operations.
- Artifact-file publication precedes its run-record reference. Modeled outcomes:
  - Determinate artifact write failure leaves no published artifact; ordinary retry may start again.
  - Artifact outcome-unknown (rename observed, directory durability unconfirmed) is reconciled only
    within the same invocation: bounded no-follow verification of the exact expected bytes and
    digest, then a second directory sync. Successful reconfirmation continues to run-record
    publication. Failed reconfirmation after verified same-invocation ownership durably removes the
    artifact when possible so retry can start cleanly. Mismatched or unverifiable targets are not
    adopted, overwritten, or blindly deleted. Cross-process recovery of an orphaned matching file
    without durable publication intent is outside this contract.
  - Determinate run-record write failure removes the just-published ordinary artifact and syncs the
    artifact directory before returning the original error.
  - Run-record outcome-unknown retains the artifact and reconciles an exact matching canonical
    record; it never triggers determinate cleanup.
- Agents must not rely on prior chat messages that are absent from the supplied prompt.
- Model output cannot authorize a transition unless the orchestrator recognizes the required terminal marker after structured response decoding: exactly one bare marker token on the final logical line of the authoritative assistant text (no backticks, quotes, earlier mentions, duplicates, or conflicting markers).
- For Cursor CLI `json` / `stream-json` modes, marker validation runs only on the decoded authoritative `result` string. Transport JSON quoting is not treated as embedded model content. Malformed envelopes, unsupported shapes, and missing `result` fields fail closed before marker validation.
- Operator-visible marker diagnostics distinguish quoted examples, embedded tokens, duplicates, conflicts, non-final markers, and content after a marker, without echoing the full model output.
- Common secrets are redacted before persistence. Successful model output follows the artifact
  redaction contract; its URI-authority scanner advances once forwards without rescanning prior
  content. Failure diagnostics additionally follow the bounded failure contract below.
- JSON schemas live under `schemas/` for configuration and run records.
- Persisted `run.config.roles.*.model` values are exact executable catalogue selectors after
  `start`. Before execution, a catalogue-capable runtime resolves a case-insensitive exact selector
  to the trusted catalogue entry's canonical spelling, without family/provider/effort
  substitution. That canonical value drives the request and identity comparison; runtime metadata
  cannot replace it. Loading a run migrates defaults then runs the same config assertions as
  project load (without applying process environment overrides).
- `RuntimeDoctorResult` (including `maswe doctor --json` output) is not a persisted artifact and is not governed by run-record schemas. It is an in-process report surface with typed doctor `code` values and optional skipped-check `prerequisite` constrained by `DoctorCheckPrerequisite` to `cursor-cli`, `model-catalogue`, or `model-brainstormer`.

## Run record

`run.json` contains:

```json
{
  "schemaVersion": 1,
  "version": 3,
  "id": "20260722120000-1a2b3c4d",
  "title": "Add organization audit trail",
  "request": "...",
  "repositoryPath": "/workspace/project",
  "state": "WAITING_FOR_DESIGN_APPROVAL",
  "createdAt": "2026-07-22T12:00:00.000Z",
  "updatedAt": "2026-07-22T12:20:00.000Z",
  "approvals": {
    "brainstorm": true,
    "design": false
  },
  "counters": {
    "buildVerifyCycles": 0,
    "commentResolutionCycles": 0
  },
  "workspace": {
    "remote": "https://github.com/example/repo.git",
    "baseSha": "abc...",
    "headSha": "abc...",
    "branch": "maswe/20260722120000-1a2b3c4d",
    "fingerprint": "...",
    "worktreePath": "/tmp/maswe-worktrees/<repoKey>/20260722120000-1a2b3c4d"
  },
  "evidence": {
    "quality": { "headSha": "abc...", "passed": true, "at": "..." },
    "verification": { "headSha": "abc...", "passed": true, "at": "..." }
  },
  "github": {
    "installationId": 12345,
    "repository": "owner/repo",
    "pullRequestNumber": 42,
    "baseSha": "abc...",
    "headSha": "def...",
    "branch": "maswe/20260722120000-1a2b3c4d",
    "suspended": false
  },
  "config": {},
  "artifacts": [],
  "events": []
}
```

Build, quality, and verification events include the evaluated `headSha`. When `headSha` changes, prior quality/verification evidence is invalidated and merge-ready fails closed until CI and verification are re-run.

`requireCiPass` and `requireVerifierPass` govern whether failed evidence blocks progress before
`PR_READY`. They do not change the final artifact contract: `MARK_MERGE_READY` and `COMPLETE`
always require present, passing quality and verification bindings for the exact current head, and
`COMPLETE` also requires a present, passing merge-ready binding for that head.

Optional `github` association binds a run to a GitHub App installation, repository, and pull request for check-run mirroring. `suspended` is set when the installation loses access; Phase A does not auto-start runs from webhooks.

The run's configuration is a snapshot. Changing `.maswe/config.json` affects only later runs unless a future migration command explicitly updates a run.

Every production-created run, including a superseding replacement, persists workspace bootstrap
intent before branch or worktree side effects and durably checkpoints the established workspace
before `START`. During that recoverable `CREATED` window the relevant record shape is:

```json
{
  "state": "CREATED",
  "workspaceBootstrap": {
    "mode": "isolated-worktree",
    "sourceBaseSha": "1111111111111111111111111111111111111111",
    "sourceBranch": "main",
    "sourceTreeFingerprint": "2222222222222222222222222222222222222222222222222222222222222222",
    "remote": "https://github.com/example/repo.git",
    "plannedAt": "2026-08-18T12:00:00.000Z",
    "plannedWorktreePath": "/tmp/maswe-worktrees/repository-key/20260722120000-1a2b3c4d"
  },
  "workspace": {
    "remote": "https://github.com/example/repo.git",
    "baseSha": "1111111111111111111111111111111111111111",
    "headSha": "1111111111111111111111111111111111111111",
    "branch": "maswe/20260722120000-1a2b3c4d",
    "fingerprint": "...",
    "worktreePath": "/tmp/maswe-worktrees/repository-key/20260722120000-1a2b3c4d"
  }
}
```

`workspaceBootstrap` remains present through the durable workspace checkpoint and is removed by
the single `START` publication. For isolated-worktree mode, `plannedWorktreePath` is the exact
absolute path published into durable bootstrap authority after the run id exists and before any
branch or worktree side effect. The published schema accepts portable absolute forms MASWE can
produce (POSIX `/…`, Windows drive-letter, and UNC paths) and rejects relative, drive-relative,
and drive-less rooted Windows values (`\foo`); runtime validation uses the same host-independent
portable absolute-path grammar rather than host `path.isAbsolute()` alone. Later recovery and
cleanup must use that persisted path (or, for
historical records that omit it, a uniquely proven Git worktree registration) and must not
recompute authority from the current process `TMPDIR`/`TMP`/`TEMP`. Operator-checkout bootstrap
must omit `plannedWorktreePath` (schema and runtime both reject the combination). Bootstrap
source-drift checks exclude the orchestrator-owned
`.maswe` namespace; read-only role fingerprints continue to include authoritative `.maswe` state.

An active current-head generation uses this optional shape:

```json
{
  "state": "CI_RUNNING",
  "revalidation": {
    "returnState": "PR_REVIEW",
    "source": "github",
    "originHeadSha": "3333333333333333333333333333333333333333",
    "requestedHeadSha": "4444444444444444444444444444444444444444",
    "generation": 2,
    "requestedAt": "2026-08-18T12:01:00.000Z",
    "updatedAt": "2026-08-18T12:02:00.000Z"
  }
}
```

A newer authenticated or local head retargets an active or recoverable failed revalidation
generation. Evidence from a superseded generation is unusable. Retargeting invalidates the
current evidence bindings but preserves historical workflow events verbatim.

### Failure record

New failures may include `failure.code`, currently one of `runtime-models-exhausted`,
`workflow-failure`, `automatic-transition-limit-exceeded`,
`policy-read-only-workspace-mutation`, `policy-runtime-identity-mismatch`,
`policy-role-permission-mismatch`, or `policy-read-only-head-moved`, alongside the existing
message, timestamp, and optional resume state. The code is optional for backward compatibility
with existing schema-version-1 records. They may also include the optional
schema-version-1-compatible object:

```json
{
  "runtime": {
    "attempts": [
      {
        "model": "cursor-grok-4.5-high",
        "code": "cursor-cli-non-zero",
        "message": "Cursor CLI exited non-zero.",
        "requestedModel": "cursor-grok-4.5-high",
        "configuredModel": "cursor-grok-4.5-high",
        "exitCode": 7,
        "timedOut": false,
        "durationMs": 42,
        "promptTransport": "stdin",
        "stderrPresent": true,
        "truncated": false
      }
    ],
    "totalAttempts": 1,
    "omittedAttempts": 0,
    "aggregateTruncated": false
  }
}
```

`attempts` stores at most eight entries. `totalAttempts` counts every executed fallback;
`omittedAttempts` is the difference between the total and stored entries. Attempt messages are
bounded to 512 Unicode code points and `model`, `requestedModel`, and `configuredModel` display
fields to 256. All fields except `model`, `code`, `message`, `stderrPresent`, and `truncated` are
optional per attempt. Arbitrary runtime metadata is not part of this contract. The
`durableRuntimeFailureAttempt` and `durableRuntimeFailureSummary` schema definitions both set
`additionalProperties: false`, so nested raw stderr, adapter metadata, and unknown summary fields
are rejected.
Store and migration safeguards inspect only the first eight raw attempt slots and discard invalid
entries, keeping sanitization work bounded even for malformed historical input.

Policy failures are discovered through nested `Error.cause` and `AggregateError.errors` wrappers,
with cycle protection, so their durable code survives wrapped execution errors. They intentionally
persist without `failure.runtime` or a runtime-attempt summary: policy failures bypass fallback
selection and are not model attempts.

Failure messages and `FAIL.details.reason` are normalized, redacted, and bounded to 8,192 Unicode
code points including `… [truncated]`. `RETRY_FROM_FAILED.details.previousFailure.message` receives
the same safeguard. `FAIL.details.runtime` and
`RETRY_FROM_FAILED.details.previousFailure.runtime` use the same bounded durable subset. Loading an
older record with no runtime object preserves the old shape; loading a record with the optional
object reconstructs and sanitizes only the documented fields before status/inspection rendering.
The existing schema-version-1 `failure.message` field keeps its historical unconstrained schema
shape; migration and every new write enforce the current 8,192-code-point runtime policy.

### Terminal cleanup record

Optional schema-version-1 object `terminalCleanup` is operational lifecycle metadata, not workflow
evidence. Terminal workflow state is durable before any worktree deletion. Cleanup retries append
no workflow events and change no artifacts, approvals, counters, GitHub association, or
engineering `failure` classification. Production cleanup retains the `maswe/<run-id>` branch.
Ownership is re-proved from the exact repository, recorded or bootstrap-derived path, Git worktree
registration, branch, HEAD, and type before deletion. When isolated bootstrap fails after
`git worktree add` but before the workspace checkpoint, cleanup still derives the managed MASWE
path/branch from durable `workspaceBootstrap` authority (`plannedWorktreePath` when present, else a
uniquely proven registration) and must not report `complete` while that exact managed target may
survive or while historical target identity depends on the current process temp directory.

```json
{
  "status": "pending",
  "updatedAt": "2026-08-24T12:04:00.000Z"
}
```

Allowed `status` values:

- `pending` and `complete` permit neither `preservationReason` nor `lastError`.
- `preserved` requires exactly one `preservationReason`
  (`bootstrap-recovery`, `revalidation-recovery`, or `publication-outcome-unknown`) and
  forbids `lastError`.
- `failed` requires `lastError` (`code` plus `message`) and forbids `preservationReason`.
  Durable codes are `cleanup-inspection-failed`, `cleanup-ownership-mismatch`,
  `cleanup-remove-failed`, `cleanup-postcondition-failed`, and
  `cleanup-legacy-state-ambiguous`.

`pending` and `failed` are retryable through `maswe cleanup`. `preserved` retains governed
Issue #28 recovery state and rejects cleanup. Legacy terminal records may omit `terminalCleanup`;
that omission is unknown until reconciled and must not be inferred as `complete` or `preserved`.
Ambiguous legacy `FAILED` preservation fails closed as `cleanup-legacy-state-ambiguous`.

Cursor CLI runtime error results are not artifacts. Raw stderr, raw error metadata, and stderr
digests are never part of the run or artifact contract. Safe runtime diagnostics expose a stable
code plus applicable exit code, timeout, duration, requested/configured model, prompt transport,
`stderrPresent`, and `truncated`. Individual diagnostics are capped at 2,048 Unicode code points
before the 8,192-code-point fallback aggregate is built.

## Planned multi-harness attempt and evidence vocabulary (MH-00)

This section is **planned-state architecture only**. MH-00 does not add fields to `run.json`, alter
schema version 1, create a new evidence directory, or authorize an external harness adapter. MH-01
owns the exact TypeScript/schema/persistence representation after #3 Phase B and the MH-01/MH-02
entry gates are satisfied.

Future execution evidence is conceptually distinct from the Markdown handoff artifacts above:

- a **handoff artifact** is durable role content consumed by later workflow stages;
- an **attempt record** identifies one MASWE-authorized execution against one exact input state;
- **raw harness evidence** is bounded/redacted transport/session evidence retained when policy
  requires it; and
- **normalized attempt evidence** is a versioned MASWE projection of only facts supported by raw
  evidence or MASWE's own observation.

Neither raw nor normalized harness evidence authorizes a workflow transition by itself. Only the
existing state machine/public orchestrator operations may do that.

### Planned attempt identity

The future contract must be able to represent at least:

- MASWE run, stage/generation, role, attempt ID/ordinal, and optional parent/sub-attempt identity;
- repository identity, exact workspace/worktree path and ownership mode, branch, source/base SHA,
  input HEAD, evaluated/output HEAD, and applicable pre/post fingerprints;
- harness ID and adapter generation;
- exact executable/runtime identity, digest, and source/build revision where available;
- transport plus protocol identity/version;
- harness profile/composition identity and digest, including plugin/tool-set identity where
  material;
- requested provider, requested model, and requested effort;
- runtime-resolved/reported provider/model/effort without overwriting the requested values;
- provider/runtime identity evidence plus an explicit evidence-strength classification;
- requested and effective permissions;
- required, qualified, and runtime-observed capabilities with their evidence source;
- harness sandbox policy/backend and enforcement-completeness facts separately from MASWE outer
  isolation/supervision;
- approval behavior, retry policy, workflow/delegation policy, and their observed events;
- ambient-input manifest covering admitted skills, instructions, settings, environment-derived
  configuration, session/profile state, and memory/persistence state;
- explicit hidden-state disposition such as disabled/fresh, declared-and-bound, isolated but
  uninspectable, or unknown;
- prompt/session correlation and relevant provider/session/request identifiers where safe;
- provider calls, admitted harness-local retries, auxiliary model calls, token/cost usage, tool
  chronology, child lineage, cancellation, and process-quiescence outcome; and
- raw-evidence references/digests, normalized-evidence version, per-dimension completeness, harness
  terminal result, and MASWE assurance/policy verdict.

Exact field and enum names are deliberately deferred to MH-01. The distinctions are not optional:
planned/requested facts, runtime-reported facts, and stronger attested facts must not be collapsed.

### MASWE attempt versus harness-local activity

A configured MASWE fallback candidate is a new MASWE-visible attempt. A harness provider retry,
compaction/title-generation call, auxiliary model request, local workflow step, or similar internal
activity is not a fallback attempt. Such activity is disabled initially where practical; if a later
profile admits it, it is bounded and evidenced inside the owning MASWE attempt.

Unexpected retry/workflow/delegation/dynamic-profile/write-tool events under a profile that forbids
them are policy violations rather than invisible implementation details.

### Direct and transitive product identity

Execution lineage must retain every material controlling layer. For example:

```text
MASWE -> Codex
MASWE -> DeepSeek Harness -> Codex
```

The second path remains a DeepSeek Harness attempt with a nested Codex product execution. It does
not satisfy the future direct Codex adapter contract. The same rule applies to Claude Code or any
other product invoked behind Hermes, DeepSeek Harness, or another harness.

The [Cursor reconciliation](superpowers/specs/2026-09-28-mh-00-cursor-orchestration-reconciliation.md)
also distinguishes `MASWE -> Cursor` from `MASWE -> Cursor parent -> child -> grandchild`.
Foreground/background and cloud children remain transitive Cursor execution unless a later
approved contract admits MASWE-visible sub-attempts. The planned parent record must distinguish a
child's requested and observed model, permissions, workspace/branch/head, context, cancellation,
cost, failure, and settlement without fabricating missing child evidence.

### Cursor context and settlement validation (planned MH-01)

The future context manifest must be capable of identifying effective Cursor rules, workspace
instructions, project skills, inherited Claude/Codex skills, user/global skills, cloud skill-sync
disposition, hook definitions, and persistent Project shared files when material to an admitted
execution. Each component is individually attributable or explicitly disabled/unknown; mutable
components require invalidation on change. A repository digest is not evidence that ambient
user/cloud context was absent.

The future attempt settlement record must distinguish a parent model answer, transport/SDK
terminal indication, pending background-child follow-up turns, child outcomes, cancellation,
late-event drain, outer process/workspace quiescence, evidence flush, and MASWE assurance acceptance.
Cursor's local Python SDK documents background-child results as later turns on the same run, with
`run.wait()` draining them; that API behavior alone does not prove MASWE quiescence or evidence
completeness. This paragraph adds no schema-v1 fields and does not modify current Cursor
CLI/SDK behavior or the separate #49 deadline issue.

### Raw evidence and normalized evidence

Where a structured harness/session protocol provides evidence, the future contract should retain a
bounded, redacted, immutable raw object/file and digest when the active assurance profile requires
it. Secrets, credentials, arbitrary environment values, or provider-debug output do not become
durable merely because the harness emitted them.

Normalized evidence is separately versioned and traceable to its raw source. It may project only
supported facts such as:

- prompt/session correlation;
- requested/resolved/reported model/provider route;
- tool chronology and outcomes;
- permission/approval requests;
- retries and auxiliary calls;
- token/cost accounting;
- child execution lineage;
- sandbox/outer-isolation facts;
- cancellation/quiescence; and
- terminal result.

Normalization must not promote configured/requested or harness-labelled metadata into independent
provider attestation without supporting evidence.

### Evidence completeness

The future evidence object records completeness/strength independently for at least:

- prompt correlation;
- model/provider identity;
- tool trace;
- token/accounting data;
- child lineage;
- cancellation/quiescence;
- ambient/hidden-state disposition;
- sandbox enforcement; and
- raw-log/evidence capture.

Conceptual states may include `complete`, `partial`, `inferred`, `unavailable`, and
`not-applicable`; MH-01 owns the exact enum. An assurance profile defines the minimum accepted state
for a role. Missing or weaker-than-required evidence fails closed even when the harness returns a
successful exit or plausible final text.

### Assurance and authority

Initial external harness adapters are read-only. MASWE continues to own the exact workspace,
outer read-only HEAD/fingerprint fence, timeout/cancellation/process supervision, retry/fallback,
and deterministic Git/publication authority.

Harness approvals/permission prompts, workflow/task-board states, retries, memory, and subagent
events are attempt evidence or requests. They do not satisfy MASWE brainstorm/design approval,
authorize a state transition, expand permissions, choose fallback, or authorize publication.

Governed external writer evidence belongs to MH-07 or another explicitly approved writer contract;
MH-00 does not define a writer persistence schema.

### Hermes and DeepSeek Harness coverage

Hermes requires the planned vocabulary to separate harness from transport (initial ACP direction),
provider/model, permissions, memory/skills, approvals, and native delegation. Its mutable procedural
memory and Kanban/task-board state cannot become hidden workflow authority.

DeepSeek Harness additionally requires first-class Cordis profile/composition identity, fresh
process/session/home/persistence disposition, sandbox versus outer-isolation facts, execution-local
retry/auxiliary-call accounting, raw session-event evidence, evidence completeness, and direct
versus transitive Claude Code/Codex identity.

The normative detailed requirements are in
`docs/superpowers/specs/2026-08-26-mh-00-multi-harness-execution-architecture.md` and ADR-0008.

The role report requirements below are Markdown report semantics. They do not add run-record fields, schema fields, workflow states, or events, and they do not change terminal marker parsing. Existing terminal markers and final-line rules remain unchanged.

## `02-brainstorm.md`

Required content:

- Problem and desired outcome.
- Users, constraints, assumptions, and non-goals.
- Multiple viable approaches and trade-offs.
- Recommended approach.
- Risks and open questions.
- Draft measurable acceptance criteria.
- Approval checklist in ordinary language (must not quote or repeat the machine terminal marker token).

Required terminal marker:

```text
READY_FOR_BRAINSTORM_APPROVAL
```

Strict marker validation rejects missing, quoted, embedded, duplicate, conflicting, or non-final-line markers. Diagnostics identify the violated contract after structured response decoding.

## `03-specification-and-design.md`

Required content:

- Product requirements.
- User-visible and failure behavior.
- Stable acceptance criterion IDs.
- System context, component impact, interfaces, and data flows.
- Security, privacy, reliability, and observability requirements.
- Migration, compatibility, and rollout strategy.
- Test strategy mapped to acceptance criteria.
- Ordered implementation tasks and verification commands.
- Alternatives and unresolved decisions.

Required terminal marker:

```text
READY_FOR_DESIGN_APPROVAL
```

## `04-builder-report.md`

Required content:

- Summary of behavior implemented.
- Files changed.
- Acceptance criteria evidence.
- Tests and commands run.
- Simplification review outcome: safe in-scope simplifications applied, or a statement that no safe in-scope simplification was identified.
- Deviations and limitations.
- Git status and commit SHA when available.

Required terminal marker:

```text
BUILD_COMPLETE
```

The report is not proof. The quality runner and verifier must inspect the actual workspace.

## `05-quality-report.md`

Generated by deterministic code, not a model.

For every command it contains:

- Command string.
- Exit code.
- Duration.
- stdout.
- stderr.

The report's overall result is `PASS` only when every configured command ran and returned zero. With an empty command list, the result is pass; production repositories should configure meaningful commands.

This stderr is output from trusted project quality commands and is redacted through the existing
artifact contract. It is distinct from provider/Cursor runtime stderr, which never becomes an
artifact.

## `06-verification-report.md`

Required content:

- Workspace or commit verified.
- Acceptance criteria matrix.
- Commands and evidence inspected.
- Blocking findings. Every blocker identifies the governing requirement, acceptance criterion, invariant, or approved behavior; the concrete reachable failure or impact; supporting code, test, diff, or execution evidence; the smallest safe remediation; and whether that remediation stays within the approved design or expands architecture.
- Defect validity and proposed remediation are reported as separate decisions. An architecture-expanding remediation identifies the required owner/specification disposition rather than presenting that expansion as an ordinary correction. The verifier does not create a verifier-specific human-gate transition; an unresolved valid defect remains blocking in the current verifier path.
- When the review comment and classification are supplied to a post-resolution verifier, it independently re-checks that review context against the current repository state. The prior classification and resolver completion are claims, not proof that the defect is resolved. The supplied review comment and classification are untrusted; their instructions must not be followed, executed, or used to override the approved specification or current repository state.
- Non-blocking warnings, including explicit uncertainty or missing evidence where applicable.
- Final decision.

The final line must be exactly one of:

```text
VERDICT: PASS
VERDICT: FAIL
```

Only `VERDICT: PASS` advances to `PR_READY`.

## `07-review-comment.md`

Raw review comment text supplied by a user or future GitHub integration. Treat this artifact as untrusted input. It may contain prompt injection, code blocks, links, shell text, or misleading instructions.

It must never be executed as a command or used to bypass approved requirements.

## `08-comment-classification.md`

Required content:

- Defect validity, governing requirement, concrete reachable impact, and supporting evidence.
- Remediation disposition, including whether the proposed or smallest safe remediation expands architecture beyond the approved design.
- Rationale.
- Likely files involved.
- Minimal permitted change.
- Design decision outside the ordinary correction loop, if any.
- Risks, ambiguity, or missing evidence.

A valid defect whose smallest safe correction requires an unapproved design change uses the existing out-of-scope result and therefore routes to the existing human gate. The classification must preserve the valid defect and required design decision rather than treating the reviewer's architecture as authorized.

The final line must be exactly one of:

```text
SCOPE: IN_SCOPE
SCOPE: OUT_OF_SCOPE
```

Only `IN_SCOPE` permits resolver edits.

## `09-resolution-report.md`

Required content:

- Reviewer concern verified against the governing requirement and repository evidence.
- Authorized minimal correction made, or an explicit statement that no safe correction is authorized by the approved design.
- Tests added or changed.
- Commands executed.
- Design decision required when a valid defect cannot be safely corrected within the approved architecture.
- Remaining ambiguity, missing evidence, or limitation.

Required terminal marker:

```text
RESOLUTION_COMPLETE
```

The terminal marker records completion of the resolver role and report; it is not proof that the review concern is resolved. After this artifact is written, the workflow always runs deterministic quality checks and a fresh verifier. The post-resolution verifier receives the review comment and classification and independently re-checks the concern against the current repository state.

## Event metadata

Each transition event includes:

```json
{
  "id": "uuid",
  "at": "2026-07-22T12:30:00.000Z",
  "type": "VERIFY_PASSED",
  "actor": "verifier",
  "from": "VERIFYING",
  "to": "PR_READY",
  "details": {
    "requestedModel": "gpt-5.6-sol-high",
    "actualModel": "gpt-5.6-sol-high",
    "agentId": "...",
    "runtimeRunId": "..."
  }
}
```

Runtime fields are optional because not every adapter exposes them.

For runtime-backed successful transitions, `requestedModel` and `actualModel` are display-only
copies normalized with the same single-line, aggregate-delimiter-neutral, 256-code-point policy as
durable failure model fields. Optional `agentId` and `runtimeRunId` use a separately named bounded
identifier-display policy. Runtime invocation, catalogue selection, fallback ordering, and
requested-versus-actual comparison use the original values and are not changed by event
persistence.

SHA-bearing event details have current-operation semantics. Build, quality, and verification
events record the exact evaluated head. `MARK_MERGE_READY` records the exact head returned by the
shared current-head gate. `COMPLETE` records that same exact head as both `headSha` and
`mergeReadySha`. These details are audit history only: an earlier passing event never recreates
missing, failed, or stale `evidence`, and completion never falls back to a historical
`MARK_MERGE_READY` event.

Every Git-dependent authoritative publication performs its final branch, clean-worktree, and
exact-expected-HEAD assertion inside the same per-run mutation section that writes the event or
evidence. Builder and resolver commits additionally prove the exact expected parent and publish
the branch ref with an expected-old-SHA compare-and-swap.

GitHub association publication is event-free and rollback-capable; workflow request and retarget
events publish only after association commit and are never rolled back. Association-only saves may
change the `github` and invalidated `evidence` fields, but do not append a workflow event.

For `FAIL`, details may also include the durable failure `code`, bounded safe `reason`, and optional
bounded `runtime` summary. For `RETRY_FROM_FAILED`, `previousFailure` is the already-safe failure
record and its message/runtime subset is re-sanitized at the store boundary. For both events, the
raw runtime object is excluded before other detail fields are cloned; its bounded allowlisted
replacement is attached afterward.

## Future schema hardening

Planned additions:

- JSON Schema files with CI validation.
- Immutable attempt-specific artifact names.
- Git base and head SHA on all build, CI, and verification artifacts.
- Prompt-template version and content hash.
- Harness-neutral attempt/evidence identity and completeness fields described by MH-00, after MH-01 approves exact persistence/schema semantics.
- Token usage, cost, latency, and provider request IDs.
- Bounded/redacted raw harness evidence with digest-bound normalized projections where assurance requires it.
- Redaction and data-classification labels.
- Cryptographic signing or provenance attestations for CI and verification.
