import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { GitHubDeliveryInbox } from "../src/github/delivery-inbox.ts";
import type { GitHubInternalEvent } from "../src/github/types.ts";

const RECEIVED_AT = "2026-12-01T00:00:00.000Z";
const BODY_DIGEST = `sha256:${"a".repeat(64)}`;
const INJECTED = /simulated state-directory sync failure/;

function event(deliveryId: string): GitHubInternalEvent {
  return {
    eventId: deliveryId,
    type: "push",
    repositoryId: 1308655205,
    repository: "owner/repo",
    installationId: 44,
    headSha: "sha",
    branch: "feature",
    receivedAt: RECEIVED_AT,
  };
}

function enqueueInput(deliveryId: string) {
  return {
    deliveryId,
    eventName: "push",
    receivedAt: RECEIVED_AT,
    rawBodyDigest: BODY_DIGEST,
    event: event(deliveryId),
  };
}

function inboxPaths(root: string, deliveryId: string) {
  const hash = createHash("sha256").update(deliveryId).digest("hex");
  const prefix = hash.slice(0, 2);
  const stateDirectory = path.join(root, "inbox", "state", prefix, hash);
  return {
    stateDirectory,
    statePath: path.join(stateDirectory, "state.json"),
    markerPath: path.join(root, "inbox", "queue", prefix, `${hash}.queued`),
  };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function visibleStatus(statePath: string): Promise<unknown> {
  return (JSON.parse(await readFile(statePath, "utf8")) as { status: unknown }).status;
}

async function temporaryRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "maswe-gh-b1-inbox-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return root;
}

/**
 * Real directory syncs, with a switchable fault on one delivery's state directory. `writeState`
 * syncs that exact directory only after its rename, so a fault there always leaves the new
 * `state.json` pathname-visible without proven crash durability.
 */
function faultableStateSync(paths: ReturnType<typeof inboxPaths>) {
  const control = {
    failing: false,
    /** Whether the queue marker still existed at each successful state-directory sync. */
    markerPresentAtSync: [] as boolean[],
    syncDirectory: async (directoryPath: string): Promise<void> => {
      if (directoryPath === paths.stateDirectory) {
        if (control.failing) throw new Error("simulated state-directory sync failure");
        control.markerPresentAtSync.push(await exists(paths.markerPath));
      }
      const handle = await open(directoryPath, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
  };
  return control;
}

/** Leaves a visible `completed` record whose post-rename directory sync failed, marker intact. */
async function completeWithFailedDirectorySync(root: string, deliveryId: string) {
  const paths = inboxPaths(root, deliveryId);
  const sync = faultableStateSync(paths);
  const inbox = new GitHubDeliveryInbox(root, { syncDirectory: sync.syncDirectory });
  assert.equal((await inbox.enqueue(enqueueInput(deliveryId))).outcome, "enqueued");
  const claimed = await inbox.claimNext(Date.now() + 1);
  assert.equal(claimed?.record.deliveryId, deliveryId);
  const leaseId = claimed!.record.leaseId;

  sync.failing = true;
  await assert.rejects(inbox.complete(deliveryId, leaseId), INJECTED);
  assert.equal(await visibleStatus(paths.statePath), "completed");
  assert.equal(await exists(paths.markerPath), true);
  sync.markerPresentAtSync.length = 0;
  return { inbox, leaseId, paths, sync };
}

test("complete() fast path reports success only after the visible completion is directory-synced", async (t) => {
  const root = await temporaryRoot(t);
  const deliveryId = "complete-fast-path";
  const { inbox, leaseId, paths, sync } = await completeWithFailedDirectorySync(root, deliveryId);

  await assert.rejects(inbox.complete(deliveryId, leaseId), INJECTED);
  assert.equal(await exists(paths.markerPath), true);

  sync.failing = false;
  assert.equal(await inbox.complete(deliveryId, leaseId), true);
  assert.deepEqual(sync.markerPresentAtSync, [true]);
  assert.equal(await exists(paths.markerPath), false);
  assert.equal(await inbox.pendingCount(), 0);
});

test("claimNextPage() keeps a completed delivery's queue marker until its state directory is synced", async (t) => {
  const root = await temporaryRoot(t);
  const { inbox, paths, sync } = await completeWithFailedDirectorySync(root, "claim-page-marker");

  await assert.rejects(inbox.claimNextPage(Date.now() + 1), INJECTED);
  assert.equal(await exists(paths.markerPath), true);

  sync.failing = false;
  assert.equal((await inbox.claimNextPage(Date.now() + 1)).claimed, undefined);
  assert.deepEqual(sync.markerPresentAtSync, [true]);
  assert.equal(await exists(paths.markerPath), false);
});

// "inbox-startup" is a valid delivery ID and also the startup scan's own journal key, so fencing
// that delivery inside the scan would wait on itself until the journal timeout.
for (const deliveryId of ["startup-marker", "inbox-startup"]) {
  test(`startup keeps the queue marker of completed delivery ${deliveryId} until its state directory is synced`, async (t) => {
    const root = await temporaryRoot(t);
    const { paths, sync } = await completeWithFailedDirectorySync(root, deliveryId);

    const restarted = new GitHubDeliveryInbox(root, { syncDirectory: sync.syncDirectory });
    await assert.rejects(restarted.initialize(), INJECTED);
    assert.equal(await exists(paths.markerPath), true);

    sync.failing = false;
    await restarted.initialize();
    assert.deepEqual(sync.markerPresentAtSync, [true]);
    assert.equal(await exists(paths.markerPath), false);
  });
}

test("startup does not re-sync completed deliveries that have no queue marker", async (t) => {
  const root = await temporaryRoot(t);
  const deliveryId = "settled-tombstone";
  const paths = inboxPaths(root, deliveryId);
  const inbox = new GitHubDeliveryInbox(root);
  await inbox.enqueue(enqueueInput(deliveryId));
  const claimed = await inbox.claimNext(Date.now() + 1);
  assert.equal(await inbox.complete(deliveryId, claimed!.record.leaseId), true);
  assert.equal(await exists(paths.markerPath), false);

  const sync = faultableStateSync(paths);
  await new GitHubDeliveryInbox(root, { syncDirectory: sync.syncDirectory }).initialize();
  assert.deepEqual(sync.markerPresentAtSync, []);
});

test("startup keeps the queue marker of a delivery requeued after the startup scan read it", async (t) => {
  const root = await temporaryRoot(t);
  const deliveryId = "requeued-during-startup";
  const paths = inboxPaths(root, deliveryId);
  const deliveriesRoot = path.join(root, "deliveries");
  await mkdir(deliveriesRoot, { recursive: true });
  await writeFile(path.join(deliveriesRoot, `${deliveryId}.json.claim`), "");
  const receiver = new GitHubDeliveryInbox(root);
  await receiver.initialize();
  assert.equal(await visibleStatus(paths.statePath), "awaiting-redelivery");

  // The startup scan has already opened the old record when the redelivery replaces it.
  let requeued = false;
  const restarted = new GitHubDeliveryInbox(root, {
    afterStateStat: async (statePath) => {
      if (requeued || statePath !== paths.statePath) return;
      requeued = true;
      assert.equal((await receiver.enqueue(enqueueInput(deliveryId))).outcome, "enqueued");
    },
  });
  await restarted.initialize();

  assert.equal(requeued, true);
  assert.equal(await visibleStatus(paths.statePath), "queued");
  assert.equal(await exists(paths.markerPath), true);
  assert.equal((await restarted.claimNext(Date.now() + 1))?.record.deliveryId, deliveryId);
});
