# Independent context-prune evaluations

Fixtures are synthetic. Test code and instructions are versioned; generated JSON
results, local audit reports and disposable `.runs/` workspaces are not.

## Deterministic tests

From the repository root:

```sh
node --test extensions/context-prune/*.test.mjs evals/context-prune/independent.test.mjs
```

These cover narrative retention, readable reasoning, repeated/mixed reductions,
native-compaction boundaries, interrupted tools, checkpoint readback, cancellation,
single-use authorization, concurrency guards, hook correlation, progress events,
restart ordering and failure recovery, and attachment-reference integrity.
They also cover stable handoff publication, legacy snapshot linking, verifier
evidence/source validation, feedback/re-review, progress across repeated
requirements, cancellation and explicit persistence failures.
Automatic-handoff tests cover session opt-in, 30-percentage-point record updates,
the idle-only 80% compaction trigger, post-compaction hysteresis, same-session
continuation provenance, early operation reservation, stale system/assistant/tool
activity, and consume-before-send at-most-once behavior.
Windows regressions check native attachment containment, protected current-user
ACLs (not emulated POSIX mode bits), repeated junction publication, Auto routing
without a fixed reasoning effort, and checkpoint-safe transcript serialization.
The live harness's path boundary uses native path-relative containment rather
than a slash-dependent string prefix. Deterministic passes do not establish live
SDK/native restart, threshold, attachment-read or supervision acceptance on Windows.
Follow-up regressions cover SDK-externalized native image references recovered
from the original journal, separator/case aliases with strict event/index identity,
publication/rollback/cleanup failure injection, startup recovery and rejection
of ambiguous or foreign recovery pointers. Native-image live oracles use the
same journal-backed evidence rather than assuming public SDK events expose
internal asset IDs; the original external message event is still compared unchanged.
On Windows/CLI 1.0.122-1, the affected attachment/record suites pass 26 tests,
and targeted runtime/path/journal checks pass 13 tests (one overlapping case).
A fresh `--attachments` run with GPT-6 Luna passes all 72 checks, including three
deleted-image rereads, two compactions, cold resumes and deletion of all three
owned workers and the owned parent. Earlier reproductions failed the native-image
oracle because SDK projections hid journal asset metadata. A preceding corrected
run passed 71/72, reporting one failed native-paste reread after compaction; that
intermittent failure did not recur in the final run and its precise cause was not
established. No verifier scenario or installed-extension/native-UX acceptance is
claimed by this attachment-only follow-up.

Journal-search assertions use `extensions/context-prune/test-support/history.mjs`;
that helper is not imported by production. Native history remains the user-facing
recovery mechanism.

## Live SDK checks

Requires an authenticated CLI and matching SDK. Set `COPILOT_EVAL_SDK` to that
SDK's `index.js`, then run:

```sh
COPILOT_EVAL_CLI="$(command -v copilot)" node evals/context-prune/live-sdk.mjs
```

The runner defaults to `gpt-6-astra`; `COPILOT_EVAL_MODEL` overrides it.
It dispatches real SDK slash commands with isolated tool-free generation workers.
Checks include repeated reductions, exact checkpoints, original journal survival,
unchanged non-tool narrative, recorded errors/status, cold resumes and cleanup.
Use `--two-compactions` for a shorter two-round replay, including task-record
readback and previous-index linking; the default still exercises four rounds.
The stable-record two-round replay passes 85 checks on CLI 1.0.121.

Use `--verification` for a separate no-argument verifier scenario: a recorded
pending task is already authorized, explicit invocation sends system-sourced
feedback, the main agent performs its one permitted diagnostic, and a second
review checks completion. A later turn is reviewed automatically without
re-enabling; an explicit stop must prevent new execution. Checks also compare
main/reviewer families and ensure the main model remains unchanged.
Workers remain tool-free and all owned sessions/runtimes are cleaned up.
Set `COPILOT_EVAL_MODEL` to an available Gemini model for the reverse direction.
Use `--verification-fallback` to inject a synthetic preferred-family availability
failure before worker creation and exercise an actual Grok reviewer. This does
not claim to reproduce a real provider outage; typed-outage classification,
policy/authentication rejection, session opt-in, reload and disablement are also
covered by deterministic tests.

Run `node evals/context-prune/active-handoff-live.mjs` for the bounded
active-turn integration check. It loads the production `extensions/context-prune/extension.mjs`
as an explicit SDK extension in an isolated CLI runtime and uses `gpt-6-luna`
for both the main session and the extension's real compaction worker. A random
synthetic pending action is guarded by the model's successful native
`session_artifacts.read` of `checkpoint.md`, then successful built-in `view`
reads of the exact workspace checkpoint and every saved task-record file.
No custom recovery reader is injected. The check requires two model-owned
handoffs separated by successful substantive task work, two clears, native
checkpoint-pointer and file reads after each clear, no restart/resume/follow-up,
and exactly one action per phase; it does not use a custom clear-only replacement
tool. The extension, parent SDK session,
workers and isolated home/workspace are stopped or removed. A compact
`report.json` under `evals/context-prune/.runs/active-handoff-*` retains the
complete synthetic checkpoint and task-record snapshots. This verifies the
SDK/CLI continuation path, not native TUI rendering or atomicity of the final
clear RPC.

Use `--attachments` for file-reference recovery, deleted image source recovery
from recorded bytes, native oversized-paste markers and permitted rereading of
changed text documents after drop, two compactions and cold resumes. Add `--hooks`
to exercise commit pre-tool hooks and transient progress delivery. SDK event
delivery alone does not verify visual TUI rendering.

Use `--idle-agents` for same-handle child follow-up after parent compaction and
cold resume. Add `--idle-agents-baseline` to omit reduction for comparison.
Cold-runtime agent-handle loss was observed both with and without compaction;
the runner reports that limitation separately rather than claiming restored
handles.

The runner creates an isolated home/config/workspace under ignored `.runs/`,
stops clients, deletes its owned parent/workers through the SDK and removes
owned run files. Never point it at an existing session. On forced termination,
verify the owned process has stopped before removing its specific run directory.
Do not publish local journals, identities, authentication data or run artifacts.

## Native attachment experiments

Run `attachment-restoration.mjs` with the same SDK/CLI environment variables.
The default loopback-only synthetic provider inspects outbound multimodal blocks
and image hashes; it replies ACK and is not an image-understanding model.
`--real-model` checks visual recognition with Astra. `--pdf` selects a PDF blob;
`--pdf-file` selects a path-backed PDF. Unsupported initial delivery is not a
restoration defect.

PNG experiments established that explicit asset-reference or original-byte
reattachment can work after cold resume. Bare clear/resume and composer push alone
did not restore model access. PDF baseline delivery was unsupported in the tested
configuration; PNG success is not generalized to PDFs. Production implements
file-reference recovery, not automatic native attachment replay.

## Coverage limits

The retained projection is labeled historical text, not native message roles or
provider-private reasoning. Provider-hosted tool payloads and subagent-only history
are not fully retained. Findings and summaries depend on model faithfulness;
schema validation does not prove semantic completeness. Reduction generation has
no input-budget preflight, chunking or guaranteed positive token savings.
Verification separately segments available recorded text and fails if extracted
notes exceed its reconciliation budget; a verdict still depends on model
interpretation and does not prove every instruction was preserved or obeyed.

Native-history recovery cannot recreate expired spill files or bytes omitted by
upstream persistence. Referenced files can change or disappear and require
appropriate permitted reading tools. Universal document/media interpretation,
custom-provider reproduction and real concurrent-input/native-compaction races
remain unverified.

Prior isolated native TUI checks exercised production compaction, automatic native
restart, same-session resume, `/version` dispatch and restart autocomplete. The
reported command-recognition failure was not reproduced; its cause remains
unconfirmed. The SDK driver is not a substitute for native UI testing, and stored
historical counts are not fresh validation of later changes.
The latest deterministic suite passes 196 checks. An isolated real-SDK probe
with mocked summary generation observed an actual cold resume, one system-sourced
automatic continuation and a main-agent response without tools; its synthetic
session and temporary home were deleted. Fresh real-model reruns pass 85 repeated
compaction checks and 26 OpenAI-main cross-family supervision checks, including
automatic later-turn review, corrective execution, re-review and an explicit
stop. Both runners deleted all ten workers and their two parent sessions.

An isolated native Orca terminal test on CLI 1.0.121 then exercised actual
`/handoff-compact`, exact-checkpoint clearing, native restart of the same session,
and one system-sourced automatic continuation without any human message after
the clear. The main agent reported that the synthetic task was complete and
performed no tools; the user confirmed that response was visible. The test
initially lacked experimental mode in its isolated home, so no extensions were
discovered until that setting was enabled and the CLI restarted. Folder trust
was answered by the user, not bypassed. Test processes were exited before
session/file cleanup. At that stage, live crossings of the 30%/80% thresholds
remained untested; their evidence was deterministic-only.

A subsequent unfinished-work fixture exposed an additional native rollover
prerequisite: the workspace checkpoint alone was insufficient without the
agent-private `checkpoint.md`. The compatibility fix initializes the tool
catalog, appends a revision-checked pointer to the verified replacement without
overwriting existing recovery notes, and verifies readback before clearing.
Focused failure/concurrency tests and an actual experimental SDK-host
checkpoint/clear check pass, with original history preserved and the owned
session deleted. That API integration check uses deterministic summary text and
does not establish native unfinished-work UX or live threshold coverage.

The subsequent native unfinished-work run did verify more than a terminal
acknowledgement: the retained context named the stable task-record index, whose
references resolved to the immutable handoff and topic document, and actual
successful `view` results matched all three saved files. The continuing main
agent queried same-session indexed cloud history for a random fact absent from
the replacement and every first-snapshot document, completed the previously
unfinished JSON/text artifacts, and reread the outputs. No human message occurred
between production clearing and task completion.

That run exposed a startup-permission race: continuation initially stayed pending
while a second extension awaited approval. After installing the
permission-completion retry fix and explicitly restarting the same session again,
exactly one system continuation completed the task. Two resumes occurred before
completion, so this does not prove a seamless automatic handoff on the final
candidate. A later real model turn initially reached 60,726/272,000 tokens
(22.33%), correctly leaving the earlier prepared-state records unchanged.

After an actual switch to GPT-5.6 Luna, genuine usage reached 63,962/200,000 tokens
and triggered a record update. Malformed generated summary sections failed
validation before publication or baseline advancement. An explicit six-section
format contract and a template permitting code-owned progress updates fixed the
retry; deterministic coverage also checks invalid-output preservation and retry.
At 64,868/200,000 tokens (32.434%), code published a new stable-index snapshot and
advanced the baseline to the actual usage, without clearing or restarting during
the update. Direct inspection verified the handoff and both topic files now
record completed Phase B, result `650`, the exact recovered archive, successful
output readback and no remaining work. Every new index reference resolved and
the previous-index link retained the unchanged prepared-state snapshot.

This controlled isolated launch used
`COPILOT_BACKGROUND_COMPACTION_THRESHOLD=0.9`; actual native metadata reported a
200,000-token window and 180,000-token native background threshold. Usage/window
events were genuine, not injected.

The fixed candidate's next bounded real-model growth reached 164,455/200,000
tokens (82.2275%). No manual handoff command was submitted at that boundary:
idle handling generated new records, read-verified checkpoint 3, applied an
exactly matching replacement, and requested restart. The journal recorded one
same-session resume and exactly one system-sourced continuation, with zero
human messages after clearing. Actual successful `view` results matched all
three new files: the stable index, immutable handoff and topic document. The
main agent correctly reported the already-completed fixture had no remaining
work. This latest snapshot linked the earlier 32.434% progress snapshot, and
all previously captured snapshot bytes remained unchanged; a direct main-agent
read of that earlier record-only snapshot was not observed.

The native UI showed a transient startup permission-pending notice, followed
by successful automatic retry, file reads and the final response without human
input. The saved continuation was consumed; real post-restart usage fell to
25,358/200,000 (12.679%), automation re-armed, and no extra clear occurred.
Disarming against stale high usage is additionally covered deterministically.
These observations establish the controlled native UX, not default-host behavior
when native background compaction competes at 80%. Earlier 85/26 real-model
evaluation counts are prior runs, not reruns of the final wording/prompt fixes.

The bounded two-phase active-handoff check passed with the phase-specific action
descriptions: `node evals/context-prune/active-handoff-live.mjs`. The retained
`evals/context-prune/.runs/active-handoff-52cc9c36-6e86-4e79-8d52-466285acd305/report.json`
records both model-owned handoffs, successful native pointer and file reads
after both clears, each phase action exactly once, no restart/resume/follow-up,
and `cleanupErrors: []`. An earlier run repeated the completed phase-one action;
the distinct phase descriptions address that observed ambiguity. This is one
controlled GPT-6 Luna run, not a general model-faithfulness guarantee.

The targeted active-handoff regression command passed 20/20 tests. The full
offline command completed with 233/238 passing; its five failures are in the
Windows records suite. All five unchanged failing selectors passed when
`TEMP` and `TMP` were redirected to the project-local
`.runs\validation-temp`: the default `%TEMP%`/`%TMP%` paths produce 8.3 versus
long-path mismatches and put fixture indexes outside the session workspace.
See `context-integration-report.md` for exact logs and commands.

Cleanup exited the owned native process, deleted the persisted fixture through
the SDK, verified an empty isolated session inventory and an absent session
directory, and removed the exact temporary homes, workspaces, scripts and logs.
An exact-ID query still returned the synthetic cloud history row. A specifically
approved native resume in a fresh isolated home failed before opening a session:
the history ID mapped to a task with no available resumable session. Consequently
native `/session delete` could not be reached to request synced-data deletion.
The cleanup attempt created no session or model turn and its temporary home was
also removed. Local cleanup is verified; synced-history deletion is not, and the
remaining cloud-index limitation was explicitly accepted before publishing.
