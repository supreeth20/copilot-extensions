import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { securePrivatePath } from "./privacy.mjs";

function directory(workspace) {
  if (!workspace?.path || !isAbsolute(workspace.path)) {
    throw new Error("A local session workspace is required for automatic handoffs");
  }
  return join(workspace.path, "files", "context-prune-records");
}

export async function readAutomation(workspace, sessionId) {
  const root = directory(workspace);
  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Invalid task-record directory");
    const path = join(root, "automation.json");
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Invalid automatic handoff state file");
    const state = JSON.parse(await readFile(path, "utf8"));
    if (Object.keys(state).sort().join(",") !== "armed,baseline,enabled,limit,sessionId,version" ||
        state.version !== 1 || state.sessionId !== sessionId || typeof state.enabled !== "boolean" ||
        typeof state.armed !== "boolean" ||
        !Number.isFinite(state.baseline) || state.baseline < 0 ||
        !Number.isFinite(state.limit) || state.limit < 0) {
      throw new Error("Invalid session-scoped automatic handoff state");
    }
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, sessionId, enabled: false, armed: false, baseline: 0, limit: 0 };
    throw error;
  }
}

export async function writeAutomation(workspace, state) {
  await writeState(workspace, "automation", state);
}

async function writeState(workspace, name, state) {
  const root = directory(workspace);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid task-record directory");
  await securePrivatePath(root, true);
  const path = join(root, `${name}.json`);
  const temporary = join(root, `.${name}-${randomUUID()}.json`);
  const content = JSON.stringify(state);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await securePrivatePath(temporary);
    await rename(temporary, path);
    if (await readFile(path, "utf8") !== content) throw new Error("Automatic handoff state readback failed");
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function readResume(workspace, sessionId) {
  const root = directory(workspace);
  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Invalid task-record directory");
    const path = join(root, "resume.json");
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Invalid automatic resume state file");
    const state = JSON.parse(await readFile(path, "utf8"));
    if (Object.keys(state).sort().join(",") !== "clearEventId,hash,pending,sessionId,version" ||
        state.version !== 1 || state.sessionId !== sessionId || typeof state.pending !== "boolean" ||
        typeof state.clearEventId !== "string" || !state.clearEventId ||
        typeof state.hash !== "string" || !/^[a-f0-9]{64}$/.test(state.hash)) {
      throw new Error("Invalid session-scoped automatic resume state");
    }
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeResume(workspace, state) {
  await writeState(workspace, "resume", state);
}

export function automationAction(state, usage) {
  if (!state.enabled || !usage || !Number.isFinite(usage.currentTokens) ||
      !Number.isFinite(usage.tokenLimit) || usage.currentTokens < 0 || usage.tokenLimit <= 0) return undefined;
  if (usage.currentTokens / usage.tokenLimit >= 0.8) return state.armed ? "compact" : undefined;
  const baseline = state.limit === usage.tokenLimit ? state.baseline : 0;
  if ((usage.currentTokens - baseline) / usage.tokenLimit >= 0.3) return "update";
  return undefined;
}
