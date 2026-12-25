import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { FileRunStore, migrateRunRecord } from "../src/store.ts";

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
        // Intentionally omitting workspaceContext and adding an unknown field.
        extraField: "must-fail",
      },
    },
  });
  assert.throws(() => migrateRunRecord(tampered), /approvalReceipt|unsupported|workspaceContext/i);
});
