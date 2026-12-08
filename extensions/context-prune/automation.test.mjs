import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAutomation, readResume, writeAutomation, writeResume } from "./automation.mjs";
import { assertPrivatePath } from "./test-support/privacy.mjs";

test("automation and resume state remain private through native atomic file replacement", async (t) => {
  const path = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), ".automation-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const workspace = { path };
  const sessionId = "owned-session";
  const state = { version: 1, sessionId, enabled: true, armed: true, baseline: 300, limit: 1000 };
  await writeAutomation(workspace, state);
  assert.deepEqual(await readAutomation(workspace, sessionId), state);
  state.baseline = 600;
  await writeAutomation(workspace, state);
  assert.deepEqual(await readAutomation(workspace, sessionId), state);
  const resume = { version: 1, sessionId, pending: true, clearEventId: "clear", hash: "a".repeat(64) };
  await writeResume(workspace, resume);
  resume.pending = false;
  await writeResume(workspace, resume);
  assert.deepEqual(await readResume(workspace, sessionId), resume);
  const root = join(path, "files", "context-prune-records");
  await assertPrivatePath(root, true);
  await assertPrivatePath(join(root, "automation.json"));
  await assertPrivatePath(join(root, "resume.json"));
});
