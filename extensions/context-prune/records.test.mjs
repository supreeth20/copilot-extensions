import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readTaskRecords, saveTaskRecords } from "./records.mjs";

const documents = [{ title: "Work ledger", content: "Task-specific progress and unverified findings." }];

test("stable handoff migrates a legacy snapshot without rewriting its evidence", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const index = await saveTaskRecords({ path: workspace }, "First handoff", documents);
    const root = dirname(dirname(index));
    const original = join(root, await readlink(dirname(index)), "index.md");
    const originalContent = await readFile(original, "utf8");
    await unlink(dirname(index));
    const updated = await saveTaskRecords({ path: workspace }, "Updated handoff", documents, original);
    assert.equal(updated, index);
    assert.match(await readFile(join(dirname(index), "handoff.md"), "utf8"), /Updated handoff/);
    assert((await readFile(updated, "utf8")).includes(original));
    assert.equal(await readFile(original, "utf8"), originalContent);
    assert.equal((await stat(dirname(updated))).mode & 0o777, 0o700);
    assert.equal((await stat(updated)).mode & 0o777, 0o600);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("invalid current pointer cannot be followed into another workspace", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const root = join(workspace, "files", "context-prune-records");
    await mkdir(root, { recursive: true });
    await symlink("../other-session", join(root, "current"));
    await assert.rejects(saveTaskRecords({ path: workspace }, "Handoff", documents,
      join(root, "current", "index.md")), /Invalid current task-record target/);
    await assert.rejects(readTaskRecords({ path: workspace }, join(root, "current", "index.md")),
      /Invalid current task-record target/);
    assert.equal(await readlink(join(root, "current")), "../other-session");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("previous record files cannot be redirected outside the session", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const index = await saveTaskRecords({ path: workspace }, "Handoff", documents);
    const topic = join(dirname(index), "topic-01.md");
    await unlink(topic);
    await symlink("/etc/hosts", topic);
    await assert.rejects(readTaskRecords({ path: workspace }, index), /Invalid previous task-record file/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("publication failure leaves an existing current directory untouched", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const current = join(workspace, "files", "context-prune-records", "current");
    await mkdir(current, { recursive: true });
    await writeFile(join(current, "handoff.md"), "Existing user-owned record");
    await assert.rejects(saveTaskRecords({ path: workspace }, "New handoff", documents), /EISDIR|ENOTEMPTY|EEXIST/);
    assert.equal(await readFile(join(current, "handoff.md"), "utf8"), "Existing user-owned record");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
