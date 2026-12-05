import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { conversation } from "./context.mjs";
import { createContextPrune } from "./runtime.mjs";
import { automationAction, readAutomation, readResume } from "./automation.mjs";

const summary = ["Goal", "Constraints", "State", "Decisions", "Next", "References"]
  .map((heading) => `## ${heading}\nRetained ${heading.toLowerCase()}.`).join("\n\n");
const documents = [{ title: "Progress and verification", content: "The test failed; the next action remains pending." }];
const defaultWorkspace = await mkdtemp(join(tmpdir(), "context-runtime-tests-"));
after(() => rm(defaultWorkspace, { recursive: true, force: true }));
let sequence = 0;
const event = (type, data = {}, extra = {}) => ({ id: `runtime-${++sequence}`, type, data, ...extra });
function harness(workspace = defaultWorkspace, options = {}) {
  const state = {
    events: [
      event("user.message", { content: "Private user narrative; preserve case; no deployment." }),
      event("tool.execution_start", { toolCallId: "test-call", toolName: "diagnostic", arguments: { command: "node --test" } }),
      event("tool.execution_complete", { toolCallId: "test-call", success: false, result: { content: "FAILED assertion at test.js:7" } }),
    ],
    queue: { items: [], steeringMessages: [] }, pending: { items: [] }, tasks: { tasks: [] },
    permissions: { items: [] }, processing: false, calls: [], requests: [], checkpoints: new Map(), hooks: {},
    selected: { modelId: "gpt-fixture", contextTier: "long_context" },
    catalog: { list: ["gemini-fixture", "grok-fixture"].map((id) => ({
      id, provider: { id: "copilot", kind: "copilot" }, capabilities: { type: "chat" },
    })) },
  };
  const session = {
    sessionId: "same-session",
    getEvents: async () => structuredClone(state.events),
    send: async () => { throw new Error("Commands must never prompt the main agent"); },
    sendAndWait: async (request) => {
      state.calls.push("feedback");
      (state.feedback ??= []).push(request);
      state.events.push(event("user.message", { content: request.prompt, source: request.source }));
      await state.hooks.feedback?.(request);
      state.events.push(event("assistant.message", { content: "Follow-up completed; recorded evidence should be rechecked." }));
    },
    abort: async () => { state.calls.push("abort"); },
    setTools: async () => { throw new Error("Extension connections cannot replace SDK external tools"); },
    rpc: {
      commands: { enqueue: async (request) => {
        state.calls.push("restart");
        state.restartRequest = request;
        await state.hooks.restart?.();
        if (state.failRestart) throw new Error("restart connection failed");
        return { queued: state.restartAccepted !== false };
      } },
      model: {
        getCurrent: async () => state.selected,
        list: async () => state.catalog,
        getSelectionPolicy: async () => ({
          ready: true, models: state.catalog.list.map((model) => ({
            modelId: model.id, providerId: "copilot", needsEnablement: false,
            reasoningEfforts: ["medium"], defaultReasoningEffort: "medium", defaultContextTier: "default",
          })),
        }),
      },
      queue: { pendingItems: async () => state.queue },
      tools: {
        listPendingRequests: async () => state.pending,
        execute: async ({ name, arguments: args, toolCallId }) => {
          state.calls.push("execute");
          const invocation = { toolCallId, requestId: `request-${toolCallId}`, sessionId: session.sessionId };
          state.invocation = invocation;
          state.events.push(event("external_tool.requested", { ...invocation, toolName: name }));
          state.pending.items.push({ ...invocation, toolName: name });
          try {
            await state.hooks.execute?.(invocation);
            if (state.failExecute) throw new Error("SDK invocation failed");
            await extension.tools.find((tool) => tool.name === name).handler(args, invocation);
            return { resultType: "success" };
          } finally {
            state.pending.items = state.pending.items.filter((item) => item.requestId !== invocation.requestId);
            state.events.push(event("external_tool.completed", { requestId: invocation.requestId }));
          }
        },
      },
      tasks: { list: async () => state.tasks }, permissions: { pendingRequests: async () => state.permissions },
      metadata: {
        isProcessing: async () => ({ processing: state.processing }),
        getContextAttribution: async () => ({ contextAttribution: state.attribution }),
      },
      workspaces: {
        getWorkspace: async () => {
          await state.hooks.workspace?.();
          return { path: workspace, workspace: { cwd: "/fixture" } };
        },
        addSummary: async ({ content }) => {
          state.calls.push("checkpoint");
          if (state.failSave) throw new Error("save failed");
          const number = state.checkpoints.size;
          state.checkpoints.set(number, content);
          await state.hooks.save?.();
          return { summary: { checkpointNumber: number } };
        },
        readCheckpoint: async ({ number }) => {
          state.calls.push("read");
          await state.hooks.read?.();
          return { content: state.corrupt ? "corrupt" : state.checkpoints.get(number) };
        },
      },
      history: { clearContext: async ({ prompt }) => {
        state.calls.push("clear");
        await state.hooks.clear?.();
        if (state.failClear) throw new Error("connection lost");
        state.events.push(event("session.context_cleared", { initialMessage: prompt }));
        return { messagesCleared: 3 };
      } },
      log: async ({ message, ephemeral }) => {
        if (state.failLog) throw new Error("logging failed");
        if (ephemeral) {
          (state.progress ??= []).push(message);
          return;
        }
        state.calls.push("log");
        state.lastLog = message;
      },
    },
  };
  const generate = async (request) => {
    state.calls.push("generate");
    state.requests.push(request);
    await state.hooks.generate?.(request);
    if (state.failGeneration) throw new Error("generation failed");
    if (request.responseSchema.required[0] === "notes") {
      return { notes: "Recorded synthetic task and its outcomes.", eventIds: JSON.parse(request.prompt.split("\n\n").at(-1)).map((item) => item.eventId) };
    }
    if (request.responseSchema.required[0] === "decision") {
      return state.reviews.shift();
    }
    if (Object.hasOwn(state, "output")) return state.output;
    return request.responseSchema.required[0] === "summary" ? { summary, documents } : {
      observations: [{ callId: "test-call", finding: "node --test failed at test.js:7; not verified fixed." }],
    };
  };
  const extension = createContextPrune(() => session, { generate, ...options });
  const invoke = (mode = "tools", args = "", sessionId = session.sessionId) =>
    extension.commands.find((command) => command.name === (mode === "tools" ? "context-drop-tools" : "handoff-compact"))
      .handler({ sessionId, args });
  const cancel = () => extension.commands.find((command) => command.name === "context-cancel").handler({ sessionId: session.sessionId });
  return { state, session, extension, invoke, cancel };
}

function nativeHarness() {
  const h = harness(undefined, { restartAfterReduction: true });
  h.state.nativeContent = "Existing user recovery notes.";
  h.state.nativeRevision = 7;
  h.session.rpc.tools.getBuiltinDescriptors = async () => ({ tools: [{ name: "new_context" }, { name: "session_artifacts" }] });
  h.session.rpc.workspaces.listCheckpoints = async () => ({
    checkpoints: [...h.state.checkpoints.keys()].map((number) => ({ number, filename: `${number}.md` })),
  });
  const execute = h.session.rpc.tools.execute;
  h.session.rpc.tools.execute = async (request) => {
    if (request.name !== "session_artifacts") return execute(request);
    const args = request.arguments;
    h.state.calls.push(`native-${args.operation}`);
    (h.state.nativeRequests ??= []).push(request);
    const pre = `pre-${request.toolCallId}`, post = `post-${request.toolCallId}`;
    h.state.events.push(event("hook.start", { hookInvocationId: pre, hookType: "preToolUse", input: {
      sessionId: h.session.sessionId, toolCalls: [{ id: request.toolCallId, name: request.name, args }],
    } }), event("hook.end", { hookInvocationId: pre, hookType: "preToolUse", success: true }));
    let result;
    if (h.state.nativeFailure === args.operation) {
      result = { resultType: "failure", error: "native checkpoint unavailable", textResultForLlm: "" };
    } else {
      if (args.operation === "append") {
        assert.equal(args.expected_revision, h.state.nativeRevision);
        h.state.nativeContent += args.content;
        h.state.nativeRevision++;
      }
      result = { resultType: "success", textResultForLlm: JSON.stringify({
        revision: h.state.nativeRevision,
        ...(args.operation === "read" ? { content: h.state.corruptNative ? "corrupted" : h.state.nativeContent } : {}),
      }) };
    }
    const hookType = result.resultType === "success" ? "postToolUse" : "postToolUseFailure";
    h.state.events.push(event("hook.start", { hookInvocationId: post, hookType, input: {
      sessionId: h.session.sessionId, toolCallId: request.toolCallId, toolName: request.name, toolArgs: args,
    } }), event("hook.end", { hookInvocationId: post, hookType, success: true }));
    await h.state.hooks.native?.(request);
    return result;
  };
  return h;
}

test("native rollover checkpoints append verified recovery without replacing existing notes", async () => {
  const h = nativeHarness();
  await h.invoke("compact");
  assert(h.state.nativeContent.startsWith("Existing user recovery notes."));
  assert.match(h.state.nativeContent, /context-prune verified replacement/);
  assert.match(h.state.nativeContent, /checkpoints\/0.md/);
  assert.match(h.state.nativeContent, /Task-record index:/);
  assert.deepEqual(h.state.nativeRequests.map((request) => request.arguments.operation), ["stat", "append", "read"]);
  assert(h.state.calls.indexOf("native-read") < h.state.calls.indexOf("clear"));
  assert.equal(h.state.nativeRevision, 8);
  assert.equal(h.state.calls.filter((call) => call === "clear").length, 1);
});

test("native checkpoint failures and unrelated activity fail before clearing or restarting", async () => {
  for (const failure of ["stat", "append", "read", "corrupt", "intervening", "unrelated-hook"]) {
    const h = nativeHarness();
    if (failure === "corrupt") h.state.corruptNative = true;
    else if (failure === "intervening") {
      h.state.hooks.native = () => h.state.events.push(event("user.message", { source: "system", content: "New activity" }));
    } else if (failure === "unrelated-hook") {
      h.state.hooks.native = () => h.state.events.push(event("hook.start", {
        hookInvocationId: "foreign", hookType: "postToolUse", input: {
          sessionId: h.session.sessionId, toolCallId: "foreign", toolName: "session_artifacts",
          toolArgs: { operation: "stat", path: "checkpoint.md" },
        },
      }));
    } else h.state.nativeFailure = failure;
    await assert.rejects(h.invoke("compact"), /Context was not cleared/);
    assert(!h.state.calls.includes("clear"), failure);
    assert(!h.state.calls.includes("restart"), failure);
  }
});

test("only an inert SDK-required adapter exists; no model-controlled apply or history tool", async () => {
  const h = harness();
  assert.deepEqual(h.extension.tools.map(({ name }) => name), ["context_commit"]);
  await assert.rejects(h.extension.tools[0].handler({}, { sessionId: "same-session", toolCallId: "model-chosen" }), /Only the command/);
  assert.deepEqual(h.extension.commands.map(({ name }) => name),
    ["context-drop-tools", "handoff-compact", "session-supervise", "context-cancel"]);
});

for (const mode of ["tools", "compact"]) {
  test(`${mode} command alone generates, validates, checkpoints and clears without a main-agent turn`, async () => {
    const h = harness();
    const before = structuredClone(h.state.events);
    await h.invoke(mode);
    assert.deepEqual(h.state.calls, ["generate", "checkpoint", "read", "execute", "clear", "log"]);
    assert.deepEqual(h.state.events.slice(0, before.length), before);
    assert.equal(h.state.checkpoints.get(0), h.state.events.findLast((entry) => entry.type === "session.context_cleared").data.initialMessage);
    await assert.rejects(h.extension.tools[0].handler({}, h.state.invocation), /Only the command/);
    assert.match(h.state.lastLog, /copilot --resume same-session/);
    assert.equal(h.state.requests[0].model, "gpt-fixture");
    assert.equal(h.state.requests[0].contextTier, "long_context");
    assert.equal(h.state.progress.length, mode === "compact" ? 5 : 4);
    assert.match(h.state.progress[0], /Starting/);
    assert.match(h.state.progress.at(-1), /applying context replacement/);
    await assert.rejects(h.invoke(), /Reload this session first/);
  });
}

for (const mode of ["tools", "compact"]) {
  test(`${mode} requests native restart only after a verified clear and revoked authorization`, async () => {
    const h = harness(undefined, { restartAfterReduction: true });
    h.state.hooks.restart = async () => {
      assert.match(h.state.lastLog, /Requesting native \/restart/);
      await assert.rejects(h.extension.tools[0].handler({}, h.state.invocation), /Only the command/);
      await assert.rejects(h.invoke(), /Reload this session first/);
    };
    await h.invoke(mode);
    assert.deepEqual(h.state.restartRequest, { command: "/restart" });
    assert.equal(h.state.calls.filter((call) => call === "restart").length, 1);
    assert(h.state.calls.indexOf("restart") > h.state.calls.indexOf("clear"));
    assert(h.state.calls.indexOf("restart") > h.state.calls.indexOf("log"));
  });
}

test("failed, cancelled and ambiguous reductions never request restart", async () => {
  for (const failure of ["failGeneration", "failSave", "corrupt", "failExecute", "failClear", "cancel"]) {
    const h = harness(undefined, { restartAfterReduction: true });
    if (failure === "cancel") h.state.hooks.generate = () => h.cancel();
    else h.state[failure] = true;
    await assert.rejects(h.invoke());
    assert(!h.state.calls.includes("restart"));
  }
});

test("unsupported or failed automatic restart reports applied context and manual recovery, never retries", async () => {
  for (const failure of ["unsupported", "connection"]) {
    const h = harness(undefined, { restartAfterReduction: true });
    if (failure === "unsupported") h.state.restartAccepted = false;
    else h.state.failRestart = true;
    await assert.rejects(h.invoke(), /replacement was applied.*automatic restart failed.*Do not repeat.*copilot --resume same-session/);
    await assert.rejects(h.invoke(), /Reload this session first/);
    assert.equal(h.state.calls.filter((call) => call === "clear").length, 1);
    assert.equal(h.state.calls.filter((call) => call === "restart").length, 1);
  }
});

test("drop gives the generator only tool evidence, never narrative to rewrite", async () => {
  const h = harness();
  await h.invoke("tools", "retain assertions");
  const request = h.state.requests[0];
  assert.match(request.prompt, /NOT conversation compaction/);
  assert.match(request.prompt, /FAILED assertion at test.js:7/);
  assert.match(request.prompt, /retain assertions/);
  assert.doesNotMatch(request.prompt, /Private user narrative|## Goal|context_apply|context_history/);
  assert.equal(request.responseSchema.required[0], "observations");
  const messages = conversation(h.state.events).messages;
  assert.equal(messages[0].content, "Private user narrative; preserve case; no deployment.");
  assert.equal(messages[1].success, false);
});

test("compact alone receives the skill and full active narrative", async () => {
  const h = harness();
  await h.invoke("compact");
  assert.match(h.state.requests[0].prompt, /# Context compaction/);
  assert.match(h.state.requests[0].prompt, /Private user narrative/);
  assert.equal(h.state.requests[0].responseSchema.required[0], "summary");
  assert.deepEqual(conversation(h.state.events).messages, [{ role: "user", content: summary }]);
});

for (const mode of ["tools", "compact"]) {
test(`${mode} preserves attachment paths independently of model prose and saves pasted bytes`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const h = harness(root);
  const selection = { type: "selection", displayName: "Review requirements", filePath: "/fixture/ReviewCase.ts",
    selection: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
    text: "Never deploy. Require REVIEW_ATTACHMENT_9 approval." };
  h.state.events[0].data.attachments = [
    selection,
    { type: "blob", displayName: "Review diagram", mimeType: "image/png", assetId: "sha256:review",
      data: Buffer.from("ATTACHMENT_BINARY_BYTES").toString("base64") },
  ];
  h.state.events[2].data.result.binaryResultsForLlm = [
    { type: "image_ref", assetId: "sha256:tool-capture", mimeType: "image/png", byteLength: 10,
      description: "Unverified diagnostic capture", metadata: { path: "/fixture/capture.png" } },
  ];
  const original = structuredClone(h.state.events);
  await h.invoke(mode);
  const request = h.state.requests[0];
  const payload = JSON.parse(request.prompt.split("\n\n").at(-1));
  if (mode === "compact") {
    assert.deepEqual(payload.messages[0].attachments[0], selection);
    assert.equal(payload.messages[0].attachments[1].assetId, "sha256:review");
    assert.equal(payload.attachmentReferences.length, 3);
  } else {
    assert.doesNotMatch(request.prompt, /Review requirements|sha256:review/);
  }
  for (const evidence of ["sha256:tool-capture", "Unverified diagnostic capture", "/fixture/capture.png"]) {
    assert(request.prompt.includes(evidence));
  }
  assert.match(request.prompt, /not inspected|not available/i);
  if (mode === "compact") assert.match(request.prompt, /attachment/i);
  assert.doesNotMatch(request.prompt, /ATTACHMENT_BINARY_BYTES/);
  assert.deepEqual(h.state.events.slice(0, original.length), original);
  const restored = conversation(h.state.events);
  assert.equal(restored.attachments.length, 3);
  assert.equal(restored.attachments[0].path, selection.filePath);
  assert.equal(await readFile(restored.attachments[1].path, "utf8"), "ATTACHMENT_BINARY_BYTES");
  assert.equal(restored.attachments[2].path, "/fixture/capture.png");
  assert.match(h.state.checkpoints.get(0), /reread each referenced path/);
});
}

test("missing attachment bytes are disclosed, not silently dropped or fabricated", async () => {
  const h = harness();
  h.state.events[0].data.attachments = [{ type: "blob", assetId: "missing", mimeType: "image/png" }];
  await h.invoke();
  assert.equal(conversation(h.state.events).attachments[0].unavailable, true);
  assert.match(h.state.lastLog, /attachmentRecoveryGaps=1/);
});

test("attachment persistence failure prevents generation, checkpointing and clearing", async () => {
  const h = harness(null);
  h.state.events[0].data.attachments = [{ type: "blob", data: "cGRm" }];
  await assert.rejects(h.invoke(), /local session workspace/);
  assert(!h.state.calls.includes("generate") && !h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
});

test("compact saves indexed task records and carries prior indexes through drop and later compact", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root);
  const original = structuredClone(first.state.events);
  await first.invoke("compact");
  assert.deepEqual(first.state.events.slice(0, original.length), original);
  const firstIndex = conversation(first.state.events).taskRecordIndex;
  const firstSnapshot = join(dirname(dirname(firstIndex)), await readlink(dirname(firstIndex)), "index.md");
  const index = await readFile(firstIndex, "utf8");
  assert.match(index, /Progress and verification/);
  const directory = firstIndex.slice(0, -"index.md".length);
  assert.equal(await readFile(`${directory}handoff.md`, "utf8"), `${summary}\n`);
  assert.match(await readFile(`${directory}topic-01.md`, "utf8"), /test failed/);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(`${directory}topic-01.md`)).mode & 0o777, 0o600);
  assert.match(first.state.checkpoints.get(0), /Task-record index:/);

  const drop = harness(root);
  drop.state.events = structuredClone(first.state.events);
  drop.state.events.push(...harness(root).state.events.slice(1));
  await drop.invoke("tools");
  assert.equal(conversation(drop.state.events).taskRecordIndex, firstIndex);

  const second = harness(root);
  second.state.events = structuredClone(drop.state.events);
  await writeFile(`${directory}handoff.md`, "User-updated prior handoff detail.\n");
  second.state.output = { summary: summary.replace("Retained state.", "Updated task state."), documents };
  await second.invoke("compact");
  const secondIndex = conversation(second.state.events).taskRecordIndex;
  assert.equal(secondIndex, firstIndex);
  assert.notEqual(await realpath(secondIndex), await realpath(firstSnapshot));
  assert((await readFile(secondIndex, "utf8")).includes(firstSnapshot));
  assert.equal(await readFile(firstSnapshot, "utf8"), index);
  assert.match(await readFile(`${directory}handoff.md`, "utf8"), /Updated task state/);
  const secondInput = JSON.parse(second.state.requests[0].prompt.split("\n\n").at(-1));
  assert.equal(secondInput.previousTaskRecordIndex, firstIndex);
  assert(secondInput.previousTaskRecords.some((file) => file.name === "handoff.md" &&
    file.content.includes("User-updated prior handoff detail.")));
});

test("compact rejects prior records modified while generating", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-records-changing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root);
  await first.invoke("compact");
  const next = harness(root);
  next.state.events = structuredClone(first.state.events);
  const index = conversation(next.state.events).taskRecordIndex;
  next.state.hooks.generate = () => writeFile(join(dirname(index), "handoff.md"), "Concurrent update\n");
  await assert.rejects(next.invoke("compact"), /Task records changed during generation/);
  assert(!next.state.calls.includes("checkpoint") && !next.state.calls.includes("clear"));
});

test("usage-triggered records require explicit session opt-in and 30 percentage points of growth", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const disabled = harness(root);
  disabled.extension.onEvent(event("session.usage_info", { currentTokens: 400, tokenLimit: 1000 }));
  await disabled.extension.onEvent(event("session.idle"));
  assert(!disabled.state.calls.includes("generate"));

  const first = harness(root);
  await first.invoke("compact");
  assert.equal((await readAutomation({ path: root }, "same-session")).enabled, true);
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = structuredClone(first.state.events);
  const index = conversation(next.state.events).taskRecordIndex;
  const oldSnapshot = await realpath(index);
  next.extension.onEvent(event("session.usage_info", { currentTokens: 299, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  assert(!next.state.calls.includes("generate"));
  next.state.output = { summary: "Completed work without the required sections.", documents };
  next.extension.onEvent(event("session.usage_info", { currentTokens: 300, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  assert(next.state.calls.includes("generate"));
  assert.match(next.state.requests[0].prompt,
    /summary must contain exactly one nonempty section for each heading: ## Goal, ## Constraints, ## State, ## Decisions, ## Next, ## References/);
  assert.match(next.state.lastLog, /Summary must contain one nonempty ## Goal section/);
  assert.equal(await realpath(index), oldSnapshot);
  assert.equal((await readAutomation({ path: root }, "same-session")).baseline, 0);
  delete next.state.output;
  next.extension.onEvent(event("session.usage_info", { currentTokens: 300, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  assert(!next.state.calls.includes("clear") && !next.state.calls.includes("restart"));
  assert.notEqual(await realpath(index), oldSnapshot);
  assert.equal((await readAutomation({ path: root }, "same-session")).baseline, 300);
  next.state.calls.length = 0;
  next.extension.onEvent(event("session.usage_info", { currentTokens: 599, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  assert(!next.state.calls.includes("generate"));
  next.extension.onEvent(event("session.usage_info", { currentTokens: 600, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  assert(next.state.calls.includes("generate"));
  assert.equal((await readAutomation({ path: root }, "same-session")).baseline, 600);
});

test("automatic compaction starts at 80% after opt-in and requests same-session restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-compact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root);
  await first.invoke("compact");
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = structuredClone(first.state.events);
  next.extension.onEvent(event("session.usage_info", { currentTokens: 800, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  assert(!next.state.calls.includes("generate"), "Stale high usage cannot immediately compact again");
  next.extension.onEvent(event("session.usage_info", { currentTokens: 100, tokenLimit: 1000 }));
  await next.extension.onEvent(event("session.idle"));
  next.extension.onEvent(event("session.usage_info", { currentTokens: 800, tokenLimit: 1000 }));
  assert(!next.state.calls.includes("generate"), "Usage delivery alone cannot change context");
  await next.extension.onEvent(event("session.idle"));
  assert(next.state.calls.includes("clear") && next.state.calls.includes("restart"));
  assert.deepEqual(next.state.restartRequest, { command: "/restart" });
});

test("invalid or missing usage cannot trigger a handoff", () => {
  const state = { enabled: true, armed: true, baseline: 0, limit: 0 };
  for (const usage of [undefined, {}, { currentTokens: NaN, tokenLimit: 1 }, { currentTokens: 0, tokenLimit: 0 }]) {
    assert.equal(automationAction(state, usage), undefined);
  }
});

test("after a same-session resume, continuation is sent once with system provenance", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root, { restartAfterReduction: true });
  await first.invoke("compact");
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = structuredClone(first.state.events);
  await next.extension.onReady();
  assert(!next.state.calls.includes("feedback"));
  next.state.events.push(event("session.resume"));
  await next.extension.onReady();
  assert.equal(next.state.feedback.length, 1);
  assert.equal(next.state.feedback[0].source, "system");
  assert.match(next.state.feedback[0].prompt, /latest stop, pause/);
  await next.extension.onReady();
  assert.equal(next.state.feedback.length, 1);
  assert(!next.state.calls.includes("clear"));
});

test("resolving startup extension permissions retries pending continuation without another turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-resume-permission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root, { restartAfterReduction: true });
  await first.invoke("compact");
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = structuredClone(first.state.events);
  next.state.events.push(event("session.resume"));
  next.state.permissions.items.push({ requestId: "other-extension" });
  await next.extension.onReady();
  assert(!next.state.calls.includes("feedback"));
  assert.equal((await readResume({ path: root }, next.session.sessionId)).pending, true);
  next.state.permissions.items = [];
  const completion = event("permission.completed", { requestId: "other-extension" });
  next.state.events.push(completion);
  await next.extension.onEvent(completion);
  assert.equal(next.state.feedback.length, 1);
  assert.equal(next.state.feedback[0].source, "system");
  await next.extension.onEvent(completion);
  assert.equal(next.state.feedback.length, 1);
});

test("a new human message after clearing suppresses automatic continuation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-resume-user-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root, { restartAfterReduction: true });
  await first.invoke("compact");
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = structuredClone(first.state.events);
  next.state.events.push(event("session.resume"), event("user.message", { content: "Stop; do not continue." }));
  await next.extension.onReady();
  assert(!next.state.calls.includes("feedback"));
  assert(!next.state.calls.includes("clear"));
});

test("pending continuation rejects intervening system, assistant, tool and subagent activity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-resume-stale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root, { restartAfterReduction: true });
  await first.invoke("compact");
  const pending = await readResume({ path: root }, "same-session");
  for (const activity of [
    event("user.message", { content: "System-sourced task turn.", source: "system" }),
    event("assistant.turn_start"), event("assistant.message", { content: "Already continued." }),
    event("tool.execution_start", { toolCallId: "new-call", toolName: "diagnostic" }),
    event("tool.execution_complete", { toolCallId: "new-call", success: true }),
    event("external_tool.requested", { requestId: "new-request", toolName: "diagnostic" }),
    event("external_tool.completed", { requestId: "new-request" }),
    event("assistant.message", { content: "Child result." }, { agentId: "child" }),
    event("system.notification", { content: "New constraints." }),
    event("session.compaction_start"), event("abort"),
  ]) {
    await writeFile(join(root, "files", "context-prune-records", "resume.json"), JSON.stringify(pending));
    const next = harness(root, { restartAfterReduction: true });
    next.state.events = [...structuredClone(first.state.events), event("session.resume"), activity];
    await next.extension.onReady();
    assert(!next.state.calls.includes("feedback"), activity.type);
    assert.equal((await readResume({ path: root }, "same-session")).pending, false);
  }
});

test("continuation reserves the operation before reading persisted state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-resume-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root, { restartAfterReduction: true });
  await first.invoke("compact");
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = [...structuredClone(first.state.events), event("session.resume")];
  let entered;
  let release;
  const ready = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  next.state.hooks.workspace = async () => { entered(); await gate; };
  const resuming = next.extension.onReady();
  await ready;
  await assert.rejects(next.invoke("compact"), /already active/);
  await next.extension.onReady();
  release();
  await resuming;
  assert.equal(next.state.feedback.length, 1);
  assert(!next.state.calls.includes("clear"));
});

test("failed automatic continuation is consumed before send and never repeated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-auto-resume-once-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = harness(root, { restartAfterReduction: true });
  await first.invoke("compact");
  const next = harness(root, { restartAfterReduction: true });
  next.state.events = [...structuredClone(first.state.events), event("session.resume")];
  next.state.hooks.feedback = async () => { throw new Error("Ambiguous send failure"); };
  await next.extension.onReady();
  assert.equal((await readResume({ path: root }, "same-session")).pending, false);
  await next.extension.onReady();
  assert.equal(next.state.feedback.length, 1);
  assert(next.state.calls.includes("abort"));
});

function verifierReview(h, decision = "continue") {
  return {
    decision, assessment: "The recorded test failure needs a scoped follow-up.",
    requirements: [{
      instruction: "Preserve case and do not deploy.", status: decision === "complete" ? "satisfied" : "pending",
      userEventIds: [h.state.events[0].id], evidenceEventIds: [h.state.events[2].id],
      explanation: "Recorded diagnostic failure; no deployment.",
    }],
    nextStep: decision === "continue" ? "Inspect the local failure and run permitted checks." : "",
    authorizationEventIds: decision === "continue" ? [h.state.events[0].id] : [],
    blocker: decision === "blocked" ? "The missing required authorization must be obtained." : "",
  };
}

test("explicit no-argument verifier sends feedback, rechecks and never clears or restarts", async () => {
  const h = harness();
  h.state.events.push(event("session.info", {
    infoType: "context-verification", message: "/context-verify was explicitly invoked",
  }));
  h.state.events.push(event("session.info", {
    infoType: "context-verification", message: "/session-supervise was explicitly invoked",
  }));
  h.state.reviews = [verifierReview(h), verifierReview(h, "complete")];
  h.state.hooks.feedback = async () => {
    await h.extension.hooks.onAgentStop({}, { sessionId: h.session.sessionId });
    await h.extension.onEvent({ type: "session.idle" });
  };
  await h.extension.commands.find((item) => item.name === "session-supervise").handler({ sessionId: h.session.sessionId });
  assert.equal(h.state.feedback.length, 1);
  assert.equal(h.state.feedback[0].source, "system");
  assert.match(h.state.feedback[0].prompt, /not new user authorization/);
  assert.match(h.state.feedback[0].prompt, /Inspect the local failure/);
  assert.match(h.state.feedback[0].prompt, /\/context-verify was explicitly invoked/);
  assert.match(h.state.feedback[0].prompt, /\/session-supervise was explicitly invoked/);
  assert.match(h.state.lastLog, /session-supervise: complete/);
  assert(h.state.requests.every((request) => request.model === "gemini-fixture" && request.providerId === "copilot"));
  assert.equal(h.state.selected.modelId, "gpt-fixture");
  assert.equal(h.state.requests.length, 4);
  for (const call of ["clear", "restart", "checkpoint", "execute"]) assert(!h.state.calls.includes(call));
});

test("supervision runs after each natural turn only when enabled and survives extension reload", async () => {
  const root = await mkdtemp(join(defaultWorkspace, "supervision-"));
  const h = harness(root);
  const stop = async (target) => {
    await target.extension.hooks.onAgentStop({}, { sessionId: target.session.sessionId });
    await target.extension.onEvent({ type: "session.idle" });
  };
  await stop(h);
  assert.equal(h.state.requests.length, 0);
  h.state.reviews = [verifierReview(h, "complete")];
  await h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId, args: "on" });
  h.state.reviews = [verifierReview(h, "complete")];
  await stop(h);
  assert.equal(h.state.requests.length, 4);
  const resumed = harness(root);
  resumed.state.events = structuredClone(h.state.events);
  resumed.state.reviews = [verifierReview(resumed, "complete")];
  await stop(resumed);
  assert.equal(resumed.state.requests.length, 2);
  await resumed.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: resumed.session.sessionId, args: "off" });
  await stop(resumed);
  assert.equal(resumed.state.requests.length, 2);
  const another = harness(await mkdtemp(join(defaultWorkspace, "other-session-")));
  await stop(another);
  assert.equal(another.state.requests.length, 0);
});

test("supervision rejects invalid control arguments without changing the saved state", async () => {
  const root = await mkdtemp(join(defaultWorkspace, "supervision-args-"));
  const h = harness(root);
  const invoke = (args) => h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId, args });
  h.state.reviews = [verifierReview(h, "complete")];
  await invoke("on");
  await assert.rejects(invoke("off extra"), /only on or off/);
  const statePath = join(root, "files", "context-prune-reviews", "supervision.json");
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).enabled, true);
  await invoke("off");
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).enabled, false);
});

test("verifier falls back to Grok only on model availability failures", async () => {
  const invoke = (h) => h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId });
  const fallback = harness();
  fallback.state.reviews = [verifierReview(fallback), verifierReview(fallback, "complete")];
  fallback.state.hooks.generate = (request) => {
    if (request.model === "gemini-fixture") throw Object.assign(new Error("Synthetic outage"), { code: "MODEL_UNAVAILABLE" });
  };
  await invoke(fallback);
  assert.deepEqual(fallback.state.requests.map((request) => request.model),
    ["gemini-fixture", "grok-fixture", "grok-fixture", "grok-fixture", "grok-fixture"]);
  const invalid = harness();
  invalid.state.failGeneration = true;
  await assert.rejects(invoke(invalid), /generation failed/);
  assert.equal(invalid.state.requests.length, 1);
  assert.equal(invalid.state.feedback, undefined);
  const unavailable = harness();
  unavailable.state.catalog.list = [];
  await assert.rejects(invoke(unavailable), /No enabled different-family/);
  assert.equal(unavailable.state.requests.length, 0);
});

test("Auto reviewer selection uses resolved main family and rejects unresolved routing", async () => {
  const invoke = (h) => h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId });
  const h = harness();
  h.state.selected = { modelId: "auto" };
  h.state.attribution = { modelSource: "autoResolved", modelId: "gpt-fixture" };
  h.state.reviews = [verifierReview(h, "blocked")];
  await invoke(h);
  assert(h.state.requests.every((request) => request.model === "gemini-fixture"));
  const unresolved = harness();
  unresolved.state.selected = { modelId: "auto" };
  await assert.rejects(invoke(unresolved), /no resolved main model/);
  assert.equal(unresolved.state.requests.length, 0);
});

test("verifier does not continue on a real blocker, stale transcript or arguments", async () => {
  const blocked = harness();
  blocked.state.reviews = [verifierReview(blocked, "blocked")];
  const invoke = (h, args = "") => h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId, args });
  await invoke(blocked);
  assert.equal(blocked.state.feedback, undefined);
  assert.match(blocked.state.lastLog, /Blocker:/);
  await assert.rejects(invoke(harness(), "a task"), /only on or off/);
  const stale = harness();
  stale.state.reviews = [verifierReview(stale)];
  stale.state.hooks.generate = () => stale.state.events.push(event("user.message", { content: "Stop." }));
  await assert.rejects(invoke(stale), /history changed/);
  assert.equal(stale.state.feedback, undefined);
});

test("verifier cancels before feedback and stops recurring unresolved requirements", async () => {
  const canceled = harness();
  canceled.state.reviews = [verifierReview(canceled)];
  canceled.state.hooks.generate = () => canceled.cancel();
  await assert.rejects(canceled.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: canceled.session.sessionId }), /canceled/);
  assert.equal(canceled.state.feedback, undefined);
  const repeated = harness();
  repeated.state.reviews = [verifierReview(repeated), verifierReview(repeated)];
  await repeated.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: repeated.session.sessionId });
  assert.equal(repeated.state.feedback.length, 1);
  assert.match(repeated.state.lastLog, /same unresolved requirements/);
});

test("verifier keeps going when the same requirement has new progress evidence", async () => {
  const h = harness();
  const first = verifierReview(h);
  const next = structuredClone(first);
  next.requirements[0].explanation = "The initial issue is fixed; a remaining relevant test needs checking.";
  next.requirements[0].evidenceEventIds = [h.state.events[1].id];
  h.state.reviews = [first, next, verifierReview(h, "complete")];
  await h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId });
  assert.equal(h.state.feedback.length, 2);
  assert.match(h.state.lastLog, /session-supervise: complete/);
});

test("verifier has no arbitrary review-round cutoff while work progresses", async () => {
  const h = harness();
  h.state.reviews = Array.from({ length: 6 }, (_, index) => {
    const review = verifierReview(h);
    review.nextStep = `Check remaining task issue ${index + 1}.`;
    return review;
  });
  h.state.reviews.push(verifierReview(h, "complete"));
  await h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId });
  assert.equal(h.state.feedback.length, 6);
  assert.match(h.state.lastLog, /session-supervise: complete/);
});

test("canceling a verifier feedback turn aborts the parent without clearing", async () => {
  const h = harness();
  h.state.reviews = [verifierReview(h)];
  h.state.hooks.feedback = () => h.cancel();
  await assert.rejects(h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId }), /canceled/);
  assert(h.state.calls.includes("abort"));
  assert(!h.state.calls.includes("clear"));
});

test("disabling supervision during feedback aborts it and prevents later automatic review", async () => {
  const root = await mkdtemp(join(defaultWorkspace, "disable-active-"));
  const h = harness(root);
  h.state.reviews = [verifierReview(h)];
  h.state.hooks.feedback = () => h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId, args: "off" });
  await assert.rejects(h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId }), /disabled/);
  assert(h.state.calls.includes("abort"));
  const generated = h.state.requests.length;
  await h.extension.hooks.onAgentStop({}, { sessionId: h.session.sessionId });
  await h.extension.onEvent({ type: "session.idle" });
  assert.equal(h.state.requests.length, generated);
});

test("verifier failures stop before feedback and timeout aborts an in-flight turn", async () => {
  const invoke = (h) => h.extension.commands.find((item) => item.name === "session-supervise")
    .handler({ sessionId: h.session.sessionId });
  const failedWorkspace = join(defaultWorkspace, "report-not-directory");
  await mkdir(failedWorkspace);
  await writeFile(join(failedWorkspace, "files"), "block persistence");
  const failed = harness(failedWorkspace);
  failed.state.reviews = [verifierReview(failed)];
  await assert.rejects(invoke(failed), /ENOTDIR|EEXIST/);
  assert.equal(failed.state.feedback, undefined);
  const timeout = harness();
  timeout.state.reviews = [verifierReview(timeout)];
  timeout.state.hooks.feedback = () => { throw new Error("feedback timeout"); };
  await assert.rejects(invoke(timeout), /feedback timeout/);
  assert(timeout.state.calls.includes("abort"));
  assert(!timeout.state.calls.includes("clear"));
});

test("task-record write failure prevents checkpointing and clearing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "context-records-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "files"));
  await writeFile(join(root, "files", "context-prune-records"), "not a directory");
  const h = harness(root);
  await assert.rejects(h.invoke("compact"), /Context was not cleared/);
  assert(!h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
});

test("invalid task documents and unavailable session workspace prevent compaction before clear", async () => {
  for (const documents of [[], [{ title: "../bad\nname", content: "x" }], [{ title: "x", content: "" }],
    [{ title: "x", content: "x", path: "/tmp/overwrite" }]]) {
    const h = harness();
    h.state.output = { summary, documents };
    await assert.rejects(h.invoke("compact"), /Context was not cleared.*task document/i);
    assert(!h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
  }
  const h = harness(null);
  await assert.rejects(h.invoke("compact"), /Context was not cleared.*local session workspace/);
  assert(!h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
});

test("task-record index from another workspace cannot be incorporated or cleared", async () => {
  const h = harness();
  const initial = {
    version: 1, mode: "compact", messages: [{ role: "user", content: summary }],
    taskRecordIndex: "/other/files/context-prune-records/00000000-0000-4000-8000-000000000000/index.md",
  };
  h.state.events.push(event("session.context_cleared", { initialMessage: `<context-prune-v1>\n${JSON.stringify(initial)}\n</context-prune-v1>` }));
  await assert.rejects(h.invoke("compact"), /outside this session workspace/);
  assert(!h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
});

for (const mimeType of ["application/pdf", "text/plain"]) {
  test(`replayed saved ${mimeType} corruption blocks clear and deletion reports missing evidence`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "context-saved-replay-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const initial = harness(root);
    initial.state.events[0].data.attachments = [{
      type: "blob", mimeType, data: Buffer.from("original").toString("base64"),
    }];
    await initial.invoke("compact");
    const [ref] = conversation(initial.state.events).attachments;
    await writeFile(ref.path, "modified");
    const corrupted = harness(root);
    corrupted.state.events = structuredClone(initial.state.events);
    await assert.rejects(corrupted.invoke("compact"), /Context was not cleared.*do not match/);
    for (const call of ["generate", "checkpoint", "clear"]) assert(!corrupted.state.calls.includes(call));
    await rm(ref.path);
    const missing = harness(root);
    missing.state.events = structuredClone(initial.state.events);
    await missing.invoke("compact");
    assert.equal(conversation(missing.state.events).attachments[0].unavailable, true);
    assert.match(missing.state.lastLog, /attachmentRecoveryGaps=1/);
  });
}

for (const firstMode of ["tools", "compact"]) {
  test(`${firstMode} protects native pasted paths and deleted clipboard images through repeated reductions`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "context-native-references-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const pastePath = join(root, "files", "paste-123.txt");
    const missingTemporaryImage = join(root, "already-removed-clipboard.png");
    const imageBytes = Buffer.from("RECORDED_NATIVE_IMAGE_BYTES");
    let events = harness(root).state.events;
    events[0].data.content = `Original user prose.\n<pasted_content file="${pastePath}" size="20 bytes" lines="1" />`;
    events[0].data.attachments = [{
      type: "file", displayName: "Clipboard.png", path: missingTemporaryImage,
      mimeType: "image/png", assetId: "native-clipboard",
    }];
    events.unshift(event("session.binary_asset", {
      assetId: "native-clipboard", mimeType: "image/png", data: imageBytes.toString("base64"),
    }));
    let durableImagePath;
    for (const mode of [firstMode, "compact", "compact", "tools", "compact"]) {
      const h = harness(root);
      h.state.events = structuredClone(events);
      if (mode === "tools" && events.some((entry) => entry.type === "session.context_cleared")) {
        h.state.events.push(...harness(root).state.events.slice(1));
      }
      await h.invoke(mode);
      const active = conversation(h.state.events);
      const pasted = active.attachments.filter((reference) => reference.path === pastePath);
      assert.equal(pasted.length, 1, "Native marker path survives in exactly one code-owned reference");
      const images = active.attachments.filter((reference) => reference.displayName === "Clipboard.png");
      assert.equal(images.length, 1);
      assert.notEqual(images[0].path, missingTemporaryImage);
      assert.deepEqual(await readFile(images[0].path), imageBytes);
      durableImagePath ??= images[0].path;
      assert.equal(images[0].path, durableImagePath);
      if (mode === "compact") {
        assert.equal(active.messages[0].content, summary, "Generated summary intentionally contains no paths");
        const payload = JSON.parse(h.state.requests[0].prompt.split("\n\n").at(-1));
        assert(payload.attachmentReferences.some((reference) => reference.path === pastePath));
      } else {
        assert(!h.state.requests[0].prompt.includes(pastePath), "Tool-only worker never rewrites pasted references");
      }
      events = h.state.events;
    }
  });
}

test("invalid recorded clipboard bytes cannot fall back to a temporary path and clear", async () => {
  const h = harness();
  h.state.events[0].data.attachments = [{
    type: "file", path: "/temporary/clipboard.png", mimeType: "image/png", assetId: "bad-image",
  }];
  h.state.events.unshift(event("session.binary_asset", {
    assetId: "bad-image", mimeType: "image/png", data: "not base64!",
  }));
  await assert.rejects(h.invoke("compact"), /valid base64/);
  assert(!h.state.calls.includes("generate") && !h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
});

for (const output of [
  null, "", [], { summary }, { observations: [], summary }, { observations: [] },
  { observations: [{ callId: "unknown", finding: "invented" }] },
  { observations: [{ callId: "test-call", finding: "valid text", action: "apply" }] },
  { observations: [{ callId: "test-call", finding: "x".repeat(12001) }] },
]) {
  test(`invalid drop output ${JSON.stringify(output)?.slice(0, 65)} cannot checkpoint or clear`, async () => {
    const h = harness();
    h.state.output = output;
    await assert.rejects(h.invoke(), /Context was not cleared/);
    assert(!h.state.calls.includes("checkpoint") && !h.state.calls.includes("clear"));
  });
}

test("invalid summary stops the command; a new explicit invocation can retry", async () => {
  const h = harness();
  h.state.output = { summary: "missing headings" };
  await assert.rejects(h.invoke("compact"), /Context was not cleared/);
  assert.equal(h.state.checkpoints.size, 0);
  delete h.state.output;
  await h.invoke("compact");
  assert.equal(h.state.calls.filter((call) => call === "clear").length, 1);
});

for (const [field, value] of [
  ["queue", { items: [{}], steeringMessages: [] }],
  ["queue", { items: [], steeringMessages: ["queued"] }],
  ["queue", { items: [], steeringMessages: [], withdrawableTurnMessageId: "starting" }],
  ["pending", { items: [{ toolName: "context_apply" }] }],
  ["permissions", { items: [{}] }], ["processing", true],
  ...["running", "idle", "orphaned"].map((status) => ["tasks", { tasks: [{ status }] }]),
  ...["running", "orphaned"].map((status) => ["tasks", { tasks: [{ type: "agent", status }] }]),
  ["tasks", { tasks: [{ type: "client", status: "idle" }] }],
]) {
  test(`${field} blocks before generation and again before checkpoint`, async () => {
    const before = harness();
    before.state[field] = value;
    await assert.rejects(before.invoke());
    assert(!before.state.calls.includes("generate"));
    const after = harness();
    after.state.hooks.generate = async () => { after.state[field] = value; };
    await assert.rejects(after.invoke());
    assert(!after.state.calls.includes("checkpoint") && !after.state.calls.includes("clear"));
  });
}

for (const mode of ["tools", "compact"]) {
  test(`${mode} allows idle subagents without cancelling or removing them`, async () => {
    const h = harness();
    const tasks = [{ type: "agent", id: "reviewer", status: "idle", result: "Review finished." }];
    h.state.tasks.tasks = structuredClone(tasks);
    await h.invoke(mode);
    assert(h.state.calls.includes("clear"));
    assert.deepEqual(h.state.tasks.tasks, tasks);
  });
}

for (const phase of ["generate", "read", "execute"]) {
  test(`idle subagent resuming during ${phase} prevents clearing`, async () => {
    const h = harness();
    const task = { type: "agent", id: "reviewer", status: "idle" };
    h.state.tasks.tasks = [task];
    h.state.hooks[phase] = async () => { task.status = "running"; };
    await assert.rejects(h.invoke("compact"), /Background work is active/);
    assert(!h.state.calls.includes("clear"));
  });
}

for (const type of ["user.message", "assistant.message", "system.notification", "abort", "tool.execution_start",
  "tool.execution_complete", "session.compaction_start", "session.truncation", "session.snapshot_rewind"]) {
  test(`${type} during generation or checkpoint readback prevents clear`, async () => {
    for (const phase of ["generate", "read"]) {
      const h = harness();
      h.state.hooks[phase] = async () => { h.state.events.push(event(type, { content: "new information" })); };
      await assert.rejects(h.invoke(), /Session history changed/);
      assert(!h.state.calls.includes("clear"));
      assert.equal(h.state.checkpoints.size, phase === "read" ? 1 : 0);
    }
  });
}

test("subagent activity invalidates the snapshot and wrong-session commands never generate", async () => {
  const h = harness();
  await assert.rejects(h.invoke("tools", "", "another-session"), /scope mismatch/);
  assert.equal(h.state.requests.length, 0);
  h.state.hooks.generate = async () => { h.state.events.push(event("assistant.message", { content: "child" }, { agentId: "child" })); };
  await assert.rejects(h.invoke(), /history changed/);
  assert(!h.state.calls.includes("clear"));
});

test("cancellation aborts the generator; concurrent commands cannot take over", async () => {
  const h = harness();
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  h.state.hooks.generate = async ({ signal }) => {
    entered();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const running = h.invoke();
  await ready;
  await assert.rejects(h.invoke(), /already active/);
  await h.cancel();
  await assert.rejects(running, /canceled/);
  assert.equal(h.state.requests[0].signal.aborted, true);
  assert(!h.state.calls.includes("clear") && !h.state.calls.includes("checkpoint"));
});

test("cancel during checkpoint readback leaves a prepared checkpoint but never clears", async () => {
  const h = harness();
  h.state.hooks.read = async () => { await h.cancel(); };
  await assert.rejects(h.invoke(), /checkpoint 0 was saved.*canceled/);
  assert.equal(h.state.checkpoints.size, 1);
  assert(!h.state.calls.includes("clear"));
});

test("clear cannot be canceled after it starts", async () => {
  const h = harness();
  h.state.hooks.clear = async () => { await assert.rejects(h.cancel(), /clearing has started/); };
  await h.invoke();
  assert.equal(h.state.calls.filter((call) => call === "clear").length, 1);
});

test("the adapter rejects model-directed and subagent invocations even during authorization", async () => {
  const h = harness();
  h.state.hooks.execute = async (invocation) => {
    const handler = h.extension.tools[0].handler;
    for (const changes of [{ toolCallId: "model-chosen" }, { agentId: "child" }, { sessionId: "wrong-session" }]) {
      await assert.rejects(handler({}, { ...invocation, ...changes }), /Only the command/);
    }
  };
  await h.invoke();
  assert.equal(h.state.calls.filter((call) => call === "clear").length, 1);
});

test("new input between authorization and SDK invocation prevents clearing", async () => {
  const h = harness();
  h.state.hooks.execute = async () => { h.state.events.push(event("user.message", { content: "new requirement" })); };
  await assert.rejects(h.invoke(), /history changed/);
  assert(!h.state.calls.includes("clear"));
  await assert.rejects(h.extension.tools[0].handler({}, { sessionId: "same-session", toolCallId: "model-chosen" }), /Only the command/);
});

test("SDK invocation failure revokes authorization and an expired adapter cannot clear", async () => {
  const h = harness();
  h.state.failExecute = true;
  await assert.rejects(h.invoke(), /Context was not cleared.*SDK invocation failed/);
  await assert.rejects(h.extension.tools[0].handler({}, { sessionId: "same-session", toolCallId: "anything" }), /Only the command/);
  assert(!h.state.calls.includes("clear"));
});

test("save, readback and generation failures never clear", async () => {
  for (const field of ["failSave", "corrupt", "failGeneration"]) {
    const h = harness();
    h.state[field] = true;
    await assert.rejects(h.invoke(), /Context was not cleared/);
    assert(!h.state.calls.includes("clear"));
  }
});

test("ambiguous clear failure and post-clear logging failure both require reload", async () => {
  for (const failure of ["clear", "log"]) {
    const h = harness();
    if (failure === "clear") h.state.failClear = true;
    else h.state.hooks.clear = async () => { h.state.failLog = true; };
    await assert.rejects(h.invoke(), /clearing was attempted.*do not retry/);
    await assert.rejects(h.invoke(), /Reload this session first/);
    assert.equal(h.state.checkpoints.size, 1);
  }
});

test("logging failure preserves the original command error", async () => {
  const h = harness();
  h.state.processing = true;
  h.state.failLog = true;
  await assert.rejects(h.invoke(), (error) => error instanceof AggregateError && /still processing/.test(error.message) && error.errors.length === 2);
});

test("preconditions reject empty, tool-free and actively compacting histories", async () => {
  for (const [mutate, expected] of [
    [(state) => { state.events = []; }, /No conversation/],
    [(state) => { state.events = state.events.slice(0, 1); }, /No unpruned/],
    [(state) => { state.events.push(event("session.compaction_start")); }, /compaction is in progress/],
    [(state) => { state.events.push(event("assistant.turn_start")); }, /agent is still responding/],
    [(state) => { state.events.pop(); }, /Unfinished tool calls/],
  ]) {
    const h = harness();
    mutate(h.state);
    await assert.rejects(h.invoke(), expected);
    assert.equal(h.state.requests.length, 0);
  }
});
