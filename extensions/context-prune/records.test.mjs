import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRecordPointer, readTaskRecords, saveTaskRecords } from "./records.mjs";
import { assertPrivatePath } from "./test-support/privacy.mjs";

const documents = [{ title: "Work ledger", content: "Task-specific progress and unverified findings." }];

async function publicationFixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), "context-pointer-injection-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const index = await saveTaskRecords({ path: workspace }, "Original handoff", documents);
  const root = dirname(dirname(index));
  const original = await realpath(index);
  const next = join(root, randomUUID());
  await mkdir(next);
  for (const name of ["index.md", "handoff.md", "topic-01.md"]) await writeFile(join(next, name), "New handoff\n");
  return { workspace, index, root, original, next };
}

test("failed Windows publication rolls back without changing either immutable snapshot", async (t) => {
  const f = await publicationFixture(t);
  const pointer = createRecordPointer({ windows: true, renamePath: async (from, to) => {
    if (basename(from).startsWith(".current-")) throw new Error("Injected publication failure");
    return rename(from, to);
  } });
  await assert.rejects(pointer.publishCurrent(f.root, f.next), /Injected publication failure/);
  assert.equal(await realpath(f.index), f.original);
  assert.equal(await readFile(join(f.next, "handoff.md"), "utf8"), "New handoff\n");
  assert(!(await readdir(f.root)).some((name) => /^\.(current|previous)-/.test(name)));
});

test("a failed rollback retains one backup that a fresh reader safely restores", async (t) => {
  const f = await publicationFixture(t);
  const pointer = createRecordPointer({ windows: true, renamePath: async (from, to) => {
    if (/^\.(current|previous)-/.test(basename(from))) throw new Error("Injected rename/rollback failure");
    return rename(from, to);
  } });
  await assert.rejects(pointer.publishCurrent(f.root, f.next), /recoverable backup remains/);
  assert.equal((await readdir(f.root)).filter((name) => name.startsWith(".previous-")).length, 1);
  assert.equal(await createRecordPointer({ windows: true }).currentDirectory(f.root), dirname(f.original));
  assert.equal(await realpath(f.index), f.original);
  assert(!(await readdir(f.root)).some((name) => name.startsWith(".previous-")));
});

test("interrupted post-publication cleanup keeps the new pointer and retires only its backup", async (t) => {
  const f = await publicationFixture(t);
  const pointer = createRecordPointer({ windows: true, unlinkPath: async (path) => {
    if (basename(path).startsWith(".previous-")) throw new Error("Injected backup cleanup failure");
    return unlink(path);
  } });
  await assert.rejects(pointer.publishCurrent(f.root, f.next), /Injected backup cleanup failure/);
  await createRecordPointer({ windows: true }).recover(f.root);
  assert.equal(await realpath(f.index), join(f.next, "index.md"));
  assert.equal(await readFile(f.original, "utf8").then((value) => value.startsWith("# Task records")), true);
  assert(!(await readdir(f.root)).some((name) => name.startsWith(".previous-")));
});

test("recovery refuses ambiguous backups and foreign targets without following or deleting them", async (t) => {
  const f = await publicationFixture(t);
  const first = join(f.root, `.previous-${randomUUID()}`);
  const second = join(f.root, `.previous-${randomUUID()}`);
  await rename(dirname(f.index), first);
  await symlink(dirname(f.original), second, process.platform === "win32" ? "junction" : "dir");
  const pointer = createRecordPointer({ windows: true });
  await assert.rejects(pointer.recover(f.root), /Ambiguous interrupted/);
  await unlink(second);
  await unlink(first);
  await symlink(f.workspace, first, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(pointer.recover(f.root), /Invalid current task-record target/);
  assert.equal(await readlink(first), f.workspace);
  assert.equal(await readFile(f.original, "utf8").then((value) => value.startsWith("# Task records")), true);
});

test("an interrupted Windows pointer displacement recovers the sole intact backup", { skip: process.platform !== "win32" }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-recovery-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const index = await saveTaskRecords({ path: workspace }, "Original handoff", documents);
  const original = await readTaskRecords({ path: workspace }, index);
  await rename(dirname(index), join(dirname(dirname(index)), ".previous-00000000-0000-4000-8000-000000000001"));
  assert.deepEqual(await readTaskRecords({ path: workspace }, index), original);
  assert.equal(await readFile(join(dirname(index), "handoff.md"), "utf8"), "Original handoff\n");
});

test("stable handoff migrates a legacy snapshot without rewriting its evidence", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const index = await saveTaskRecords({ path: workspace }, "First handoff", documents);
    const root = dirname(dirname(index));
    const original = await realpath(index);
    const originalContent = await readFile(original, "utf8");
    await unlink(dirname(index));
    const updated = await saveTaskRecords({ path: workspace }, "Updated handoff", documents, original);
    assert.equal(updated, index);
    assert.match(await readFile(join(dirname(index), "handoff.md"), "utf8"), /Updated handoff/);
    assert((await readFile(updated, "utf8")).includes(original));
    assert.equal(await readFile(original, "utf8"), originalContent);
    await assertPrivatePath(await realpath(dirname(updated)), true);
    await assertPrivatePath(updated);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("invalid current pointer cannot be followed into another workspace", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const root = join(workspace, "files", "context-prune-records");
    await mkdir(root, { recursive: true });
    const target = join(workspace, "files", "other-session");
    await mkdir(target);
    await symlink(target, join(root, "current"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(saveTaskRecords({ path: workspace }, "Handoff", documents,
      join(root, "current", "index.md")), /Invalid current task-record target/);
    await assert.rejects(readTaskRecords({ path: workspace }, join(root, "current", "index.md")),
      /Invalid current task-record target/);
    assert.equal(await readlink(join(root, "current")), target);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("repeated record publication keeps both stable paths on one immutable snapshot", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "context-records-"));
  try {
    const first = await saveTaskRecords({ path: workspace }, "First handoff", documents);
    const firstSnapshot = await realpath(first);
    const original = await readTaskRecords({ path: workspace }, first);
    const second = await saveTaskRecords({ path: workspace }, "Second handoff", documents, first);
    assert.equal(second, first);
    const current = await readTaskRecords({ path: workspace }, second);
    assert.equal(current.find((file) => file.name === "handoff.md").content, "Second handoff\n");
    const root = dirname(dirname(second));
    assert.deepEqual(await readTaskRecords({ path: workspace }, firstSnapshot), original);
    assert((await readFile(second, "utf8")).includes(firstSnapshot));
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
    await assert.rejects(saveTaskRecords({ path: workspace }, "New handoff", documents), /EISDIR|ENOTEMPTY|EEXIST|must be a symbolic link/);
    assert.equal(await readFile(join(current, "handoff.md"), "utf8"), "Existing user-owned record");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
