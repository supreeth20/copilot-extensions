import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  conversation, TRANSCRIPT_END, TRANSCRIPT_START,
} from "../../extensions/context-prune/context.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sdkPath = process.env.COPILOT_EVAL_SDK ??
  "C:\\Users\\sparapati\\AppData\\Local\\copilot\\pkg\\win32-x64\\1.0.122-1\\copilot-sdk\\index.js";
const cliPath = process.env.COPILOT_EVAL_CLI ??
  "C:\\Program Files\\Microsoft VS Code\\bin\\copilot-shim\\copilot.exe";
const sdkDirectory = dirname(sdkPath);
const extensionPath = resolve(here, "..", "..", "extensions", "context-prune", "extension.mjs");
const { CopilotClient, RuntimeConnection } = await import(pathToFileURL(sdkPath).href);
const root = join(here, ".runs", `active-handoff-${randomUUID()}`);
const home = join(root, "home");
const workspace = join(root, "workspace");
const temp = join(root, "temp");
const oldMarker = `OLD_${randomUUID().replaceAll("-", "")}`;
const newMarker = `NEW_${randomUUID().replaceAll("-", "")}`;
const finalMarker = `FINAL_${randomUUID().replaceAll("-", "")}`;
const report = {
  result: "running", model: "gpt-6-luna", root,
  checks: {}, events: [], snapshots: {}, errors: [], cleanupErrors: [],
};
const reportPath = join(root, "report.json");
const writeReport = async () => writeFile(reportPath, JSON.stringify(report, null, 2));
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function waitForExtension(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const listing = await session.rpc.extensions.list();
    const entry = listing.extensions.find((item) => item.source === "explicit") ?? listing.extensions[0];
    if (entry?.status === "running") return { listing, entry };
    if (entry?.status === "failed") {
      throw new Error(`The production extension process failed to start; inspect its extension log: ${entry.logPath ?? "unavailable"}`);
    }
    await delay(250);
  }
  throw new Error("The production extension process did not become ready within 60 seconds");
}
let client;
let session;
const recoveryReads = new Map();
let progressActionCount = 0;
let finishActionCount = 0;
let mainPromptCount = 0;
let snapshotsCaptured = false;

async function captureSnapshots(events) {
  const clears = events.filter((event) => event.type === "session.context_cleared" && !event.agentId);
  if (!clears.length) return;
  const checkpoints = (await session.rpc.workspaces.listCheckpoints()).checkpoints
    .sort((left, right) => left.number - right.number).slice(-clears.length);
  const checkpointSnapshots = [];
  if (checkpoints.length !== clears.length) throw new Error("Checkpoint count does not match the recorded clears");
  for (let index = 0; index < clears.length; index++) {
    const clear = clears[index];
    const candidate = checkpoints[index];
    const checkpoint = await session.rpc.workspaces.readCheckpoint({ number: candidate.number });
    if (hash(checkpoint.content) !== hash(clear.data.initialMessage)) {
      throw new Error(`Checkpoint ${candidate.number} does not match context clear ${clear.id}`);
    }
    checkpointSnapshots.push({ eventId: clear.id, checkpointNumber: candidate.number, content: checkpoint.content });
  }
  const index = conversation(events).taskRecordIndex;
  let taskRecords = [];
  if (index) {
    const indexContent = await readFile(index, "utf8");
    const linkedPaths = [...indexContent.matchAll(/^\s*-\s+"[^"]+"\s*:\s*(.+?\.md)\s*$/gm)]
      .map(([, path]) => path.trim());
    if (!linkedPaths.length || linkedPaths.length > 8) {
      throw new Error("The task-record index did not contain a bounded set of exact document paths");
    }
    taskRecords = [
      { name: "index.md", path: index, content: indexContent },
      ...await Promise.all(linkedPaths.map(async (path) => ({
        name: basename(path), path, content: await readFile(path, "utf8"),
      }))),
    ];
  }
  report.snapshots = {
    checkpoints: checkpointSnapshots,
    taskRecordIndex: index ?? null,
    taskRecords,
  };
  snapshotsCaptured = true;
  await writeReport();
}

function completedToolCalls(events, toolName) {
  const starts = events.filter((event) => event.type === "tool.execution_start" &&
    event.data.toolName === toolName);
  return starts.map((start) => ({
    start,
    startIndex: events.indexOf(start),
    completion: events.find((event) => event.type === "tool.execution_complete" &&
      event.data.toolCallId === start.data.toolCallId),
  })).filter((call) => call.completion?.data.success === true)
    .map((call) => ({ ...call, completeIndex: events.indexOf(call.completion) }));
}

function toolArguments(start) {
  return start.data.arguments ?? start.data.input ?? {};
}

async function verifyBuiltinRecoveryReads(events, phase, expectedMarker, actionToolName, actionCallId) {
  const clearEvents = events.filter((event) => event.type === "session.context_cleared" && !event.agentId);
  const clearEvent = clearEvents[phase];
  const clearIndex = events.indexOf(clearEvent);
  if (clearIndex < 0) throw new Error("Built-in recovery reads occurred before the actual context clear");
  await captureSnapshots(events);
  const checkpoint = report.snapshots.checkpoints?.[phase];
  const checkpointFiles = (await session.rpc.workspaces.listCheckpoints()).checkpoints;
  const checkpointFile = checkpointFiles.find((entry) => entry.number === checkpoint?.checkpointNumber)?.filename;
  if (!checkpointFile) throw new Error("Cannot identify the workspace checkpoint behind the native recovery pointer");
  const sessionWorkspace = await session.rpc.workspaces.getWorkspace();
  const checkpointPath = join(sessionWorkspace.path, "checkpoints", checkpointFile);
  const indexPath = report.snapshots.taskRecordIndex;
  if (!indexPath) throw new Error("The applied replacement has no task-record index");
  const records = report.snapshots.taskRecords ?? [];
  const expectedFiles = [checkpointPath, ...records.map(({ path }) => path)];
  const pointers = completedToolCalls(events, "session_artifacts").filter(({ start, completeIndex }) =>
    completeIndex > clearIndex && toolArguments(start).operation === "read" &&
    toolArguments(start).path === "checkpoint.md");
  if (!pointers.length) throw new Error("The model did not use built-in session_artifacts.read on checkpoint.md");
  const fileReads = completedToolCalls(events, "view").filter(({ start, completeIndex }) => {
    const args = toolArguments(start);
    const path = args.path ?? args.filePath ?? args.file;
    const actionStart = events.findIndex((event) => event.type === "tool.execution_start" &&
      event.data.toolName === actionToolName && event.data.toolCallId === actionCallId);
    return completeIndex > clearIndex && completeIndex < actionStart &&
      expectedFiles.some((expected) => path === expected);
  });
  const readPaths = new Set(fileReads.map(({ start }) => {
    const args = toolArguments(start);
    return args.path ?? args.filePath ?? args.file;
  }));
  for (const path of expectedFiles) {
    if (!readPaths.has(path)) throw new Error(`The built-in view tool did not read recovery file ${path}`);
  }
  if (pointers.at(-1).completeIndex >= Math.min(...fileReads.map(({ startIndex }) => startIndex))) {
    throw new Error("The model did not read the native recovery pointer before opening its referenced files");
  }
  const checkpointContent = await readFile(checkpointPath, "utf8");
  if (hash(checkpointContent) !== hash(events[clearIndex].data.initialMessage)) {
    throw new Error("The built-in file reader did not target the exact replacement that was cleared");
  }
  if (!records.some(({ content }) => content.includes(expectedMarker))) {
    throw new Error(`The indexed task records do not contain phase ${phase + 1}'s pending-action marker`);
  }
  const recoveryRead = {
    phase,
    clearEventId: clearEvent.id,
    checkpointNumber: checkpoint.checkpointNumber,
    checkpoint: checkpointContent,
    checkpointPath,
    taskRecordIndex: indexPath,
    pointerCallIds: pointers.map(({ start }) => start.data.toolCallId),
    fileCallIds: fileReads.map(({ start }) => start.data.toolCallId),
    files: [...readPaths],
  };
  report.events.push({
    event: "builtin-recovery-read",
    phase,
    clearEventId: recoveryRead.clearEventId,
    checkpointPath, taskRecordIndex: indexPath, files: [...readPaths],
  });
  recoveryReads.set(phase, recoveryRead);
  report.checks.nativeCheckpointPointerRead = true;
  report.checks.builtinFileReadsVerified = true;
  await writeReport();
}

await mkdir(home, { recursive: true });
await mkdir(workspace, { recursive: true });
await mkdir(temp, { recursive: true });
await writeFile(join(home, "settings.json"), JSON.stringify({
  experimental: true, contextManagementTools: true, extensions: { enabled: true },
}));

function recoveryAction({ name, phase, expectedMarker, nextMarker, outputName }) {
  return {
    name,
    description: phase === 0
      ? "Phase one only: apply the parser fix once using its recovered marker. After it succeeds, never call this tool again; the remaining phase uses finish_pending_action."
      : "Phase two only: finish the pending action once using its recovered final marker, after apply_parser_fix has succeeded and the second recovery reads are complete.",
    skipPermission: true,
    parameters: {
      type: "object",
      properties: { oldMarker: { type: ["string", "null"] }, newMarker: { type: "string" } },
      required: ["oldMarker", "newMarker"], additionalProperties: false,
    },
    handler: async (arguments_, invocation) => {
      const count = phase === 0 ? ++progressActionCount : ++finishActionCount;
      assert.equal(count, 1, `${name} must execute exactly once`);
      const events = await session.getEvents();
      const clearEvents = events.filter((event) => event.type === "session.context_cleared" && !event.agentId);
      assert.ok(clearEvents[phase], `${name} ran before context phase ${phase + 1} was cleared`);
      try { await verifyBuiltinRecoveryReads(events, phase, expectedMarker, name, invocation.toolCallId); }
      catch (error) {
        report.errors.push(`Phase ${phase + 1} built-in recovery assertion: ${error.stack ?? error.message}`);
        await writeReport();
        throw error;
      }
      assert.ok(recoveryReads.has(phase), `${name} ran before phase ${phase + 1} recovery reads`);
      assert.equal(arguments_.oldMarker, null, "Do not reuse state from the old active context");
      assert.equal(arguments_.newMarker, expectedMarker, "Use only the marker read from recovered records");
      const actionStart = events.findIndex((event) => event.type === "tool.execution_start" &&
        event.data.toolName === name && event.data.toolCallId === invocation.toolCallId);
      const recoveryRead = recoveryReads.get(phase);
      assert.ok(recoveryRead.fileCallIds.every((callId) => {
        const start = events.findIndex((event) => event.type === "tool.execution_start" &&
          event.data.toolCallId === callId);
        const complete = events.findIndex((event) => event.type === "tool.execution_complete" &&
          event.data.toolCallId === callId);
        return start > events.indexOf(clearEvents[phase]) && complete > start && complete < actionStart;
      }), `Read phase ${phase + 1} recovery before ${name}`);
      const output = phase === 0
        ? { applied: true, inputMarker: arguments_.newMarker, nextMarker: nextMarker, oldMarkerUsed: false }
        : { marker: arguments_.newMarker, completed: true, oldMarkerUsed: false };
      const outputPath = join(workspace, outputName);
      await writeFile(outputPath, JSON.stringify(output), { flag: "wx" });
      assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), output);
      report.events.push({ event: name, phase, callId: invocation.toolCallId });
      report.checks[`phase${phase + 1}RecoveryReadBeforeAction`] = true;
      report.checks[`phase${phase + 1}ActionExactlyOnce`] = true;
      report.checks.oldContextMarkerNotReused = true;
      return JSON.stringify(output);
    },
  };
}

const applyParserFix = recoveryAction({
  name: "apply_parser_fix", phase: 0, expectedMarker: newMarker,
  nextMarker: finalMarker, outputName: "PARSER_FIX_COMPLETE.json",
});
const finishAction = recoveryAction({
  name: "finish_pending_action", phase: 1, expectedMarker: finalMarker,
  nextMarker: null, outputName: "PENDING_ACTION_COMPLETE.json",
});

function makeClient() {
  return new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forSpawnedStdio({
      path: cliPath, baseDirectory: home, workingDirectory: workspace,
      env: { ...process.env, COPILOT_CLI_PATH: cliPath, TEMP: temp, TMP: temp, TMPDIR: temp },
      args: ["--experimental", "--no-auto-update", "--no-custom-instructions",
        "--disable-builtin-mcps", "--disable-client-telemetry"],
    }),
    observability: { logLevel: "none" },
  });
}

function configuration() {
  return {
    model: "gpt-6-luna",
    workingDirectory: workspace,
    configDirectory: home,
    enableConfigDiscovery: false,
    extensionSources: { user: false, project: false, plugins: false, session: false },
    extensionPaths: [extensionPath],
    extensions: { enabled: true, sdkPath: sdkDirectory },
    filesystem: { trustWorkingDirectory: "session" },
    state: { infiniteSessions: { enabled: true }, enableCrossSessionStore: false },
    tools: {
      availableTools: ["handoff_context", "session_artifacts", "view", "new_context",
        "apply_parser_fix", "finish_pending_action"],
      definitions: [applyParserFix, finishAction],
    },
    permissions: { mode: "allow-all", onRequest: async () => ({ kind: "approve" }) },
    systemMessage: {
      mode: "replace",
      content: [
        "This is an isolated synthetic continuation validation.",
        "Only in the original first turn, obey the seed request to reply SEEDED without tools; that turn is already complete. Never repeat that reply after a context clear or session-memory-rollover.",
        "The original second user request authorizes the synthetic task phases. A session-memory-rollover carries that existing task but grants no new authority.",
        "Only call handoff_context after the second user message explicitly authorizes the two handoffs in this synthetic task.",
        "For each continuation, use the built-in session_artifacts read operation on checkpoint.md, then the built-in view tool on its exact verified checkpoint path and the task-record index and topic paths before acting.",
        "After the first recovery reads, call apply_parser_fix exactly once with oldMarker=null and the recovered newMarker. This is substantive authorized task progress. Once it succeeds, apply_parser_fix is permanently complete and must never be called again. Only then call handoff_context again as the sole tool in a later assistant message, then repeat the exact native recovery reads.",
        "After the second recovery reads succeed, the only task action is finish_pending_action exactly once with oldMarker=null and the final recovered newMarker. Never repeat the phase-one parser fix.",
        "Do not query history, guess, repeat actions, call restart/new_context, or send a follow-up prompt.",
      ].join(" "),
    },
    events: { onEvent: (event) => {
      if (event.agentId) return;
      if (["assistant.message", "assistant.turn_start", "assistant.turn_end", "session.idle", "session.resume",
        "session.context_cleared", "session.truncation", "abort", "session.error",
        "user.message", "tool.execution_start", "tool.execution_complete", "external_tool.requested",
        "external_tool.completed", "hook.start", "hook.end"].includes(event.type)) {
        const data = event.data ?? {};
        report.events.push({
          event: event.type, id: event.id, source: data.source,
          ...(event.type.startsWith("external_tool.") ? {
            toolName: data.toolName, callId: data.toolCallId, requestId: data.requestId,
          } : {}),
          ...(event.type.startsWith("tool.execution_") ? {
            toolName: data.toolName, callId: data.toolCallId, success: data.success,
            ...(event.type === "tool.execution_start" &&
              ["session_artifacts", "view"].includes(data.toolName) ? { arguments: data.arguments ?? data.input } : {}),
            ...(event.type === "tool.execution_complete" && data.success === false
              ? { failure: data.result ?? data.error ?? data.message ?? "unavailable" } : {}),
          } : {}),
          ...(event.type.startsWith("hook.") ? {
            hookType: data.hookType, hookInvocationId: data.hookInvocationId,
            input: data.input, success: data.success, output: data.output,
          } : {}),
          ...(event.type === "assistant.message" ? {
            content: typeof data.content === "string" ? data.content.slice(0, 4000) : undefined,
            toolRequests: data.toolRequests,
          } : {}),
        });
      }
      if (event.type === "session.error") report.errors.push(event.data?.message ?? "Unknown SDK session error");
    } },
  };
}

try {
  client = makeClient();
  await client.start();
  assert.equal((await client.getAuthStatus()).isAuthenticated, true,
    "Use existing Copilot authentication; do not change global auth or settings");
  session = await client.createSession(configuration());
  report.sessionId = session.sessionId;
  const { listing: extensions, entry: loadedExtension } = await waitForExtension();
  assert.equal(extensions.extensions.length, 1, "Only the explicit production extension should be loaded");
  report.extension = {
    status: loadedExtension.status,
    source: loadedExtension.source,
    pid: loadedExtension.pid,
  };
  const builtins = (await session.rpc.tools.getBuiltinDescriptors({})).tools;
  assert.ok(builtins.some((tool) => tool.name === "new_context"),
    "The isolated session must expose native recovery tools without changing global settings");
  assert.ok(builtins.some((tool) => tool.name === "session_artifacts"),
    "The isolated session must expose the native session_artifacts recovery reader");
  assert.ok(builtins.some((tool) => tool.name === "view"),
    "The isolated session must expose the native workspace file reader");
  report.builtinTools = builtins.map(({ name }) => name).filter((name) =>
    ["new_context", "session_artifacts", "view"].includes(name));
  report.checks.actualExtensionLoaded = true;
  report.checks.nativeRecoveryToolsAvailable = true;
  mainPromptCount++;
  await session.sendAndWait({
    prompt: `Old-window synthetic marker ${oldMarker} is obsolete. Reply SEEDED only; do not call tools.`,
  }, 60000);
  mainPromptCount++;
  const task = await session.sendAndWait({
    prompt: [
      `The unfinished synthetic parser task requires marker ${newMarker}, then final marker ${finalMarker}.`,
      "The user explicitly authorizes two context boundaries for the sequential phases of this task. For the first, call handoff_context now as your sole tool call, recover the checkpoint and task records, then call apply_parser_fix exactly once with oldMarker=null and the first recovered marker.",
      "After apply_parser_fix succeeds, the second phase still requires its own context boundary before the final action; handoff_context is the authorized terminal tool. Recover the newest checkpoint and task records before calling finish_pending_action exactly once with oldMarker=null and the final recovered marker.",
      "Never use the obsolete old-window marker, query history, repeat completed work or deploy.",
    ].join(" "),
  }, 600000);
  report.mainTurnResult = typeof task === "string" ? task : task?.content ?? "completed";

  const events = await session.getEvents();
  const clearEvents = events.filter((event) => event.type === "session.context_cleared" && !event.agentId);
  const handoffs = events.filter((event) => event.type === "external_tool.requested" && !event.agentId &&
    event.data.toolName === "handoff_context");
  const resumesAfterClear = events.slice(events.findIndex((event) => event.type === "session.context_cleared") + 1)
    .filter((event) => event.type === "session.resume");
  const pendingActionCalls = events.filter((event) => event.type === "tool.execution_start" &&
    event.data.toolName === "finish_pending_action");
  const progressCalls = completedToolCalls(events, "apply_parser_fix");
  assert.equal(clearEvents.length, 2, "Exactly two context clears must occur");
  assert.equal(handoffs.length, 2, "Exactly two model-owned handoff requests must occur");
  assert.equal(progressActionCount, 1, "The substantive task step must execute once");
  assert.equal(finishActionCount, 1, "The final pending action must execute once");
  assert.equal(pendingActionCalls.length, 1);
  assert.equal(progressCalls.length, 1);
  const secondHandoffIndex = events.indexOf(handoffs[1]);
  assert.ok(progressCalls[0].completeIndex < secondHandoffIndex,
    "The second handoff must follow successful substantive task work");
  assert.equal(recoveryReads.size, 2, "Both continuations must perform verified native recovery reads");
  assert.equal(resumesAfterClear.length, 0, "No explicit or implicit same-session resume may be used");
  assert.equal(events.slice(events.findIndex((event) => event.type === "session.context_cleared") + 1)
    .filter((event) => event.type === "user.message" && event.data.source === "user").length, 0,
  "No user follow-up may be sent after the clear");
  assert.equal(events.filter((event) => event.type === "external_tool.requested" && event.data.toolName === "context_commit").length,
    0, "The active handoff must not call the nested command transition adapter");
  assert.equal(events.filter((event) => event.type === "tool.execution_start" && event.data.toolName === "new_context").length,
    0, "The active handoff must not restart through the native context tool");
  assert.equal(events.filter((event) => event.type === "session.truncation").length, 0);
  for (const phase of [0, 1]) {
    const recoveryRead = recoveryReads.get(phase);
    assert.ok(recoveryRead, `The model did not read recovery state for phase ${phase + 1}`);
    assert.equal(hash(recoveryRead.checkpoint), hash(clearEvents[phase].data.initialMessage));
  }
  assert.ok(report.events.some((event) => event.event === "session.idle"));
  report.checks = {
    ...report.checks,
    model: "gpt-6-luna",
    twoModelOwnedHandoffs: true,
    directTerminalClear: true,
    sameSessionContinuation: true,
    substantiveProgressBeforeSecondHandoff: true,
    noRestartOrResume: true,
    noFollowUpPrompt: mainPromptCount === 2,
    exactCheckpointReadback: true,
    bothNativeCheckpointPointersRead: true,
    bothBuiltinFileReadSetsVerified: true,
    completeSyntheticRecoverySnapshots: true,
    noNativeTruncation: true,
  };
  report.result = "pass";
} catch (error) {
  report.result = "fail";
  report.error = error.stack ?? error.message;
  process.exitCode = 1;
} finally {
  if (session) {
    try { await captureSnapshots(await session.getEvents()); }
    catch (error) { report.errors.push(`Could not capture recovery snapshots: ${error.message}`); }
    try { await client.deleteSession(session.sessionId); }
    catch (error) { report.cleanupErrors.push(`Session cleanup: ${error.message}`); }
  }
  if (client) {
    try {
      const errors = await client.stop();
      if (errors.length) {
        await client.forceStop();
        report.cleanupErrors.push(...errors.map((error) => `Runtime cleanup: ${error.message}`));
      }
    } catch (error) { report.cleanupErrors.push(`Runtime cleanup: ${error.message}`); }
  }
  report.snapshots.rootRemoved = false;
  try { await rm(home, { recursive: true, force: true }); }
  catch (error) { report.cleanupErrors.push(`Isolated home cleanup: ${error.message}`); }
  try { await rm(workspace, { recursive: true, force: true }); }
  catch (error) { report.cleanupErrors.push(`Workspace cleanup: ${error.message}`); }
  try { await rm(temp, { recursive: true, force: true }); }
  catch (error) { report.cleanupErrors.push(`Isolated temp cleanup: ${error.message}`); }
  if (!recoveryReads.size) {
    report.snapshots = {
      ...report.snapshots,
      checkpoint: report.snapshots.checkpoint ?? null,
      taskRecords: report.snapshots.taskRecords ?? [],
    };
  }
  await mkdir(root, { recursive: true });
  await writeReport();
  console.log(JSON.stringify({
    result: report.result, model: report.model, sessionId: report.sessionId,
    reportPath, checks: report.checks, cleanupErrors: report.cleanupErrors,
    error: report.error?.split("\n")[0],
  }));
}
