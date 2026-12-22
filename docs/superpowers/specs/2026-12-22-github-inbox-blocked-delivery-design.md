# GitHub inbox: contain a delivery whose journal is blocked

Status: **proposed; not approved**. This document does not authorize implementation.

Date: 2026-12-22. Governing issue: [#3](https://github.com/tomazb/multi-agent-software-engineer/issues/3).

Baseline: `main@0e860b2` plus PR #60, which adds the startup behavior described below.

## 1. Problem

Every GitHub delivery has its own ownership journal. A process that dies while holding one is recovered automatically only when its recorded process ID no longer exists (`ESRCH`). If that ID is in use again, the owner looks live and the journal stays blocked until the process now using the ID exits. After a container restart the listener often gets the same process ID, so there the block can last as long as the new listener runs.

One blocked delivery then stops work that has nothing to do with it:

| Path | Behavior today | Effect |
|---|---|---|
| Startup (`initializeOnce()`), if the delivery is settled and still has a queue marker | Waits 10 seconds, then fails with `GITHUB_JOURNAL_TIMEOUT` (added by PR #60) | The listener never accepts traffic |
| Queue scan (`claimNextPage()`), if the delivery has a queue marker | Waits 10 seconds, then the whole scan fails; the worker retries the same page after 250 ms | Deliveries received after it on that page, and those on later pages, are not dispatched |

Both were reproduced by holding one delivery's journal from a live process: startup failed after 10,061 ms and the scan after 10,064 ms. Once the journal was released, startup succeeded and the unrelated delivery was claimed.

The scan problem is older than PR #60. It also affects a process that dies between claiming a delivery and releasing its journal: startup requeues that delivery without needing the journal, and every later scan then blocks on it.

Each failed attempt also publishes a permanent claim and release record. The current retry loop therefore grows the blocked journal by more than 8,000 claim/release pairs a day.

## 2. Goal and non-goals

**Goal:** a delivery whose journal cannot be acquired in time delays only itself. The listener starts, and every other delivery keeps being dispatched.

**Unchanged:**

- Queue markers and records are changed only under the delivery's journal, after the state directory is synced (B1 specification §8).
- Only `ESRCH` proves a GitHub journal owner dead.
- No permission, configuration, stored-format or workflow-state change.

**Not covered:**

- Failures other than the acquisition timeout. A failed directory sync, a corrupt journal, an unreadable record or a failed release still fails the scan or startup. They indicate damaged storage or uncertain ownership, not one busy delivery.
- The shared `inbox-startup` journal. A process that dies during the startup scan can still block the next startup, as it can today.
- Releasing a journal that stays blocked. See decision 2.

## 3. Proposed behavior

1. **Shorter wait.** Startup marker cleanup and queue scans wait at most 1 second for a delivery's journal instead of 10. Enqueue, heartbeat, retry and completion keep the 10-second limit.
2. **Skip on timeout.** If that wait ends in `GITHUB_JOURNAL_TIMEOUT`, leave the record and marker exactly as they are and continue with the next delivery. Any other error keeps its current behavior.
3. **Back off in memory.** The inbox remembers when to try a blocked delivery again, starting at 1 second and doubling up to 5 minutes. Until then, scans skip it without touching its journal. Acquiring the journal clears the entry. Nothing is persisted, so a restart starts again at 1 second.
4. **Keep the worker awake.** A scan includes the earliest such retry time in its existing `nextAttemptAt`, so the worker wakes for it without delaying other work.
5. **Report it.** Each failed attempt during a queue scan emits a sanitized `GITHUB_WEBHOOK_DELIVERY_BLOCKED` diagnostic with the delivery ID, event name and attempt number. Startup emits none, because the first scan that retries the delivery does.

A blocked delivery stays in the queue and in `pendingCount()`. Once its journal is free, the next attempt settles or dispatches it normally.

At the 5-minute limit a blocked delivery costs at most 1 second of dispatch time and one claim/release pair every 5 minutes, or 288 pairs a day.

### Example

Delivery A is blocked and delivery B arrives. Today B waits forever if it is scanned after A. With this change, the scan spends up to 1 second on A, reports it and dispatches B. Later scans skip A until its next retry time.

## 4. Alternatives considered

| Alternative | Why it is not proposed |
|---|---|
| Compare process start time as well as process ID, as local run locks already do | It would recover most blocked journals, but it is unsafe when containers overlap. Two containers sharing the state directory can both run as process 1. The new one would see a different start time, treat the live old one as dead and take over its journals. With `ESRCH` only, it blocks instead. |
| Skip the delivery at startup only | The listener would accept webhooks, but dispatch would stall on the same journal. |
| Remove startup marker cleanup and leave it to the first scan | It is less code, but it contradicts the approved startup requirement in B1 specification §8, and Task 8 needs the same journal at startup to enforce retry deadlines. |
| Clean up at startup without the journal, as before PR #60 | A delivery requeued during the startup scan could lose its marker and never run. |
| Skip only, with no backoff | Every scan would wait again on the blocked delivery and add journal records without limit. |

## 5. Decisions for the owner

**Decision 1: approve the behavior in section 3?** Recommended. It removes the listener outage and the dispatch stall without weakening ownership.

**Decision 2: how should a delivery that stays blocked be repaired?** After this change it no longer affects others, but it may never be processed itself. GitHub redelivery does not help, because it reuses the delivery ID and therefore the same journal. For a settled delivery only a leftover marker remains. For a queued one, its event is not acted on.

- **Recommended: accept this for now** and document that the operator must arrange a fresh event for the PR. The diagnostic identifies the delivery.
- Alternative: add an operator command that releases one delivery's journal after every listener and publisher has stopped. This is a new operator interface and needs its own design.

## 6. Changes to approved documents

- **B1 specification §8:** add a failure-matrix row. "Delivery journal not acquired in time during startup cleanup or a queue scan: leave the record and marker unchanged, continue with other deliveries, retry with in-memory backoff."
- **B1 plan, Task 8:** a blocked delivery's retry deadline is enforced the next time its journal is acquired, always before dispatch. Startup does not fail because of it.
- **`docs/GITHUB_APP.md`:** replace the sentence added by PR #60 that says a live-looking owner blocks startup, and describe the diagnostic and the repair limit.

Implement this before Task 8, which adds more journal use at startup.

## 7. Acceptance tests

Each test uses real journals held by a live owner.

| ID | Scenario | Required result |
|---|---|---|
| BD-01 | Startup with a settled delivery, a leftover marker and a held journal | Startup succeeds; record and marker are unchanged |
| BD-02 | Scan with an older blocked delivery and a newer free one | The newer delivery is claimed |
| BD-03 | Blocked delivery on an earlier page than a free one | The scan reaches the later page and claims the free delivery |
| BD-04 | Repeated scans before the retry time | No new claim is published in the blocked journal |
| BD-05 | Retry times over repeated failures | They double from 1 second and stop at 5 minutes |
| BD-06 | Journal released after a block | The delivery is settled or dispatched exactly once, and its backoff is cleared |
| BD-07 | Directory sync failure or corrupt journal | Startup and scans still fail, and the marker stays |
| BD-08 | Only blocked deliveries are queued | The worker wakes at the earliest retry time and does not spin |
| BD-09 | Blocked delivery during a scan | One sanitized diagnostic per failed attempt, without event content |
| BD-10 | Owner proven dead by `ESRCH` | The delivery is recovered and processed, as today |

## 8. Implementation surface

- `src/github/delivery-inbox.ts`: bounded wait, skip and in-memory backoff for startup cleanup and scans; blocked deliveries in the scan result.
- `src/github/webhook-worker.ts` and `src/github/webhook-diagnostic.ts`: the new diagnostic.
- Tests for BD-01 to BD-10, `docs/GITHUB_APP.md` and `CHANGELOG.md`.

`src/github/journal.ts` and `src/lock-journal.ts` do not change; the journal call already accepts a timeout.
