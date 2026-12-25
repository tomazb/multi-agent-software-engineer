import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type {
  AgentRuntime,
  ApprovalGate,
  ApprovalReceiptGitHubActor,
  ApprovalReceiptGitHubContext,
  CommitGitHubApprovalInput,
  MasweConfig,
  RunRecord,
  RuntimeDoctorResult,
  RuntimeRequest,
  RuntimeResult,
} from "../src/domain.ts";
import { DurableAtomicWriteOutcomeUnknownError } from "../src/durable-file.ts";
import { commitRunApproval, Orchestrator } from "../src/orchestrator.ts";
import { withRunMutationFence, type RunMutationLease } from "../src/run-mutation.ts";
import { MockRuntime } from "../src/runtimes/mock.ts";
import { FileRunStore, migrateRunRecord, type RunStore } from "../src/store.ts";

const execFileAsync = promisify(execFile);

const REPO_ID = 1308655205;
const REPO_SLUG = "tomazb/multi-agent-software-engineer";
const INSTALLATION_ID = 44;
const PR_NUMBER = 42;
const OBSERVED_AT = "2026-12-03T12:00:00.000Z";
const REPLACEMENT_CHARACTER = Buffer.from("\uFFFD", "utf8");

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function withDeadline<T>(promise: Promise<T>, label: string, ms = 10_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`Barrier timed out: ${label}`)), ms);
      timer.unref();
    }),
  ]);
}

function testConfig(useIsolatedWorktree: boolean): MasweConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.runtime.kind = "mock";
  config.policy.useIsolatedWorktree = useIsolatedWorktree;
  config.quality.commands = [];
  return config;
}

async function initGitRepoWithDivergentCommit(t: TestContext, prefix: string): Promise<{
  cwd: string;
  targetBaseSha: string;
  featureHeadSha: string;
  trackWorktree: (worktreePath: string) => void;
}> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), prefix));
  const managedWorktrees: string[] = [];
  t.after(async () => {
    for (const worktreePath of managedWorktrees) {
      await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], {
        cwd,
      }).catch(() => undefined);
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    }
    await rm(cwd, { recursive: true, force: true });
  });
  await execFileAsync("git", ["init", "-q"], { cwd });
  await execFileAsync("git", ["config", "user.email", "maswe@example.com"], { cwd });
  await execFileAsync("git", ["config", "user.name", "MASWE"], { cwd });
  await writeFile(path.join(cwd, "README.md"), "# base\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd });
  await execFileAsync("git", ["commit", "-qm", "base commit"], { cwd });
  const targetBaseSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
  await writeFile(path.join(cwd, "feature.txt"), "seeded divergent commit\n", "utf8");
  await execFileAsync("git", ["add", "feature.txt"], { cwd });
  await execFileAsync("git", ["commit", "-qm", "seeded feature commit"], { cwd });
  const featureHeadSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
  return {
    cwd,
    targetBaseSha,
    featureHeadSha,
    trackWorktree: (worktreePath: string) => {
      managedWorktrees.push(worktreePath);
    },
  };
}

async function setupAssociatedIsolatedRun(
  t: TestContext,
  prefix: string,
  options: { gate?: ApprovalGate; useIsolatedWorktree?: boolean } = {},
) {
  const { cwd, targetBaseSha, featureHeadSha, trackWorktree } =
    await initGitRepoWithDivergentCommit(t, prefix);
  const useIsolatedWorktree = options.useIsolatedWorktree ?? true;
  const config = testConfig(useIsolatedWorktree);
  const store = new FileRunStore(cwd);
  const orchestrator = new Orchestrator(cwd, config, new MockRuntime(), store);
  let run = await orchestrator.start("Core approval", "Test commit-only core approval.");
  if (run.workspace?.worktreePath) {
    trackWorktree(run.workspace.worktreePath);
  }
  if (options.gate === "design") {
    run = await orchestrator.approve(run.id, "brainstorm");
    assert.equal(run.state, "WAITING_FOR_DESIGN_APPROVAL");
  } else {
    assert.equal(run.state, "WAITING_FOR_BRAINSTORM_APPROVAL");
  }

  run = await store.load(run.id);
  run.github = {
    installationId: INSTALLATION_ID,
    repositoryId: REPO_ID,
    repository: REPO_SLUG,
    pullRequestNumber: PR_NUMBER,
    baseSha: targetBaseSha,
    headSha: run.workspace!.headSha,
    branch: run.workspace!.branch,
  };
  await store.save(run);
  run = await store.load(run.id);
  return { cwd, store, orchestrator, run, targetBaseSha, featureHeadSha, trackWorktree };
}

function makeGitHubInput(
  run: RunRecord,
  gate: ApprovalGate,
  overrides: {
    commentId?: number;
    deliveryId?: string;
    expectedRunVersion?: number;
    expectedArtifactSha256?: string;
    expectedArtifactAttempt?: number;
    actor?: Partial<ApprovalReceiptGitHubActor>;
    githubContext?: Partial<ApprovalReceiptGitHubContext>;
  } = {},
): CommitGitHubApprovalInput {
  const logicalName = gate === "brainstorm" ? "02-brainstorm.md" : "03-specification-and-design.md";
  const reference = run.artifacts.find((artifact) => artifact.name === logicalName);
  assert.ok(reference, `expected artifact ${logicalName}`);
  const commentId = overrides.commentId ?? 1001;
  const semanticKey = sha256Hex(JSON.stringify(["github-approval-comment", 1, REPO_ID, commentId]));
  const requestIdentityDigest = `sha256:${sha256Hex(`request:${run.id}:${gate}:${commentId}`)}`;
  const policyObservationDigest = `sha256:${sha256Hex(`policy:${run.id}:${commentId}`)}`;
  return {
    runId: run.id,
    gate,
    source: "github-pr-comment",
    expectedRunVersion: overrides.expectedRunVersion ?? run.version,
    expectedArtifactSha256: overrides.expectedArtifactSha256 ?? reference.sha256,
    ...(overrides.expectedArtifactAttempt !== undefined
      ? { expectedArtifactAttempt: overrides.expectedArtifactAttempt }
      : {}),
    actor: {
      kind: "github-user",
      userId: 1279460,
      login: "tomazb",
      repositoryId: REPO_ID,
      commentId,
      deliveryId: overrides.deliveryId ?? `delivery-${commentId}`,
      semanticKey,
      requestIdentityDigest,
      performedViaGitHubApp: false,
      observedPermission: "admin",
      policyObservationDigest,
      observedAt: OBSERVED_AT,
      ...overrides.actor,
    },
    githubContext: {
      installationId: run.github?.installationId ?? INSTALLATION_ID,
      repositoryId: run.github?.repositoryId ?? REPO_ID,
      repository: run.github?.repository ?? REPO_SLUG,
      pullRequestNumber: run.github?.pullRequestNumber ?? PR_NUMBER,
      baseSha: run.github?.baseSha ?? run.workspace!.baseSha,
      headSha: run.github?.headSha ?? run.workspace!.headSha,
      branch: run.github?.branch ?? run.workspace!.branch,
      ...overrides.githubContext,
    },
  };
}

class DelegatingStore implements RunStore {
  protected readonly inner: RunStore;

  constructor(inner: RunStore) {
    this.inner = inner;
  }

  create(title: string, request: string, config: MasweConfig, options?: Parameters<RunStore["create"]>[3]) {
    return this.inner.create(title, request, config, options);
  }
  save(run: RunRecord) {
    return this.inner.save(run);
  }
  load(runId: string) {
    return this.inner.load(runId);
  }
  list() {
    return this.inner.list();
  }
  applyEvent(
    run: RunRecord,
    type: Parameters<RunStore["applyEvent"]>[1],
    actor: string,
    details?: Record<string, unknown>,
  ) {
    return this.inner.applyEvent(run, type, actor, details);
  }
  writeArtifact(run: RunRecord, name: string, content: string) {
    return this.inner.writeArtifact(run, name, content);
  }
  readArtifact(run: RunRecord, name: string) {
    return this.inner.readArtifact(run, name);
  }
  probeRunPresence(runId: string) {
    return this.inner.probeRunPresence(runId);
  }
  confirmRunDurability(runId: string) {
    return this.inner.confirmRunDurability(runId);
  }
}

class CountingRuntime implements AgentRuntime {
  private readonly delegate = new MockRuntime();
  executions = 0;

  async execute(request: RuntimeRequest): Promise<RuntimeResult> {
    this.executions += 1;
    return this.delegate.execute(request);
  }
  doctor(): Promise<RuntimeDoctorResult> {
    return this.delegate.doctor();
  }
  listModels(): Promise<string[]> {
    return this.delegate.listModels();
  }
}

test("B1-04/B1-19: migrateRunRecord preserves historical APPROVE_* events and rejects malformed approvalReceipt payloads", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "maswe-b1-receipt-validation-"));
  t.after(async () => rm(cwd, { recursive: true, force: true }));
  const store = new FileRunStore(cwd);
  const run = await store.create("Receipt validation", "Validate closed approval receipts", DEFAULT_CONFIG);

  const historical = structuredClone(run);
  historical.events.push({
    id: "evt-historical",
    at: "2026-12-03T00:00:00.000Z",
    type: "APPROVE_BRAINSTORM",
    actor: "policy",
    from: "WAITING_FOR_BRAINSTORM_APPROVAL",
    to: "DESIGNING",
  });
  const migratedHistorical = migrateRunRecord(historical);
  assert.equal(migratedHistorical.events[0]?.details, undefined);

  const tampered = structuredClone(run);
  tampered.events.push({
    id: "evt-tampered",
    at: "2026-12-03T00:00:00.000Z",
    type: "APPROVE_BRAINSTORM",
    actor: "github",
    from: "WAITING_FOR_BRAINSTORM_APPROVAL",
    to: "DESIGNING",
    details: {
      approvalReceipt: {
        schemaVersion: 1,
        gate: "brainstorm",
        source: "github-pr-comment",
        requestedRunVersion: 2,
        artifact: {
          logicalName: "02-brainstorm.md",
          name: "02-brainstorm.md",
          attempt: 1,
          sha256: "a".repeat(64),
        },
        actor: {
          kind: "github-user",
          userId: 1279460,
          login: "tomazb",
          repositoryId: 1308655205,
          commentId: 100,
          deliveryId: "delivery-1",
          semanticKey: "b".repeat(64),
          requestIdentityDigest: `sha256:${"c".repeat(64)}`,
          performedViaGitHubApp: false,
          observedPermission: "write",
          policyObservationDigest: `sha256:${"d".repeat(64)}`,
          observedAt: "2026-12-03T00:00:00.000Z",
        },
        githubContext: {
          installationId: 10,
          repositoryId: 1308655205,
          repository: "tomazb/multi-agent-software-engineer",
          pullRequestNumber: 3,
          baseSha: "e".repeat(40),
          headSha: "f".repeat(40),
          branch: `maswe/${run.id}`,
        },
        extraField: "must-fail",
      },
    },
  });
  assert.throws(() => migrateRunRecord(tampered), /approvalReceipt|unsupported|workspaceContext/i);
});

test("B1-02/B1-09: commitRunApproval commits brainstorm and design without invoking any runtime and preserves distinct PR vs workspace baseSha", async (t) => {
  const { store, orchestrator, run, targetBaseSha, featureHeadSha } =
    await setupAssociatedIsolatedRun(t, "maswe-b1-core-commit-");
  assert.notEqual(targetBaseSha, featureHeadSha);

  // Dirty managed worktree at exact HEAD is still allowed during approval commit (Spec §6.6).
  await writeFile(path.join(run.workspace!.worktreePath!, "untracked-note.txt"), "note\n", "utf8");

  const brainstormInput = makeGitHubInput(run, "brainstorm", { commentId: 2001 });
  const brainstormResult = await commitRunApproval(store, brainstormInput);
  assert.equal(brainstormResult.outcome, "applied");
  assert.equal(brainstormResult.run.state, "DESIGNING");
  assert.equal(brainstormResult.run.approvals.brainstorm, true);
  assert.equal(brainstormResult.receipt.source, "github-pr-comment");
  assert.equal(brainstormResult.receipt.githubContext.baseSha, targetBaseSha);
  assert.equal(brainstormResult.receipt.workspaceContext.baseSha, featureHeadSha);
  assert.equal(brainstormResult.receipt.workspaceContext.useIsolatedWorktree, true);
  const brainstormEvent = brainstormResult.run.events.find(
    (event) => event.id === brainstormResult.eventId,
  );
  assert.equal(brainstormEvent?.type, "APPROVE_BRAINSTORM");
  assert.equal(brainstormEvent?.actor, "github");
  assert.deepEqual(brainstormEvent?.details?.approvalReceipt, brainstormResult.receipt);

  // Remove the untracked note so designer read-only fingerprint stays clean, then continue via runUntilBlocked.
  await rm(path.join(run.workspace!.worktreePath!, "untracked-note.txt"));
  const afterDesign = await orchestrator.runUntilBlocked(run.id);
  assert.equal(afterDesign.state, "WAITING_FOR_DESIGN_APPROVAL");

  const designInput = makeGitHubInput(afterDesign, "design", { commentId: 2002 });
  const designResult = await orchestrator.commitApproval(designInput);
  assert.equal(designResult.outcome, "applied");
  assert.equal(designResult.run.state, "BUILDING");
  assert.equal(designResult.run.approvals.design, true);
  const designEvent = designResult.run.events.find((event) => event.id === designResult.eventId);
  assert.equal(designEvent?.type, "APPROVE_DESIGN");
  assert.deepEqual(designEvent?.details?.approvalReceipt, designResult.receipt);
});

test("B1-15: ordinary successful approval save enforces confirmRunDurability before returning applied or advancing local continuation", async (t) => {
  const { cwd, store, run } = await setupAssociatedIsolatedRun(t, "maswe-b1-ordinary-durability-");

  let failDurability = true;
  let confirmCalls = 0;
  class FailingDurabilityStore extends DelegatingStore {
    override async confirmRunDurability(runId: string): Promise<void> {
      confirmCalls += 1;
      if (failDurability) {
        throw new Error("simulated parent-directory durability failure");
      }
      await this.inner.confirmRunDurability(runId);
    }
  }
  const guardedStore = new FailingDurabilityStore(store);

  // Remote approval: ordinary applyEvent succeeds, then confirmRunDurability fails -> throws!
  const remoteInput = makeGitHubInput(run, "brainstorm", { commentId: 3001 });
  await assert.rejects(
    commitRunApproval(guardedStore, remoteInput),
    /simulated parent-directory durability failure/,
  );
  assert.equal(confirmCalls, 1);
  // Retry still fails while sync fails, and never appends a second APPROVE_BRAINSTORM event.
  await assert.rejects(
    commitRunApproval(guardedStore, remoteInput),
    /simulated parent-directory durability failure/,
  );
  assert.equal(confirmCalls, 2);
  assert.equal(
    (await store.load(run.id)).events.filter((event) => event.type === "APPROVE_BRAINSTORM").length,
    1,
  );

  // Once durability succeeds, replay settles cleanly via already-applied.
  failDurability = false;
  const settled = await commitRunApproval(guardedStore, remoteInput);
  assert.equal(settled.outcome, "already-applied");
  assert.equal(confirmCalls, 3);

  // Local orchestrator.approve(): durability failure after ordinary save must block runUntilBlocked().
  const countingRuntime = new CountingRuntime();
  const localOrchestrator = new Orchestrator(
    cwd,
    testConfig(false),
    countingRuntime,
    guardedStore,
  );
  const localRun = await localOrchestrator.start("Local durability", "Do not continue on sync failure.");
  const executionsBeforeApprove = countingRuntime.executions;
  failDurability = true;
  await assert.rejects(
    localOrchestrator.approve(localRun.id, "brainstorm"),
    /simulated parent-directory durability failure/,
  );
  assert.equal(countingRuntime.executions, executionsBeforeApprove);
});

test("B1-15: outcome-unknown save reconciles only after confirmRunDurability succeeds, and missing receipt stays unsettled", async (t) => {
  const { store, run } = await setupAssociatedIsolatedRun(t, "maswe-b1-outcome-unknown-");

  let failDurability = true;
  let injectOutcomeUnknownAfterWrite = true;
  class OutcomeUnknownStore extends DelegatingStore {
    override async applyEvent(
      candidate: RunRecord,
      type: Parameters<RunStore["applyEvent"]>[1],
      actor: string,
      details?: Record<string, unknown>,
    ): Promise<RunRecord> {
      const saved = await this.inner.applyEvent(candidate, type, actor, details);
      if (injectOutcomeUnknownAfterWrite) {
        injectOutcomeUnknownAfterWrite = false;
        throw new DurableAtomicWriteOutcomeUnknownError(
          "run record",
          new Error("simulated post-rename sync failure"),
        );
      }
      return saved;
    }

    override async confirmRunDurability(runId: string): Promise<void> {
      if (failDurability) throw new Error("simulated confirmRunDurability failure");
      await this.inner.confirmRunDurability(runId);
    }
  }

  const faultyStore = new OutcomeUnknownStore(store);
  const input = makeGitHubInput(run, "brainstorm", { commentId: 4001 });
  await assert.rejects(
    commitRunApproval(faultyStore, input),
    /simulated confirmRunDurability failure/,
  );

  failDurability = false;
  const recovered = await commitRunApproval(faultyStore, input);
  assert.equal(recovered.outcome, "already-applied");
  assert.equal(recovered.run.state, "DESIGNING");

  // Outcome-unknown thrown when the receipt never reached disk must rethrow without advancing.
  const second = await setupAssociatedIsolatedRun(t, "maswe-b1-outcome-unknown-absent-");
  class AbsentOutcomeUnknownStore extends DelegatingStore {
    override async applyEvent(): Promise<RunRecord> {
      throw new DurableAtomicWriteOutcomeUnknownError(
        "run record",
        new Error("simulated unlanded uncertain write"),
      );
    }
  }
  await assert.rejects(
    commitRunApproval(
      new AbsentOutcomeUnknownStore(second.store),
      makeGitHubInput(second.run, "brainstorm", { commentId: 4002 }),
    ),
    /directory sync failed/i,
  );
  assert.equal((await second.store.load(second.run.id)).state, "WAITING_FOR_BRAINSTORM_APPROVAL");

  // Exact replay still succeeds after state advancement, cancellation, and managed worktree deletion.
  const { cwd, store: store3, orchestrator: orch3, run: run3 } = await setupAssociatedIsolatedRun(
    t,
    "maswe-b1-replay-after-cleanup-",
  );
  const input3 = makeGitHubInput(run3, "brainstorm", { commentId: 4003 });
  const first3 = await commitRunApproval(store3, input3);
  assert.equal(first3.outcome, "applied");
  const worktreePath3 = run3.workspace!.worktreePath!;
  await orch3.cancel(run3.id);
  await execFileAsync("git", ["worktree", "remove", "--force", worktreePath3], { cwd }).catch(
    () => undefined,
  );
  const replay3 = await commitRunApproval(store3, input3);
  assert.equal(replay3.outcome, "already-applied");
  assert.equal(replay3.eventId, first3.eventId);
});

test("B1-08: rejects operator-checkout as unsupported-workspace-mode and throws unresolved on damaged managed worktree", async (t) => {
  const opFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-op-checkout-", {
    useIsolatedWorktree: false,
  });
  const opResult = await commitRunApproval(
    opFixture.store,
    makeGitHubInput(opFixture.run, "brainstorm", { commentId: 5001 }),
  );
  assert.equal(opResult.outcome, "rejected");
  assert.equal(opResult.reason, "unsupported-workspace-mode");

  // Isolated run with missing managed worktree registration -> throws unresolved (not rejected!).
  const damagedFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-damaged-wt-", {
    useIsolatedWorktree: true,
  });
  await execFileAsync(
    "git",
    ["worktree", "remove", "--force", damagedFixture.run.workspace!.worktreePath!],
    { cwd: damagedFixture.cwd },
  );
  await assert.rejects(
    commitRunApproval(
      damagedFixture.store,
      makeGitHubInput(damagedFixture.run, "brainstorm", { commentId: 5002 }),
    ),
    /registered canonical MASWE-managed worktree/i,
  );

  // Stale GitHub context (different baseSha or suspended association) -> rejected stale-context.
  const staleFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-stale-ctx-");
  const staleResult = await commitRunApproval(
    staleFixture.store,
    makeGitHubInput(staleFixture.run, "brainstorm", {
      commentId: 5003,
      githubContext: { baseSha: "9".repeat(40) },
    }),
  );
  assert.equal(staleResult.outcome, "rejected");
  assert.equal(staleResult.reason, "stale-context");
});

test("B1-11: rejects byte-identical replacement version bump, corrupted bytes, and invalid UTF-8 while throwing retryable on I/O unavailability", async (t) => {
  const { cwd, store, run } = await setupAssociatedIsolatedRun(t, "maswe-b1-artifact-checks-");

  // Wrong expected digest -> artifact-digest-mismatch
  const wrongDigest = await commitRunApproval(
    store,
    makeGitHubInput(run, "brainstorm", {
      commentId: 6001,
      expectedArtifactSha256: "0".repeat(64),
    }),
  );
  assert.equal(wrongDigest.outcome, "rejected");
  assert.equal(wrongDigest.reason, "artifact-digest-mismatch");

  // Lossy-equivalent raw byte corruption -> artifact-digest-mismatch
  const withReplacement = await store.writeArtifact(run, "02-brainstorm.md", "before \uFFFD after\n");
  const updatedRun = await store.load(run.id);
  const replacementPath = path.join(cwd, withReplacement.path);
  const validBytes = await readFile(replacementPath);
  const idx = validBytes.indexOf(REPLACEMENT_CHARACTER);
  const corruptedBytes = Buffer.concat([
    validBytes.subarray(0, idx),
    Buffer.from([0xff]),
    validBytes.subarray(idx + REPLACEMENT_CHARACTER.length),
  ]);
  await writeFile(replacementPath, corruptedBytes);

  const corruptResult = await commitRunApproval(
    store,
    makeGitHubInput(updatedRun, "brainstorm", { commentId: 6002 }),
  );
  assert.equal(corruptResult.outcome, "rejected");
  assert.equal(corruptResult.reason, "artifact-digest-mismatch");

  // Invalid UTF-8 even when its digest matches reference.sha256 -> artifact-digest-mismatch
  const invalidUtf8Run = structuredClone(updatedRun);
  invalidUtf8Run.artifacts.find((artifact) => artifact.name === "02-brainstorm.md")!.sha256 =
    sha256Hex(corruptedBytes);
  await store.save(invalidUtf8Run);
  const invalidUtf8Saved = await store.load(run.id);
  const invalidUtf8Result = await commitRunApproval(
    store,
    makeGitHubInput(invalidUtf8Saved, "brainstorm", { commentId: 6005 }),
  );
  assert.equal(invalidUtf8Result.outcome, "rejected");
  assert.equal(invalidUtf8Result.reason, "artifact-digest-mismatch");

  // Byte-identical replacement at bumped version -> stale-run-version for old command
  await writeFile(replacementPath, validBytes);
  const beforeBump = await store.load(run.id);
  const beforeBumpInput = makeGitHubInput(beforeBump, "brainstorm", {
    commentId: 6003,
    expectedArtifactSha256: withReplacement.sha256,
  });
  const bumpedRef = await store.writeArtifact(beforeBump, "02-brainstorm.md", "before \uFFFD after\n");
  assert.equal(bumpedRef.sha256, withReplacement.sha256);
  const staleVersionResult = await commitRunApproval(store, beforeBumpInput);
  assert.equal(staleVersionResult.outcome, "rejected");
  assert.equal(staleVersionResult.reason, "stale-run-version");

  // Unavailable artifact file (ENOENT) -> throws retryable (not definitive rejection!)
  const latestRun = await store.load(run.id);
  await rm(path.join(cwd, bumpedRef.path));
  await assert.rejects(
    commitRunApproval(store, makeGitHubInput(latestRun, "brainstorm", { commentId: 6004 })),
    { code: "ENOENT" },
  );

  // Even when the repository pathname contains "digest mismatch", ENOENT stays retryable.
  const trickyPathFixture = await setupAssociatedIsolatedRun(
    t,
    "maswe-b1-digest mismatch-path-",
  );
  const trickyRef = trickyPathFixture.run.artifacts.find(
    (artifact) => artifact.name === "02-brainstorm.md",
  )!;
  await rm(path.join(trickyPathFixture.cwd, trickyRef.path));
  await assert.rejects(
    commitRunApproval(
      trickyPathFixture.store,
      makeGitHubInput(trickyPathFixture.run, "brainstorm", { commentId: 6006 }),
    ),
    { code: "ENOENT" },
  );
});

test("B1-16: competing approvals and local-vs-remote race under deterministic barriers yield one applied and one stale-run-version", async (t) => {
  const { store, run } = await setupAssociatedIsolatedRun(t, "maswe-b1-competing-");
  const firstEntered = makeDeferred();
  const releaseFirst = makeDeferred();

  const inputA = makeGitHubInput(run, "brainstorm", { commentId: 7001 });
  const inputB = makeGitHubInput(run, "brainstorm", { commentId: 7002 });

  const firstPromise = commitRunApproval(store, inputA, {
    afterAuthoritativeReload: async () => {
      firstEntered.resolve();
      await withDeadline(releaseFirst.promise, "release first approval");
    },
  });

  await withDeadline(firstEntered.promise, "first approval entered target fence");
  const secondPromise = commitRunApproval(store, inputB);
  releaseFirst.resolve();

  const [resA, resB] = await withDeadline(
    Promise.all([firstPromise, secondPromise]),
    "both competing approvals settle",
  );
  assert.equal(resA.outcome, "applied");
  assert.equal(resB.outcome, "rejected");
  assert.equal(resB.reason, "stale-run-version");

  const replayA = await commitRunApproval(store, inputA);
  assert.equal(replayA.outcome, "already-applied");
  assert.equal(replayA.eventId, resA.eventId);

  const authoritative = await store.load(run.id);
  assert.equal(
    authoritative.events.filter((event) => event.type === "APPROVE_BRAINSTORM").length,
    1,
  );

  // Store-level CAS version conflict during applyEvent deterministically settles as stale-run-version.
  const casFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-cas-conflict-");
  class ConcurrentWriterStore extends DelegatingStore {
    private bumped = false;
    override async applyEvent(
      candidate: RunRecord,
      type: Parameters<RunStore["applyEvent"]>[1],
      actor: string,
      details?: Record<string, unknown>,
    ): Promise<RunRecord> {
      if (!this.bumped) {
        this.bumped = true;
        const concurrent = await this.inner.load(candidate.id);
        await this.inner.save(concurrent);
      }
      return this.inner.applyEvent(candidate, type, actor, details);
    }
  }
  const casResult = await commitRunApproval(
    new ConcurrentWriterStore(casFixture.store),
    makeGitHubInput(casFixture.run, "brainstorm", { commentId: 7003 }),
  );
  assert.equal(casResult.outcome, "rejected");
  assert.equal(casResult.reason, "stale-run-version");

  // Local CLI approve vs remote commitRunApproval race: exactly one commits.
  const raceFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-local-vs-remote-");
  const remoteEntered = makeDeferred();
  const releaseRemote = makeDeferred();
  const remotePromise = commitRunApproval(
    raceFixture.store,
    makeGitHubInput(raceFixture.run, "brainstorm", { commentId: 7004 }),
    {
      afterAuthoritativeReload: async () => {
        remoteEntered.resolve();
        await withDeadline(releaseRemote.promise, "release remote approval in local race");
      },
    },
  );
  await withDeadline(remoteEntered.promise, "remote approval entered target fence");
  const localPromise = raceFixture.orchestrator.approve(raceFixture.run.id, "brainstorm");
  releaseRemote.resolve();
  const remoteOutcome = await withDeadline(remotePromise, "remote outcome in local race");
  assert.equal(remoteOutcome.outcome, "applied");
  await assert.rejects(localPromise, /version mismatch|Cannot approve/i);
  assert.equal(
    (await raceFixture.store.load(raceFixture.run.id)).events.filter(
      (event) => event.type === "APPROVE_BRAINSTORM",
    ).length,
    1,
  );
});

test("B1-17/B1-19: concurrent cancel/supersede rejects stale approval, held runTargetLease reuses fence without deadlock, and contradictory receipt fails closed", async (t) => {
  const { cwd, store, run } = await setupAssociatedIsolatedRun(t, "maswe-b1-cancel-lease-");

  // Supersede wins behind deterministic store barrier -> queued approval returns run-superseded.
  const supersedeFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-supersede-race-");
  const supersedeHoldingFence = makeDeferred();
  const releaseSupersede = makeDeferred();
  class SupersedeBarrierStore extends DelegatingStore {
    private paused = false;
    override async applyEvent(
      candidate: RunRecord,
      type: Parameters<RunStore["applyEvent"]>[1],
      actor: string,
      details?: Record<string, unknown>,
    ): Promise<RunRecord> {
      if (type === "CANCEL" && !this.paused) {
        this.paused = true;
        supersedeHoldingFence.resolve();
        await withDeadline(releaseSupersede.promise, "release supersede CANCEL inside fence");
      }
      return this.inner.applyEvent(candidate, type, actor, details);
    }
  }
  const barrierStore = new SupersedeBarrierStore(supersedeFixture.store);
  const barrierOrchestrator = new Orchestrator(
    supersedeFixture.cwd,
    testConfig(true),
    new MockRuntime(),
    barrierStore,
  );
  const supersedePromise = barrierOrchestrator.supersede(supersedeFixture.run.id);
  await withDeadline(supersedeHoldingFence.promise, "supersede entered run target fence");
  const pendingApproval = commitRunApproval(
    supersedeFixture.store,
    makeGitHubInput(supersedeFixture.run, "brainstorm", { commentId: 8001 }),
  );
  releaseSupersede.resolve();
  const replacement = await withDeadline(supersedePromise, "supersede completed");
  if (replacement.workspace?.worktreePath) {
    supersedeFixture.trackWorktree(replacement.workspace.worktreePath);
  }

  const afterSupersede = await withDeadline(pendingApproval, "approval after supersede");
  assert.equal(afterSupersede.outcome, "rejected");
  assert.equal(afterSupersede.reason, "run-superseded");

  // Cancel wins before approval -> approval returns stale-run-version or wrong-state (never approves).
  const cancelFixture = await setupAssociatedIsolatedRun(t, "maswe-b1-cancel-race-");
  const cancelInput = makeGitHubInput(cancelFixture.run, "brainstorm", { commentId: 8004 });
  await cancelFixture.orchestrator.cancel(cancelFixture.run.id);
  const afterCancel = await commitRunApproval(cancelFixture.store, cancelInput);
  assert.equal(afterCancel.outcome, "rejected");
  assert.equal(afterCancel.reason, "stale-run-version");

  // Held runTargetLease reuse succeeds cleanly without recursive deadlock.
  const leaseInput = makeGitHubInput(run, "brainstorm", { commentId: 8002 });
  const leaseResult = await withDeadline(
    withRunMutationFence(cwd, run.id, "target", async (lease) =>
      commitRunApproval(store, leaseInput, {
        runTargetLease: lease,
      }),
    ),
    "commitRunApproval under held runTargetLease",
  );
  assert.equal(leaseResult.outcome, "applied");
  assert.equal(leaseResult.run.state, "DESIGNING");

  // Contradictory request sharing the committed semanticKey/requestIdentityDigest fails closed (B1-19).
  await assert.rejects(
    commitRunApproval(
      store,
      makeGitHubInput(run, "brainstorm", {
        commentId: 8002,
        expectedArtifactSha256: "f".repeat(64),
        actor: {
          semanticKey: leaseInput.actor.semanticKey,
          requestIdentityDigest: leaseInput.actor.requestIdentityDigest,
        },
      }),
    ),
    /Contradictory persisted approval receipt/i,
  );

  // Forged runTargetLease fails closed.
  const forgedLease: RunMutationLease = {
    repositoryPath: cwd,
    runId: run.id,
    role: "target",
    assertNoQueuedTargetMutation: async () => undefined,
  };
  await assert.rejects(
    commitRunApproval(store, makeGitHubInput(run, "brainstorm", { commentId: 8003 }), {
      runTargetLease: forgedLease,
    }),
    /Invalid target mutation lease/i,
  );
});
