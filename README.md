# Copilot extensions

Custom extensions for GitHub Copilot CLI.

## Context prune

Explicit context reduction with recoverable session history and session opt-in automation:

| Command | Behavior |
| --- | --- |
| `/context-drop-tools [focus]` | Replace tool calls/results with concise findings while deterministically retaining non-tool text and readable thinking. |
| `/handoff-compact [focus]` | Save task records, compact now, and opt this session into periodic records and automatic compaction/continuation. |
| `/session-supervise [on\|off]` | Enable verification now and after each main-agent turn, or disable it; default is `on`. |
| `/context-cancel` | Cancel an unapplied operation. |

Slash-command code owns snapshotting, generation, validation, checkpointing, and
application. An isolated, tool-free SDK worker returns findings or a handoff and
task documents as JSON; the main agent is never prompted to orchestrate the operation. No
model-authorized apply or custom history tool is exposed.

Both commands save and read-verify the exact replacement before applying.
Compact also saves and verifies a private task-record index and topic documents
in the session workspace. Each compaction updates the same
`files/context-prune-records/current/handoff.md` and `current/index.md` paths,
pointing them at a new snapshot. POSIX publication is atomic; Windows uses a
rollback-protected junction swap with a brief possible missing-path interval
and validated interrupted-publication recovery (see the extension's recovery
notes). Earlier snapshots remain linked; the continuing
agent can read relevant topics as needed. Records summarize active context and
may be incomplete or stale; they do not replace the original journal.
Original session history remains available through native history queries and,
where permitted, the original session journal. No duplicate transcript archive
is created.

After successful `/handoff-compact`, this session alone saves progress records
after each additional **30 percentage points** of reported context usage and
automatically compacts at **80%**. Usage events only schedule work; idle-state,
queue, tool, permission and journal checks must still pass. Each compaction
resets the record baseline; updates advance it to the last saved usage.
Compaction re-arms only after observing usage below 80%, preventing a restart
loop on stale high accounting. Opt-in survives reload/resume, but is off by
default in other sessions. Record generation and compaction consume additional
model calls and credits; these are not free background bookkeeping.

`/session-supervise` or `/session-supervise on` enables supervision for this session until `/session-supervise off`,
including across extension reloads and same-session resumes. It reviews now and
after each natural main-agent turn ends, not after worker/subagent turns. It reviews available recorded
text from the entire main-session journal, including before reductions, using
isolated text-only workers. SDK code saves an evidence-cited report, sends
fallible corrective feedback to the main agent, then reviews again after its turn.
It continues until complete, blocked, canceled, or a safety/error boundary is
reached; it does not impose a review-round cap. It cannot grant permissions,
override a user stop, or prove that no instruction was violated. Other sessions
remain unsupervised. Canceling one review does not disable future checks.

Verification uses a different model family: Gemini for an OpenAI main agent,
OpenAI for Gemini, with Grok as fallback. It selects enabled Copilot models in
native catalog order and reports the chosen reviewer. Auto uses the latest
resolved main-model family; unresolved routing fails safely. There is no
same-family fallback or copying of custom provider configurations. A different
family reduces correlated-model bias; it does not eliminate errors or replace
independent testing.

### Install

Requires GitHub Copilot CLI with extension support. Earlier versions were tested
with CLI 1.0.103; stable task records and verifier feedback were SDK-tested on 1.0.121.
Compatibility with other versions is not guaranteed. The extension uses the SDK
provided by the CLI and has no additional package dependencies. The installed
`copilot` executable must be on PATH, or set `COPILOT_CLI_PATH`.

```sh
git clone https://github.com/supreeth20/copilot-extensions.git
cd copilot-extensions
mkdir -p ~/.copilot/extensions ~/.copilot/skills
cp -R extensions/context-prune ~/.copilot/extensions/
cp -R skills/context-compaction ~/.copilot/skills/
```

The copy commands replace matching files in an existing installation. Restart
Copilot CLI after installation.

CLI 1.0.121 requires experimental mode for extensions: start with
`copilot --experimental` (or enable it in settings and restart). An isolated
`COPILOT_HOME` does not inherit that setting from the usual home. The SDK
requires a registered internal transition adapter; its descriptor is discoverable,
but only code can authorize it. See the extension documentation for that constraint.
Slash commands are discoverable, but genuine native-style `on`/`off` argument
autocomplete is not exposed by the CLI extension API; type the argument explicitly.

On hosts advertising native `new_context`, also enable
`contextManagementTools` in that home's settings and restart. Code appends a
revision-checked recovery pointer to the agent's private `checkpoint.md` and
verifies it before clearing; existing checkpoint notes are preserved. Disabled
or unavailable native checkpoint tools fail before clearing. This setting also
exposes Copilot's own context-management tools to the main agent; generation
workers still have no tools.

**After each successful reduction**, the installed extension queues native
`/restart` to reload the same session. After compact mode, code then sends one
system-sourced continuation automatically; no user-submitted "Continue" is needed.
It only resumes previously authorized unfinished work and cannot override a stop.
New conversational activity suppresses a stale pending continuation.
Native folder-trust or extension permission prompts may reappear; these are not
bypassed. If restart is unavailable, exit and run the exact
`copilot --resume <same-session-id>` command printed by the extension. Do not
repeat an already-applied reduction.
Continuation is at-most-once, not guaranteed delivery: a failed or interrupted
send is not retried. After verifying reload, manually continue authorized work
if needed. Tool-output-only reduction does not opt in or auto-continue.

### Limitations

Retained messages and readable thinking become labeled historical text, not native
message roles or restored private reasoning state. Both modes preserve attachment
references in code, independently of generated prose. Existing documents retain
their paths; recoverable pasted/binary bytes are saved privately under the session's
`files/context-prune-attachments/` directory. The continuing agent is instructed
to reread relevant files with an appropriate permitted tool before relying on
their contents. Original files may change or disappear, and absent bytes remain
explicit recovery gaps. The text-only generation worker cannot inspect these files.
Summary fidelity depends on the model, and history cannot
recover expired artifacts that Copilot itself truncated.

Native large-paste markers are parsed in code into the same reference list, so
their session-owned text paths do not depend on generated summaries. Recorded
image bytes are saved proactively even when the attachment also has a temporary
file path. Ordinary document paths are not copied or frozen. See the evaluation
documentation for recovery tests and the earlier native TUI observations.

**Native attachment restoration is not implemented in this extension.** Separate
SDK experiments show that stored PNG assets can be reattached by asset reference
or original bytes after clearing and restarting. That requires an additional
native attachment send, or an extension composer push forwarded by the host;
putting an asset ID in the retained text does not do it. The implementation instead
uses file-reference recovery, not composer replay. See the evaluation documentation
for the tested scope and remaining gaps.

Generation uses the current model, context tier and reasoning effort with normal
Copilot authentication. Custom provider configurations are not copied; a
model/provider mismatch fails rather than silently switching providers.

See the [extension documentation](extensions/context-prune/README.md) for behavior,
safety checks, and recovery details.

### Test

Run the deterministic transformation and mocked-runtime regression tests with
Node.js:

```sh
node --test extensions/context-prune/*.test.mjs
```

Independent adversarial evaluations run with:

```sh
node --test evals/context-prune/independent.test.mjs
```

See [independent evaluation instructions](evals/context-prune/README.md) for
live SDK checks and explicitly classified upstream limitations. The combined
initial Windows regression/independent baseline passed 203 tests with Node.js 24.19.0.
CLI 1.0.122-1 SDK imports and legacy-option normalization were checked offline.
The Windows attachment follow-up passes 72 live SDK checks on GPT-6 Luna;
see the evaluation documentation for scope and an observed intermittent reread.
Other live/native counts below are historical unless explicitly noted.
The stable-record replay passes
85 real SDK/model checks, including two compactions and cold resumes. A separate
OpenAI-main verifier scenario passes 26 checks for cross-family review, corrective
feedback, main-agent execution, re-review, cold resume and a later explicit stop.
An Orca terminal test also observed automatic turn-end review and resume. A
synthetic terminal session ran `/handoff-compact`, restarted, and recalled its
constraints; an Orca structured-chat attempt instead sent the command as a prompt
and did not clear context. The focused attachment-path
scenario passes 63 real SDK/model checks, including recovering a deleted image
source from recorded bytes and rereading native pasted text after drop, two
compactions and cold resumes. The earlier
code-owned runner passed 121 repeated-reduction checks, including four consecutive
compactions; that is a historical result, not a rerun of the latest change.
Separate local live evaluations also
covered repeated/mixed reductions, recorded reasoning, actual slash commands,
history recovery, and same-session process resume. Private session journals and
local evaluation artifacts are intentionally not included.

A prior iteration also passed an isolated native Orca terminal test: compaction,
native restart of the exact same session, and one system-sourced automatic
continuation with no intervening human message or tool use. The user confirmed
the automatic response was visible. A real-SDK cold-resume probe with mocked
summary generation independently observed continuation. At that stage, live
30%/80% crossings remained untested.
The native-checkpoint compatibility fix additionally passes an actual experimental
SDK-host checkpoint/clear check with deterministic summary text; this is API
integration evidence, not native UX or live usage-threshold evidence.

A subsequent native unfinished-work fixture verified a retained index reference,
successful main-agent reads of the index, handoff and topic document, recovery of
an omitted fact from same-session indexed history, and completion/readback of
previously unfinished files. It exposed a competing startup-permission race;
after the fix was loaded with another same-session restart, exactly one automatic
continuation completed the task without a human message after clearing. This is
not a seamless fixed-candidate automatic-threshold run.

A genuine progress update subsequently passed at 64,868/200,000 tokens (32.434%)
on GPT-5.6 Luna: the baseline advanced, the stable index switched snapshots,
and the new handoff and both topic documents correctly described completed work,
result `650`, verified outputs and no remaining work. References resolved and
linked the unchanged older prepared-state snapshot, with no clear or restart
during the update. The first attempt failed safely on malformed summary output;
an explicit format contract and corrected template scope fixed the live retry.
This isolated launch raised native background compaction to 90%, without changing
usage accounting, to separate it from the extension's 80% path.

The fixed candidate then reached 164,455/200,000 tokens (82.2275%) through a real
model turn. Without a manual handoff command, it saved an exact verified
checkpoint, cleared context, restarted the same session once, and sent exactly
one system-sourced continuation with no intervening human message. The main agent
successfully read the new index, handoff and topic file, then correctly reported
no remaining work. The new snapshot linked the unchanged 32.434% progress snapshot;
that earlier snapshot was not directly read by the main agent. A transient
startup-permission notice was followed by successful automatic retry. Usage fell
to 25,358/200,000 and automation re-armed without another clear. This controlled
90% native-background configuration does not establish default-host behavior
when native background compaction competes at 80%.

The owned local test session and temporary files were deleted and absence
verified. Its cloud-indexed history row remained queryable; an approved isolated
native resume mapped it to an unavailable task, so deletion of synced history
could not be verified. No complete cloud-history purge is claimed.
