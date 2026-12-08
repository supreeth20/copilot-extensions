# Context prune

Code-orchestrated context reduction with explicit session opt-in for Copilot CLI. The original
implementation was tested on 1.0.103; stable task records and verifier feedback
were SDK-tested on 1.0.121, with native Orca terminal handoff/threshold checks
on that build.

| Command | Effect |
| --- | --- |
| `/context-drop-tools [focus]` | Replace tool evidence with findings, deterministically preserving non-tool text and readable thinking. |
| `/handoff-compact [focus]` | Save indexed task records, compact now, and enable periodic records, automatic compaction and continuation for this session. |
| `/session-supervise [on\|off]` | Enable verification now and after each main-agent turn, or disable it; default is `on`. |
| `/context-cancel` | Cancel before context clearing starts. |
| `handoff_context` tool | In an active main-agent turn, save and verify a bounded handoff, clear directly, then continue the same authorized task without restart or resume. |

These replace the earlier `/context-compact`, `/context-verify`, and
`/context-verify-off` command names. Existing supervision state and recorded
activation notices remain readable after the rename.

In a tested Orca structured chat, submitting `/handoff-compact` sent ordinary
message text rather than dispatching this extension command; a generated handoff
in that case is not a context clear. Use the Copilot CLI terminal surface when
extension command dispatch is unavailable.

For active continuation, ask Copilot to finish a specific already-authorized
task and, only if it needs a context handoff, use `handoff_context` as its sole
tool call before continuing. For example: “Finish the remaining test fix; if you
need a context handoff, use `handoff_context` alone, then read the native
`session_artifacts` checkpoint pointer and the exact verified checkpoint and
task-record files before continuing.” This tool is main-session
only, rejects sibling or unrelated pending work, and does not opt the session
into periodic or automatic compaction. It is not a threshold-triggered scheduler
or a way to interrupt an active unrelated operation. Slash commands remain the
idle-only fallback.

## Ownership

Each reduction command performs this pipeline in SDK code:

1. Refuse busy/unsafe state and snapshot the existing journal's event IDs.
2. Prepare durable attachment references, then ask an isolated, tool-free SDK
   worker for structured JSON text. Compact mode produces a concise handoff and
   task-specific detail documents.
3. Recheck state and validate the returned findings or six-section summary.
4. For compact mode, save and read-verify private indexed task documents. Assemble
   the replacement deterministically, save an exact checkpoint, and read-verify it.
   On hosts advertising native `new_context`, initialize the tool catalog and
   append a revision-checked recovery pointer to private `checkpoint.md`, then
   read-verify it. Existing native checkpoint notes are not replaced.
5. Recheck the snapshot and apply the replacement. Slash-command reductions
   use the short-lived `context_commit` adapter, persist compact-mode automation
   opt-in, and request native `/restart` for the same session. A model-owned
   `handoff_context` instead clears directly inside its terminal handler and
   returns to the host's automatic same-session model continuation; it neither invokes `context_commit` nor sets
   reload/continuation state.

For reductions, the main agent receives no preparation prompt and makes no orchestration calls.
Drop mode supplies only tool evidence to its worker, not narrative to rewrite.
Only compact mode loads the `context-compaction` skill. The skill governs text
content, not checkpointing, recovery, or application.

Commands wait for startup/idle resume-state inspection to finish, rather than
rejecting a no-op inspection as busy. A verified pending continuation remains
exclusive; concurrent context commands are still rejected while it runs.

The production code has nine modules: `extension.mjs` wires the SDK,
`runtime.mjs` owns the command pipeline, `generation.mjs` owns isolated workers,
`attachments.mjs` prepares durable file references, `records.mjs` saves task
records, `automation.mjs` persists automatic-handoff and continuation state,
`verification.mjs` projects/reviews the full recorded transcript and saves
reports, and `context.mjs` projects/replays recorded context. `test-support/history.mjs`
is only an evaluation helper; `privacy.mjs` enforces local storage permissions.
Production exposes and loads no custom history
search implementation. Legacy journal formats remain readable.

The SDK requires `history.clearContext` to run inside a tool handler and forbids
extension connections from dynamically replacing tools. One internal
`context_commit` adapter is therefore registered when the extension joins. Its
descriptor is deferred/discoverable, not hidden; there is no claim of zero tools
in the parent's catalog. Despite its name, it performs no Git commits.
It is inert without a command-owned, short-lived,
single-use authorization, exact random call ID/session/request scope and empty
arguments. Code invokes it directly with `session.rpc.tools.execute` and revokes
authorization afterward. The model cannot authorize or choose application. Other
clients' tools remain untouched. There is no `context_apply` or custom history
tool. Copilot may request session permission for the adapter's skip-prompt
capability when loading the extension.

The separate terminal `handoff_context` is callable only for the exact pending
main-session request whose assistant message contains that tool alone. It
rejects subagent calls, sibling calls, queued input, unrelated pending tools,
permissions, background work and cancellation/new input observed before the
first event snapshot or final clear request. Only the exact successful
`preToolUse` and `permissionRequest` hooks for this call are ignored, and only
when their matching hook completion has no supplied output. Other hooks and
hook output invalidate the operation. The tool prepares and read-verifies the
same private task records, workspace checkpoint and, when available, native
recovery pointer. It places the consumed operation identity in the generated
evidence, rejects summary/record instructions to repeat the handoff, and
blocks an immediate replay. A later handoff is allowed after substantive
successful non-recovery tool work on the same authorized task (including SDK
user messages with omitted source metadata); native rollover, system, and
extension-seeded inputs do not count as new authorization. Successful
substantive tool work may permit a later handoff only within the original
authorized task; those inputs do not expand its scope.
Then its own terminal handler performs `history.clearContext` directly; the
host continues the task in the same session (the journal may represent this as
a native `session-memory-rollover` message), without a user “Continue,” restart,
or explicit session resume. The tool does not automatically alter the
session-scoped automation opt-in.

The in-context replacement is already applied when continuation begins. Native
recovery is a separate artifact: first use built-in `session_artifacts` with
`operation: "read"` and `path: "checkpoint.md"`; then use a permitted built-in
file reader on the exact workspace checkpoint path in that pointer and the
reported task-record index/topic paths. Do not retry the handoff to read
recovery state.

Workers use a temporary isolated home/workspace, empty tool allowlist, rejected
permissions, and disabled extensions, discovery, hooks, shared session indexing,
skills and automatic compaction. Reduction workers use the active model, context
tier and reasoning effort with normal Copilot authentication; verification uses
a different family as described below. Selected configuration
is checked before and after generation; custom providers are not copied and a mismatch
fails explicitly. Workers are deleted and their owned runtimes stopped before
the replacement can be applied. Temporary workers are not replacement
conversations or handoff sessions.

Auto routing does not accept a fixed reasoning effort: workers omit that option
for `auto`, while still checking the model, provider and context tier.
The entrypoint imports the CLI-provided `@microsoft/copilot-sdk`; CLI 1.0.122-1
retains compatibility aliases for this extension's flat session options and hooks,
so its SDK normalizes them into the current nested option groups.

The CLI executable is resolved from `COPILOT_CLI_PATH`, the Copilot host
executable, or PATH. No additional SDK/runtime package installation is required.

Native `new_context` hosts require `"contextManagementTools": true` in their
settings and a restart so code can prepare the mandatory native recovery
checkpoint. Disabled, unavailable, conflicting or unreadable checkpoints fail
before clearing. The extension does not enable this setting itself. The setting
also exposes Copilot's native context tools to the main agent; isolated
generation workers remain tool-free. SDK hosts without native `new_context`
continue to use the verified workspace checkpoint alone.

## Preservation and recovery

Before compacting, the worker generates a concise handoff and one to eight
task-specific documents. For coding these may describe the specification,
implemented and remaining work, and verification; for research they may cover
findings, sources and open questions. SDK code saves them under the session
workspace's `files/context-prune-records/<operation-id>/` as `handoff.md`,
`topic-NN.md`, and `index.md`. A `current` directory-link switch updates
the stable `files/context-prune-records/current/handoff.md` and `current/index.md`
paths together on each successful record update or compaction. POSIX uses an
atomic symlink rename. Windows uses a directory junction (no symlink privilege
required), preserving the previous pointer while replacing it and rolling back
if publication fails. Windows cannot atomically rename over a directory junction:
readers may briefly receive a missing-path error during the switch. A process
crash in that interval can leave `current` unavailable and a `.previous-*`
junction pointing to the intact prior snapshot. Startup and later record reads
or publications restore a sole valid backup when `current` is missing. If the
new pointer already exists, recovery validates it before retiring stale backup
junctions; immutable snapshots are never removed. Ambiguous backups, foreign
targets, redirected files and invalid snapshots fail closed rather than guessing.
External file readers can still observe the brief missing-path interval.
It reads each file
back before checkpointing or clearing. Directories are private and newly created
files use private permissions.
POSIX storage uses owner-only directory/file modes (`0700`/`0600`). Windows uses
protected, current-user-only full-control ACLs, verified after application, for
saved attachments, task records, automation/resume state and verifier reports/state.
Files are written only after their containing storage directory is restricted.
Saved attachment permissions are reapplied before reusing recorded bytes.
An ACL failure stops the operation instead of treating POSIX mode bits as proof
of privacy on Windows.
If generation, validation, persistence or readback fails, context is not cleared.

The retained handoff identifies the index; the continuing agent can read the
index and relevant topic files with permitted tools as needed. Later compactions
update the same current handoff/index paths and link the preceding immutable
snapshot; tool-output reductions retain the current index. Older snapshot files
are not rewritten or deleted. These
are generated snapshots of **active** context, not a complete progress log: prior
details may only exist in earlier indexed snapshots or native session history.
Topics, completeness and factual accuracy depend on the model. Files can be
changed, removed, or lost with the session workspace; a path is not proof of
inspection. On later compactions, SDK code reads the current handoff, index and
topic files and supplies their contents to the tool-free worker. It rejects
redirected, invalid, missing, oversized or concurrently changed prior records
before clearing. The worker cannot independently read external files. Use native
history or the original journal when needed.

## Automatic progress records and compaction

A successful `/handoff-compact` explicitly enables automation for this session
only, persisted in private `files/context-prune-records/automation.json` and bound
to its session ID. Other sessions are disabled by default; tool-output reduction
and the active `handoff_context` tool do not opt in. There is no separate
automatic-handoff disable command.
`/context-cancel` cancels one operation, not the saved opt-in.

At each additional **30 percentage points** of reported context usage, code
updates the stable handoff/index/topic snapshot without clearing context or
restarting. The baseline starts at zero after compaction and advances to the
usage at the last successful record update; missed thresholds coalesce into
one update at the latest usage. A changed token limit resets the comparison
baseline. Invalid summary/document output is rejected before publishing records
or advancing the baseline. At **80% or higher**, compaction takes priority over a
record-only update. It generates records, validates/checkpoints/clears, and requests native
same-session restart. After each compaction the 80% trigger is disarmed until
reported usage is observed below 80%; stale high usage cannot cause a restart
loop. If the reduced context never falls below that boundary, it stays disarmed.

Usage delivery only schedules work. Operations wait for native idle and refuse
queued input, active processing, tools, permissions, background work or changed
journal evidence. Busy or failed work can be retried on a later relevant event;
crossing a threshold does not guarantee immediate execution. Native compaction
is separate and may act first. Model-generated progress records can be incomplete
or inaccurate. Each update/compaction uses an isolated model call, and automatic
continuation uses a normal main-agent turn: expect additional latency and credits.

After compact-mode restart, startup/idle handling verifies the exact saved clear
event and replacement hash, requires a subsequent same-session resume, and checks
for intervening conversation/activity and current idle safety. Any new human or
system-sourced message, assistant/tool activity (including subagents), context
transition, notification or abort suppresses the stale continuation. It consumes
the persisted request **before** sending one system-sourced continuation, with
no user-submitted "Continue". The instruction only permits concrete unfinished
work already authorized by the user; latest stop, pause, scope and permission
restrictions still apply.

Delivery is **at-most-once**, not exactly-once: a crash, error or cancellation
after consumption can leave work uncontinued, and an ambiguous send is not
retried. Let reload finish, then manually continue authorized work if needed;
never repeat an already-applied compaction to recover continuation. Unconsumed
requests blocked by transient unsafe state may be reconsidered at a later idle
or permission completion. Startup extension approvals can therefore finish
before continuation without requiring another main-agent turn.
Tool-output-only reduction still waits for a new user request after reload.

## Active-turn handoff

The model-facing `handoff_context` tool is a separate active-turn path. It must
be the only tool request in its assistant message and must match the exact
pending main-session `(session, call, request)` identity. Subagents, sibling
tool calls and unrelated pending activity are rejected before generation. The
active tool does not abort or deny unrelated work to create a quiet window. It
prepares the verified checkpoint and records, checks the journal and
cancellation state again, and clears directly from its terminal handler. The
host then continues this task in the same session (the journal may represent
this as a native `session-memory-rollover` message); it does not restart, resume,
or require a user-supplied continuation message. The continuation must read the
verified checkpoint and relevant task records before doing only the already-authorized
unfinished work. This tool neither opts into periodic records nor changes the
idle-only slash-command and 80% automation paths.

Cancellation, stop and changed-input events observed before the final
`clearContext` request prevent clearing. The SDK cannot make that final state
check atomic with the RPC, so a last-moment new input or cancellation can race
it. An RPC error can also leave the clear outcome ambiguous; the extension then
latches context operations, reports the saved checkpoint recovery information
and tells the agent not to retry. Once clearing is confirmed, later bookkeeping
or logging errors are reported as warnings while the terminal tool still
returns success, avoiding a replay prompt. These safeguards do not provide
exactly-once execution for arbitrary task side effects.

## Session-scoped verification and continuation

Invoke `/session-supervise` or `/session-supervise on` without a task description. Fixed
instructions derive requirements, scope, approvals, corrections and stop requests
from the main session. This enables supervision once for the current session:
review now, then after every natural main-agent turn end. The opt-in is saved
privately in `files/context-prune-reviews/supervision.json`, bound to the exact
session ID, and survives extension reloads and same-session resumes. Other
sessions remain disabled by default. `/session-supervise off` persists disablement
and cancels an active review. Neither command clears context or restarts.
The CLI extension API exposes slash-command registration, not genuine native-style
argument autocomplete. Type `on` or `off` explicitly; a command description or
argument validation is not autocomplete.

The native main-agent stop hook marks a review pending; a subsequent native idle
event starts it only after the parent is idle. No stop-hook `block` reason is
used: corrective feedback is sent explicitly with system provenance instead of
being mistaken for a human user request. Workers and subagents do not trigger
reviews. Feedback turns are already rechecked by the active verification loop,
so their stop events do not start nested reviewers.

SDK code selects an enabled different-family Copilot chat model in native catalog
order: OpenAI main to Gemini reviewer, Gemini main to OpenAI reviewer, then Grok
if the preferred family is unavailable. For other recognized families it tries
Gemini, OpenAI, then Grok, excluding the main family. Models requiring enablement,
policy-disabled models, non-chat models and configured custom providers are not
selected. Supported parent reasoning/context preferences are retained; otherwise
the target model's own defaults apply. Main-agent model settings are unchanged.
Auto/Fusion requires authoritative resolved-model attribution; unknown routing
or an unknown model family fails rather than claiming independence.

The chosen model is shown in progress and saved in each report. A typed upstream
502/503/504 query outage or model-specific rate limit can move review to the next
different family, restarting extraction rather than mixing partial notes.
Authentication, policy, account-wide limits, invalid model output and cleanup
failures do not trigger fallback. Unavailable candidates are not retried within
that review loop. No same-family fallback is permitted.

SDK code projects all available recorded journal text, including before context
clears, into chronological segments. Tool-free workers extract instruction and
action evidence; another reconciles the notes into `complete`, `continue` or
`blocked`, citing original user and evidence event IDs. System-sourced feedback,
tools and subagent messages cannot count as human authorization. Notes have an
explicit reconciliation budget; exceeding it fails without a partial verdict or
continuation. Binary contents, expired spills and unrecorded actions remain gaps.

Each verdict is saved and read-verified as a private JSON report under
`files/context-prune-reviews/`. Before feedback, repeated idle-state and journal
snapshot checks reject stale reviews. For `continue`, SDK code sends the report
and corrective instructions to the main agent as a system-sourced message, not a
new user request. The main agent performs permitted fixes/checks with its ordinary
tools and permission prompts; the verifier workers cannot act. SDK code reviews
again after the turn. It avoids optional polish and routine unnecessary approval
gates, but respects actual scope, revocation and stop/pause requests.

There is no fixed review-round limit. Completion or a real blocker ends the loop.
Repeating the exact same unresolved requirements, explanation, evidence and next
step also stops it as a declared safety boundary, not proof of a task blocker.
Worker generation has a three-minute timeout and a main-agent feedback turn has
a fifteen-minute timeout; errors, missing evidence budget or unsafe state stop
the operation rather than retrying indefinitely. Long sessions may consume many
worker calls. `/context-cancel` cancels review and requests abortion of an active
feedback turn; actions already performed are not undone. This cancels one active
operation, not supervision: subsequent natural turns are still checked until
`/session-supervise off`. Failures are reported and another later turn may retry.

Reviews are fallible model interpretations of extracted recorded text, not an
independent test execution or exhaustive proof of instruction compliance.
Different families reduce correlated-model bias but do not guarantee correctness.

## Retained evidence

Tool-only mode preserves recorded message content, distinct transformed user
text, finalized readable reasoning and blocks, phase, citations, order and
within-representation repetition. Mirrored readable fields are not duplicated.
Opaque ciphertext, native reasoning IDs/signatures and transient streaming
deltas are not copied. Previous findings are retained exactly on later drops.
Legacy generated operation messages remain recognizable, but literal user
examples of their markers are ordinary prose.

`clearContext` takes one string, not native message edits: retained messages and
thinking become labeled historical text, not restored roles or private reasoning
state. Attachments are preserved as recoverable references, not native message
replays. Findings are limited to 12000 characters each; schema/coverage checks cannot
prove semantic completeness.

Compaction includes recorded attachment text and metadata, including selections,
paths/ranges, display names, extension context and provenance. Binary tool
descriptions, asset IDs and resource URIs remain available as recovery references;
inline binary payloads are not copied into text. The worker cannot inspect binary
bytes or read referenced files. The skill requires preserving relevant attachment
requirements and references, explicitly distinguishing missing/uninspected content
from verified evidence. Native attachment roles and visual content are not restored.

Both modes retain a code-owned attachment-reference list in the replacement and
exact checkpoint, so a model cannot accidentally omit paths from a summary.
Ordinary document paths are retained without reading or freezing their contents.
Relative paths are resolved against the session workspace's working directory.
Native `<pasted_content file="...">` markers in user messages are parsed
deterministically into this list without changing the original message; their
existing session-owned text files need no additional copy. The registry survives
subsequent reductions even if generated summaries omit every path.
Pasted bytes, binary tool results and recorded binary assets without a durable
file reference are saved as content-addressed files under the session workspace's
`files/context-prune-attachments/` directory, with private file permissions.
Recorded image bytes take precedence over an image attachment's file path, so
clipboard images are saved before clearing even if their temporary PNG is gone.
CLI 1.0.122-1's public SDK history can omit native file-attachment asset IDs,
MIME metadata and private binary-asset events. For unresolved image-file
references, code streams the available original session `events.jsonl` at a
pinned file boundary and recovers only matching event IDs, attachment indexes,
names and normalized paths. A second bounded pass loads only referenced assets.
This supplements the durable reference list without rewriting retained message
attachments or the original journal. Windows path separator/case aliases are
accepted; filenames alone never establish an alias. Missing journal evidence
remains a recovery gap; invalid or mismatched journal evidence stops preparation.
These files remain for later reductions/checkpoints and last as long as that
session workspace; they are not a separate transcript archive.

The continuing agent must reread relevant paths with a suitable permitted
document/image/file tool before relying on their contents. Files can change or
disappear; unknown formats may need a document reader, and missing original bytes
are explicitly marked unavailable. Saving bytes is neither inspection nor native
reattachment. Invalid bytes or persistence failures stop before clearing.
On later reductions, content-addressed saved copies are checked against their
recorded checksum regardless of format: corruption stops before clearing, and
missing copies are marked unavailable. Ordinary source files remain mutable;
their current contents are not required to match original attachment metadata.
Native composer replay is deliberately not used. Separate SDK experiments proved
PNG reattachment feasible, but actual TUI native-attachment restoration remains
unverified and is not required by this file-reference approach.

Original journals are never rewritten. The retained context instructs the agent
to query native session history (`session_store_sql`) when information is missing.
If indexing lacks raw tool evidence, use the existing journal or referenced
artifacts only where access is permitted. There is no custom recovery tool or
duplicate transcript archive; task records are generated summaries, not an archive.
History cannot recover data Copilot never recorded
or spill files that have expired; absent outcomes remain unknown.

## Failure, cancellation and reload

Queued input, steering, unresolved tool/permission requests, running/orphaned
background tasks, idle non-agent tasks and native compaction block reduction.
Slash commands also require an idle turn. `handoff_context` is the sole
active-turn exception and accepts only its own verified main-agent request;
other pending work still blocks it. Idle subagents waiting for follow-up are
allowed and are not cancelled.
If one resumes during preparation, the repeated guards or new journal events
invalidate the operation. Clearing parent context leaves live idle subagents
usable, but reloading the CLI can lose their live handles: cold-runtime
restoration is a host capability, not provided by this extension.
New journal events invalidate the snapshot. Only usage-accounting flushes, the
exact nested code-owned transition request, the exact active handoff request
and its correlated successful pre-tool and permission hooks without output are
exempt. Hook-supplied context, failures, unrelated hooks and new conversation/
tool events still prevent clearing. An ambiguous clear error reports the
checkpoint and task-record index once; it is not safe to retry.
Invalid text or checkpoint readback aborts before clearing. `/context-cancel`
aborts generation/preparation, but cannot interrupt a clear already underway.

Both commands and the active terminal tool emit transient user-visible messages when starting, generating,
verifying the checkpoint and applying the replacement. These messages are not
persisted into the conversation or treated as snapshot changes.

A checkpoint saved before a later failure remains available and is reported;
unrelated/native checkpoints are not deleted. An ambiguous clear failure latches
context operations and reports recovery information; do not retry. After a
confirmed clear, bookkeeping and log failures return success with an explicit
warning rather than a failed terminal tool. Checkpoints are custom persistence,
not native compaction-counter entries.

**After each successful slash-command reduction**, the installed extension requests native
`/restart` using `session.rpc.commands.enqueue`, after checkpoint verification,
application and transition-authorization cleanup. Restart is a TUI-host command,
not a command available through the runtime's `commands.invoke` catalog. No
terminal keystrokes, process kills or model instructions perform the restart.
The native loader restores supported live sessions; folder-trust or extension
permission prompts may reappear and are not bypassed.

If restart is unavailable or fails, exit and run the exact
`copilot --resume <same-session-id>` command printed by the extension. An enqueue
receipt proves acceptance, not completed restart. Do not repeat an applied
reduction or continue task work before reloading: this CLI can retain stale live
messages after clearing. Failed/cancelled preparation and ambiguous clearing do
not request automatic restart. SDK-only evaluations lack a TUI host and keep
explicit cold resumes (`restartAfterReduction` is enabled by the installed
entrypoint, not by default in the reusable runtime).
For compact mode, an unconsumed verified continuation may run after this manual
same-session resume; if none arrives, manually continue only already-authorized
work.
Active `handoff_context` does not use this restart/reload path.

## Skill and tests

The original compact skill combines working-state retention and observation
masking from [Agent Skills for Context Engineering](https://github.com/muratcankoylan/Agent-Skills-for-Context-Engineering),
coverage discipline from [session-handoff](https://github.com/softaworks/agent-toolkit/tree/main/skills/session-handoff),
and brevity from [handoff](https://github.com/mattpocock/skills/tree/main/skills/productivity/handoff).
No third-party skill is copied wholesale or installed.

```sh
node --test ~/.copilot/extensions/context-prune/*.test.mjs
```

Repository evaluations and their limits are documented in
[`evals/context-prune`](../../evals/context-prune/README.md).

Native testing observed a genuine 32.434% record-only update, followed by
automatic compaction at 82.2275% (164,455/200,000 tokens), one same-session
restart and exactly one system continuation without human input. The continuing
agent actually read the new index, handoff and topic file; previous immutable
snapshots remained unchanged and linked. A transient startup permission notice
was followed by automatic retry. The already-completed fixture correctly
remained complete. An earlier unfinished-work run separately verified actual
history recovery, execution and output readback, but required a second restart
to load the permission-race fix.

The threshold run used only the isolated launch's
`COPILOT_BACKGROUND_COMPACTION_THRESHOLD=0.9` to prevent native default 80%
background compaction from preempting the extension. Usage/window accounting
was genuine. This is not verification of the default-host race; see the
evaluation notes for exact evidence and remaining limits.
