import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { DurableFileOptions } from "../src/durable-file.ts";
import { FileRunStore } from "../src/store.ts";

const ARTIFACT = "02-brainstorm.md";
const REPLACEMENT_CHARACTER = Buffer.from("\uFFFD", "utf8");

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function temporaryDirectory(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "maswe-b1-artifact-"));
  t.after(async () => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

async function runFixture(t: TestContext, options: DurableFileOptions = {}) {
  const cwd = await temporaryDirectory(t);
  const store = new FileRunStore(cwd, options);
  const run = await store.create("B1 artifact", "B1 artifact", DEFAULT_CONFIG);
  const runDirectory = path.join(store.root, run.id);
  return { cwd, store, run, runDirectory, runPath: path.join(runDirectory, "run.json") };
}

async function artifactFixture(t: TestContext, content: string) {
  const fixture = await runFixture(t);
  const reference = await fixture.store.writeArtifact(fixture.run, ARTIFACT, content);
  return { ...fixture, reference, artifactPath: path.join(fixture.cwd, reference.path) };
}

/** Replaces the encoded U+FFFD with a byte that is invalid UTF-8 but decodes to the same text. */
function corruptWithSameLossyText(bytes: Buffer): Buffer {
  const at = bytes.indexOf(REPLACEMENT_CHARACTER);
  assert.notEqual(at, -1);
  const corrupted = Buffer.concat([
    bytes.subarray(0, at),
    Buffer.from([0xff]),
    bytes.subarray(at + REPLACEMENT_CHARACTER.length),
  ]);
  assert.equal(corrupted.toString("utf8"), bytes.toString("utf8"));
  assert.notEqual(sha256(corrupted), sha256(bytes));
  return corrupted;
}

test("B1-11: a BOM-bearing artifact keeps its BOM and matches its raw-byte digest", async (t) => {
  const content = "\uFEFF# Brainstorm \u2013 na\u00EFve\n";
  const { store, run, reference, artifactPath } = await artifactFixture(t, content);

  assert.equal(sha256(await readFile(artifactPath)), reference.sha256);
  assert.equal(await store.readArtifact(run, ARTIFACT), content);
});

test("B1-11: byte corruption that decodes to the same text fails the digest check", async (t) => {
  const { store, run, artifactPath } = await artifactFixture(t, "before \uFFFD after\n");
  await writeFile(artifactPath, corruptWithSameLossyText(await readFile(artifactPath)));

  await assert.rejects(store.readArtifact(run, ARTIFACT), /digest mismatch/);
});

test("B1-11: invalid UTF-8 is rejected even when its digest matches the reference", async (t) => {
  const { store, run, artifactPath } = await artifactFixture(t, "before \uFFFD after\n");
  const corrupted = corruptWithSameLossyText(await readFile(artifactPath));
  await writeFile(artifactPath, corrupted);
  run.artifacts.find((artifact) => artifact.name === ARTIFACT)!.sha256 = sha256(corrupted);

  await assert.rejects(store.readArtifact(run, ARTIFACT), /02-brainstorm\.md is not valid UTF-8/);
});

test("B1-11: unavailable, symlinked, and escaping artifacts fail without returning content", async (t) => {
  const { cwd, store, run, reference, artifactPath } = await artifactFixture(t, "trusted\n");
  const moved = path.join(cwd, "moved.md");
  await rename(artifactPath, moved);
  await assert.rejects(store.readArtifact(run, ARTIFACT), { code: "ENOENT" });

  await symlink(moved, artifactPath);
  await assert.rejects(store.readArtifact(run, ARTIFACT), /must be an ordinary local file/);

  const escaping = structuredClone(run);
  escaping.artifacts.find((artifact) => artifact.name === ARTIFACT)!.path =
    `${path.posix.dirname(reference.path)}/../../../../moved.md`;
  await assert.rejects(
    store.readArtifact(escaping, ARTIFACT),
    /Artifact reference path '.*' is invalid/,
  );
});

test("B1-11: an uncertain publication is not adopted when its bytes differ but decode alike", async (t) => {
  let artifactDirectory = "";
  let artifactPath = "";
  let corrupted = false;
  const { store, run, runDirectory } = await runFixture(t, {
    syncDirectory: async (directoryPath) => {
      if (directoryPath === artifactDirectory && !corrupted) {
        corrupted = true;
        await writeFile(artifactPath, corruptWithSameLossyText(await readFile(artifactPath)));
        throw new Error("simulated artifact directory sync failure");
      }
      const handle = await open(directoryPath, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
  });
  artifactDirectory = path.join(runDirectory, "artifacts");
  artifactPath = path.join(artifactDirectory, "02-brainstorm.attempt-1.md");

  await assert.rejects(
    store.writeArtifact(run, ARTIFACT, "before \uFFFD after\n"),
    /published target content\/digest mismatch/,
  );
  assert.deepEqual((await store.load(run.id)).artifacts, []);
});

test("B1-08: probeRunPresence reports a valid run as present", async (t) => {
  const { store, run } = await runFixture(t);
  assert.equal(await store.probeRunPresence(run.id), "present");
});

test("B1-08: probeRunPresence reports absent only for a missing run under ordinary parents", async (t) => {
  const { store, run, runDirectory } = await runFixture(t);
  await rm(runDirectory, { recursive: true });
  assert.equal(await store.probeRunPresence(run.id), "absent");
  await assert.rejects(store.probeRunPresence("../escape"), /Invalid run id/);
});

test("B1-08: probeRunPresence reports missing or replaced store parents as unsettled", async (t) => {
  const cwd = await temporaryDirectory(t);
  const store = new FileRunStore(cwd);
  const stateDirectory = path.join(cwd, ".maswe");
  assert.equal(await store.probeRunPresence("missing-run"), "unsettled");

  await mkdir(stateDirectory);
  assert.equal(await store.probeRunPresence("missing-run"), "unsettled");

  const elsewhere = path.join(cwd, "elsewhere");
  await mkdir(elsewhere);
  await symlink(elsewhere, store.root);
  assert.equal(await store.probeRunPresence("missing-run"), "unsettled");

  await rm(store.root);
  await mkdir(store.root);
  assert.equal(await store.probeRunPresence("missing-run"), "absent");
});

test("B1-08: probeRunPresence reports a damaged run as unsettled", async (t) => {
  const damage: Record<string, (fixture: Awaited<ReturnType<typeof runFixture>>) => Promise<void>> = {
    "run directory is a symlink": async ({ cwd, runDirectory }) => {
      const moved = path.join(cwd, "moved-run");
      await rename(runDirectory, moved);
      await symlink(moved, runDirectory);
    },
    "run directory is a file": async ({ runDirectory }) => {
      await rm(runDirectory, { recursive: true });
      await writeFile(runDirectory, "not a directory");
    },
    "run.json is missing": async ({ runPath }) => rm(runPath),
    "run.json is corrupt": async ({ runPath }) => writeFile(runPath, "{"),
    "run.json is oversized": async ({ runPath }) =>
      writeFile(runPath, `${await readFile(runPath, "utf8")}${" ".repeat(1024 * 1024)}`),
    "run.json belongs to another run": async ({ run, runPath }) =>
      writeFile(runPath, JSON.stringify({ ...run, id: "another-run" })),
  };
  for (const [name, apply] of Object.entries(damage)) {
    await t.test(name, async (t) => {
      const fixture = await runFixture(t);
      await apply(fixture);
      assert.equal(await fixture.store.probeRunPresence(fixture.run.id), "unsettled");
    });
  }
});

test("B1-15: confirmRunDurability syncs the run directory and every entry leading to it", async (t) => {
  const synced: string[] = [];
  let failingDirectory: string | undefined;
  const { cwd, store, run, runDirectory } = await runFixture(t, {
    syncDirectory: async (directoryPath) => {
      if (directoryPath === failingDirectory) throw new Error("simulated directory sync failure");
      synced.push(directoryPath);
    },
  });
  // Creating a run syncs only its own directory, so a crash could still lose the entry for it.
  const required = [runDirectory, store.root, path.dirname(store.root), cwd];

  synced.length = 0;
  await store.confirmRunDurability(run.id);
  assert.deepEqual([...synced].sort(), [...required].sort());

  for (const directoryPath of required) {
    failingDirectory = directoryPath;
    await assert.rejects(
      store.confirmRunDurability(run.id),
      /simulated directory sync failure/,
      directoryPath,
    );
  }
});

test("B1-15: confirmRunDurability rejects a missing or replaced run directory", async (t) => {
  const synced: string[] = [];
  const { cwd, store, run, runDirectory } = await runFixture(t, {
    syncDirectory: async (directoryPath) => {
      synced.push(directoryPath);
    },
  });
  synced.length = 0;
  const moved = path.join(cwd, "moved-run");
  await rename(runDirectory, moved);
  await assert.rejects(store.confirmRunDurability(run.id), { code: "ENOENT" });
  await symlink(moved, runDirectory);
  await assert.rejects(store.confirmRunDurability(run.id), /must be an ordinary local directory/);
  assert.deepEqual(synced, []);
});
