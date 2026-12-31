# Personal Agent design decisions

**Design decisions, 2026-12-17.** See [architecture](../ARCHITECTURE.md) for the implementation
map and [README](../README.md#run) for supported configuration. The
[migration notes](#migration-notes) describe how existing installations upgrade.

The user should be able to start a design discussion in QQ, continue it in
the Console, ask for an independent review, and change the default model
without moving the conversation or redeploying the service.

## One owner across clients

An adapter verifies the sender and maps them to a principal. The same
verified owner has the same authority in QQ and the Console, including
access to published profiles, skills, MCP tools and Runtime publication and rollback.
Switching clients alone must preserve conversation continuity and available
tools. Provider credentials authorize calls to a provider. They cannot
establish who owns the assistant.

Clients choose how to present the same operation. The Console might show
an inline diagram or an interactive diff. QQ might deliver an image or a
text summary. Both clients should see the same published state.

Choose the trust boundary once. In this private single-user deployment,
network access to the trusted LAN endpoint admits the Console immediately.
The user already entrusts that network with private history, Bash and
automation. A second password for a subset of tools made identical requests
behave differently across clients. Anyone who can reach the endpoint now
has that full authority. Keep it private.

The QQ adapter extends this boundary to one original sender. It checks the
platform, private chat, sender metadata and persona, excluding forwarded and
quoted messages before transcription or forwarding. Trusted turns use the
same configured private origin as the Console. An Origin header constrains
browser requests. Any non-browser client can set it. A service bearer,
principal string or surface name alone cannot grant Runtime access. Background
jobs and delegated tasks retain their own tool restrictions.

### Follow the same conversation in the Console

Opening the Console after a QQ alert should show the alert where it occurred.
For example, two stock alerts may precede a request to turn off the air
conditioner, with a recovery notice after the answer. Replay the principal's
retained outbox from `after=0` and merge by creation time. Deduplicate by
event ID because separate alerts can have identical text. Keep notifications
out of Pi's branch and A2UI replay. A background task can send an alert
without opening an episode, and its private instructions must stay hidden.

When a private review finishes, publish only the main Agent's committed
`completed` or `decision_required` text. Store the assistant reply and
its notification in the same transaction. Use the event ID for identity
and bind the message to the principal and episode at publication time.
A Worker can finish in a later episode. Its original receipt still identifies
the assignment. A tool proposal alone may be cancelled before commit.
Old alerts keep their original presentation.

The Console reads these replies in episode history, including after the
outbox rolls over. Its unfiltered `history=1` subscription skips the matching
pushes. QQ and Android receive them on their existing subscriptions.
Exploration findings and service alerts stay in the notification timeline.
After a restart an HTTP error can leave the browser's event stream closed
while ordinary chat works. [Reconnect](../web/src/events.ts) using the last
received notification sequence, with backoff even if the login check also
failed. Stop on confirmed logout or unmount. Returning to a suspended tab
should recover a half-open connection without replaying any user request.

For foreground turns completed outside the Console, compare the latest
episode page's `historyVersion` with the `history` event sent on connection
and on changes to Console subscribers (`history=1`). This also covers a
turn completed while disconnected. Send no SSE ID for this event so the
browser retains its notification cursor. Refresh after local submissions
settle. Check both the [Console API](../tests/console-api.test.ts) and
[timeline](../web/tests/timeline.test.mjs) fixtures.

Console completion and history use [the same projection](../src/assistant-text.ts).
A tool preamble can appear during streaming. After completion only the final
answer remains, with tool records, their recorded durations and validated
surfaces. If the provider supplies both commentary and a final answer, keep
the final blocks. For providers without phases use the last completed reply.
Never project reasoning blocks. QQ retains its own progress delivery policy.

If a turn has tools but no answer or surface, show whether it is still
running or ended without a reply. Only the latest completed, explicitly
tagged commentary may accompany that status as progress. Replace it on
success. Pi records a stalled request and a manual stop as aborted, so
keep a private timeout marker outside model context. Refresh Console
history when a QQ request fails as well as when it succeeds.

Place replayed notifications after the history cursor is known. Keep
following the latest message as media and cards load. A scroll event
at the last position written by the app can arrive after the content
has grown, even when the reader has never scrolled up.

Console and QQ send the same ordered image blocks. Keep draft photos in
memory and send them only with an explicit composer submission. A card
action must leave them in the draft. Display local thumbnails above the text. On reload, link each picture
from the visible user turn to an authenticated, same-origin image route.
Recheck episode ownership and current branch visibility on each read.
Keep image bytes out of the history JSON and use the count as a fallback
for transcripts that no longer have picture blocks.

### Owner attachments across channels

Console files and large pastes follow the same explicit-send rule as
pictures. The [HTTP ingress](../src/http.ts) admits uploads on owner chat
turns authenticated by a Console session or the trusted LAN. A service
bearer can still supply Pi images without creating workspace files.
Neither a surface name nor a principal string grants access to private
originals. The same owner can send a ZIP from QQ and inspect it in Console.

Keep exact bytes under [server-generated IDs](../src/attachments.ts)
before preparing a picture for the model. Preserve the existing `attachments` field
for documents and keep `image_originals` separate so history shows each
picture once. Authenticate original downloads and check episode ownership
and branch visibility. Foreground `read_attachment` looks up a visible
upload on the current branch or a standalone download recorded privately
for this owner. A 40,000-character log can be read in chunks while the
question stays in the bubble. Office and PDF text extraction runs in a
separate process with a timeout and bounded output.

The upload byte limit does not bound decoded pixels. A 5748 × 3824 JPEG
can exhaust the 512 MiB Agent container during full-resolution decoding
and resizing. Decode base64 once and share those bytes with original storage
and [prompt preparation](../src/prompt-images.ts). Use Pi Durable's
`pi-images` worker to fit one image at a time to the selected model's
limits. It can downsample JPEG during decoding. Preserve the order and
put coordinate hints in the turn header so the saved caption stays intact.
Reject the whole turn before inference if any image fails. Skip Pi's second
resize only during prompt preparation and restore it before tools run.
Check the [provider fixture](../tests/chatgpt.test.ts) for cancellation,
mixed sizes, corrupt input, exact originals and replay of the scaled preview.

The [binary import](../sandbox/agent-sandbox/attachments.mjs) accepts up to
20 MiB at a time over the authenticated sandbox connection. It excludes
commands and other writers, verifies size and SHA-256, rejects links and
publishes a file without overwriting an existing one. The Agent supplies a
sanitized leaf beneath `/workspace/attachments/<id>/`. Display names and
file contents remain untrusted. Only verified copies get a `sandboxPath`.
Retry a rejected busy import briefly with the same ID and bytes. If the
sandbox remains busy, is unavailable or runs an older release, keep the
private original and report `sandboxError`. Use `read_attachment({id,sandbox:true})`
to restore the copy without another email download.
An identical file succeeds after a lost response. Preserve edits on conflict.

The workspace persists across conversations. Only the configured owner's
executions can use its Bash, including allowed child and extension calls.
Without an explicit owner, skip publication to the shared sandbox. Keep
private original reads scoped to authenticated foreground turns. Exercise
cross-channel recovery, denial, restart and original download in the
[Console API](../tests/console-api.test.ts) and link, checksum and conflict
handling in the [sandbox tests](../tests/sandbox.test.ts).

## Resolve presentation per delivery

An owner may ask for a dashboard in Console and continue the discussion in
QQ. Preserve the model selection rules, principal, conversation and tools.
Describe the dashboard in text on QQ. The owner can still change Console
preferences from QQ. Creating another role or session for this switch would
split the context the next answer needs.

The [adapter table and format enum](../src/output-formats.ts) define the
renderers that exist. A surface ID alone cannot establish visual support.
The QQ adapter also sends one and consumes text only. Resolve known adapter
names first. Keep v1 compatibility for HomeView's arbitrary group IDs on
temporary and preview requests, desk-main, dev-preview and surface-less
actions. Unknown chat clients and other AstrBot transports get text.
New adapters should declare their mapping and test the actual receiver.
Keep `replyModes` for transport. A speech input can still receive Markdown.

[Runtime](../README.md#runtime-output-formats) publishes an optional override
per channel and one default. The chosen list can narrow what the renderer
supports. Text always remains available. Capture the intersection once
with each delivery, including a steering replacement. A publication during
a turn cannot change its instructions or delivery checks. Keep format-only
changes out of the session tool revision and keep subagent profiles independent.

The latest turn header carries the effective names and short format guidance.
Attach the detailed A2UI catalog only to the model input for a visual turn.
Keep it out of stored history and the shared tool prefix. A model might still
call the tool after reading an earlier visual exchange. Check the same
selection before validation, state mutation, streaming and history capture.
Keep Markdown as guidance so a request for source code can return literal
syntax. Rendering new content such as diagrams requires an implemented
renderer, tests and a capability entry before adding a Runtime option.

### Console drawings and browser access

SVG and Mermaid are fenced diagrams for Console text deliveries. Their
availability follows the same Runtime selection as the turn header. Include
the selected guide only in the current model input. Preserve the effective
format names for SSE and history replay. A2UI remains the interactive UI
protocol. For example, show a simple data flow in Mermaid, a custom
cross-section in SVG, and a form in A2UI. Scoping a turn to `text` leaves
diagram fences as copyable code. Never inject model XML into the page.

A partial XML token is not a drawable element. Parse a bounded subset
incrementally, resolving colors and adding validated elements at most once
per frame. Test a split attribute and an interrupted group. Reject unsafe
attributes before drawing. Layout an entire Mermaid block once it closes
because a new edge can move every node. Compare live and replayed output
and test narrow screens, malformed diagrams and source-only replies.

[Browser access](console.md#private-browser-deployment) belongs to the
logged-in Console. A discussion of browser tooling can contain the same
words as a request to take over a live page. Keep manual access in More.
For an inline card, require both a live browser command and relay activity
since that command began. Pi sends only the timestamp on tool completion
so a redacted URL can still qualify. Test unrelated bash commands, discussion
of agent-browser, a disconnected relay, a second device
during takeover, a sensitive page, disconnect and history replay.
Use the native Selkies client for the live desktop. Stretching a CDP
screenshot to the viewport loses resolution and bypasses native input.
Hold exclusive control for the lifetime of the authenticated stream.
Thumbnails remain separate from interaction.
A saved message must never fetch a current screenshot.

Keep existing Bash Playwright scripts and expose [Computer Use](computer-use.md)
as a separate, optional tool. The [two clients](remote-browser-entries.md)
follow the same [selection guidance](remote-browser.md). For example,
use Playwright on an ordinary form and the desktop for authorized interaction
with a known mainland China operator. The model chooses the tool. A failed
click must never trigger automatic replay through another backend. Test
both clients against human takeover and stale screenshots.

## Finish accepted turns across disconnects

Before admitting an authenticated owner chat to the mailbox, commit the text,
request ID, time and attachment count in the private automation database.
Exclude previews, temporary turns and A2UI actions. Remove the entry when
execution settles. A replacement writer exposes the most recent 20 remaining
entries on the owner's latest Console page. Dismissing a backup clears only
that entry. These records are outside Pi history, recall, tool input and
notifications. A crash may follow a tool side effect or a saved reply.
Never infer that a missing receipt means it is safe to repeat work.

The Console keeps a per-request, per-owner text backup in tab session storage
until the service acknowledges the upload. A disconnected tab can still hold
the media in memory. After reload, ask the owner to reattach it. Present
unconfirmed text separately, leave newer drafts alone and require explicit
submission. Test killing the writer after admission, reopening it with the
same state, losing an upload before admission and stopping a live turn.
Check that each input appears once in recovery and no POST is replayed.

Mobile tabs can suspend or lose their transport between two model events.
The mailbox owns accepted work in both JSON and SSE paths. Count stalls
during execution, including after a disconnect. A slow earlier turn can
occupy the principal for several watchdog intervals. Drop outstanding speech
when its listener disappears. Only an explicit stop should cancel a request
on behalf of the Console.

Test closing a page while queued and while Pi is using tools. Reopen it
before and after completion. The Console checks the existing request and
reads saved history to avoid repeating side effects. Stop a queued request
and an active one separately. Preserve steering semantics. Send one optional
Web Push on successful final output to the originating Console session.
Suppress it on supersession, cancellation and failure. Notification delivery
can fail independently of saving the reply.

## QQ progress and attachments

A QQ stream once displayed only the first character of a pre-tool message
while the Agent spent minutes using a browser. A follow-up screenshot then
reached AstrBot's independent conversation. These are separate decisions.

* The Bridge checks the sender and persona, then claims the private message
  before loading media. Explicit quotes and forwards stay outside the
  owner's history. Explain unsupported input in QQ. Never pass an attachment
  failure to the native LLM or silently submit only the caption.
* For one sender, private chat and persona, collect text, pictures and files until
  one second of quiet or three seconds from the first event. Keep their
  order and attachment numbers. Fetch files only from approved QQ media
  URLs in the original event. Voice travels separately.
* After the Agent reports thinking or tool activity, the next text-only
  burst in that chat may steer. Each applied correction reopens steering.
  Keep earlier media ahead of later text. A queued status
  alone cannot authorize steering. A late QQ interrupt must queue if a
  different chat or Console has taken over the principal.
* Pi drains steering after the entire batch of tools finishes. The Agent
  sees token deltas before the Bridge, so it queues follow-ups from the
  start of an answer. Treat unclassified text as an answer until the
  provider identifies commentary or resumes tool activity. This protects
  the reply even when the provider supplies a phase only at text completion.
  Suppress a superseded delivery
  even when its stream has accumulated text. If Pi queues the follow-up
  instead, deliver each answer to its own caller.
* [QQ C2C replies](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html)
  have a four-reply budget per inbound message for 60 minutes. Reserve
  one for the final and count a single typing notification conservatively.
  Attempt at most two distinct progress messages even on timeouts, since
  QQ may already have accepted the send.
* Accept up to nine images and files totalling 20 MiB decoded per turn. The 28 MiB
  private turn body accommodates base64 and JSON. Keep the 128 KiB cap
  for text-only turns.
* The Agent sends pictures as Pi image blocks in the same user turn. Model
  selection stays with ModelPool. Require image capability for retries too.
  The turn header carries a count so a decode failure stops before inference.
* Preserve Pi's [Responses phase](https://developers.openai.com/api/docs/guides/reasoning)
  signatures in history. A completed commentary block can precede a tool or
  share one response with a final answer. Deliver it at text completion.
  For providers without phases, use the completed text accompanying a tool
  call as progress. Never forward thinking blocks, raw arguments or partial
  tokens. Only the final answer belongs in QQ's completed output.
* The model summarizes the result in that final answer. Keep the original
  private transcript available for follow-up questions and ordinary context
  compaction. The Bridge owns QQ delivery and duplicate suppression.

Verify with [the provider fixture](../tests/chatgpt.test.ts), the
[turn contract cases](../tests/output-formats.test.ts) and the Bridge
tests. Send text, an image, then a follow-up in the burst window. Confirm one
turn, a complete progress message before the tool, a separate final answer,
and preserved image and phase history on the next Console turn. A corrupt
image must never reach the provider. A failed progress send must leave the
final reply deliverable. Exercise a long stream with repeated updates, a
text correction during a tool call, and a late interrupt after a chat switch.

## Publish directly and enforce limits where actions run

The former approval queue intercepted publication of profiles, skills, MCP
configuration and extensions. It could stop a persistent change. It did
nothing when an already available tool wrote a file or invoked a worker.
A confirmation field supplied by the calling model also fails to establish
that a person authorized an action.

The owner-facing Runtime tool now validates and publishes a snapshot in one
operation. Keep version history and direct rollback. A failed validation,
cancelled verification or failed extension test must leave the last working
version intact. Never publish an old pending request during migration.
Credential input is a separate private operation. Keep tokens out of chat.

Direct publication trades a second human review for immediate execution of
requested changes. Validation checks structure and behavior in a test
environment. It cannot infer intent. Keep tool allowlists, isolation and
caller restrictions at the point of execution, including nested calls.
If interactive consent is introduced later, the harness must intercept the
actual operation with its resolved arguments and verify the user's choice.
There is currently no general allow-once or persistent consent prompt.

### Owner MCP discovery

Only the default principal's admitted foreground execution gets the MCP
management actions of `runtime`. At native dispatch, take the callable
external names from [the registry](../src/mcp-registry.ts) and intersect
them with the role and task restrictions. The child's own codemode session
checks the selected names, publication and credential generation again. A new
publication requires a new delegation. Losing a grant blocks access even
in a running child. Never copy a token into its receipt. An ordinary bearer,
trigger, private review or verification task gains no external names from
this path. The headless extension client stays independent. See the
[delegation and revocation tests](../tests/subagent-mcp.test.ts).
Both interactive paths share
the concurrency limiters, Email restrictions and Worker origin capture.
Hybrid keeps HA direct and the others in codemode. The managed session
builds the Pi catalog from mounted definitions at each turn boundary.

[Discovery](../src/mcp-discovery.ts) uses the existing HTTP bindings and Pi
client. External requests retain the exact HTTPS destination and proxy.
Redirects and OAuth negotiation are unavailable. A scan allows six seconds
for connection and six seconds for listing, 64 pages, 1 MB per message and
1,024 tools. Reject duplicate cursors or names and incomplete scans. Never
return raw exceptions, cursors, authorization data or server instructions.
Ordinary management reports identifiers and structural schema fields. For
external services it applies any explicit selection in `mcp.json`. Hidden
tools contribute only to a count. Treat all remote metadata
as untrusted, including descriptions, annotations and schema fields.

An owner investigating missing tools may need the actual replacement names
and schemas. A direct `runtime` call with `action:"mcp_discover"`, a configured
server and `view:"offered"` creates a [private projection](../src/mcp-offered.ts)
from the same scan before applying the execution allowlists. It uses the
existing destination and identity. Ordinary discovery and registration still
consume only the selected tools. The same scan can stage a fresh permitted
catalog. Paging through the projection grants no additional access.
The Email draft policy applies to both views.

An external credential identifies a server, its exact HTTPS destination
and its bearer. Binding a second list of tool names to the credential made
an upstream rename require host access or another token entry. The owner
now manages the selection in one place. A direct user request to enable
tools can authorize adding their names to the draft. Publication makes
a fresh, independent connection and verifies the requested names before
committing. Check `runtimeAllowed` for membership, `callable` for current
dispatch and `blockedBy` for the first failed check. The upstream identity
sets the maximum access a trusted owner session can enable.

Pages contain up to 32 tools and 32 missing names. Details use a bounded
schema subset, filter known credentials and sensitive fields, and omit
defaults, examples and remote references. Contract details have a 16 KiB
limit per tool and a 2 MiB budget per scan. Each model input includes up
to 96 KiB of requested results. Older pages can revert to receipts once
seen. Request fewer details together on `turn_byte_limit`. Item IDs remain valid
for detail lookup while the same snapshot is current. Check
`partial` and `omitted` before assuming the response is complete.
An incomplete wire scan fails without serving a previous private snapshot.
Use fresh discovery after a new scan, binding or Runtime revision change,
or a new foreground delivery. A script cannot initiate a private probe.

Trust belongs to the configured endpoint and its identity. A server can
change its implementation while leaving a description intact. Conversely,
changing a few words in a Worker description once disabled dispatch across
restarts, even though the Agent supplied its own description. Accept current
schemas and descriptions from a successful scan. An omitted `tools` field
includes newly offered names. For a service restricted to `["search"]`,
adding `publish` upstream must leave it unavailable. A missing tool drops
out of the catalog. Keep task restrictions, input validation, and local
rules such as draft-only email at execution time. A read-only hint never
grants permission.

The runtime ignores old rows in `runtime_mcp_contracts`. Keep the old table
for recovery. Returning to an older binary can restore its earlier checks.

Each external service retains a private snapshot of the last attempted
binding, even on failure. Every owner turn checks local bindings before
mounting tools. Changed credentials retire the old client and trigger one
new scan for that service. The check before dispatch also blocks old calls
mid-turn. A failed attempt can recover when the file is corrected. Checking
an unchanged binding adds no network traffic. Publication rechecks every binding
after verification so a concurrent rotation cannot publish stale definitions.
A changed Runtime publication replaces the registry on the next owner
turn. Until then management reports `next_owner_turn_required`.

A fresh connection isolates paging and negotiated header metadata from
in-flight requests. Both refresh actions therefore rebuild the transport.
A failed scan closes the candidate, blocks that service and marks historical
inventory stale. If a service removes a tool, the other tools on its
complete list stay available. Successful probes can revoke access immediately.
Discovery, refresh, reconnect and automatic rebinding stage replacement
clients. Dispatch checks the active generation, owner, resource revision and external binding again
after waiting for a concurrency slot. Existing calls finish on the retiring
connection. Received `notifications/tools/list_changed` invalidate the
generation before another dispatch or status check. The next eligible
owner turn can load a fresh catalog. External GET streams
stay disabled and stateless subscriptions are not opened. A server may send
no notification, so explicit discovery remains available.

A local deadline can expire after the server has acted. The owner registry
and headless extension client report that the outcome is unknown and never
replay the call. Closing a shared client would disrupt unrelated requests.
Keep a live connection and any verified replacement. A server-supplied error
code alone cannot establish that the local deadline expired. Authorization
failures, changed bindings and catalog invalidation still block dispatch.
When a call receives HTTP 401 or 403, discard any refresh that was already
in flight. A later explicit refresh can verify access again.

If the owner client closes, use the staged replacement when available.
Otherwise the next authorized foreground turn gets one connection and catalog
scan under the existing binding and tool selection. A failed scan
stays blocked. A recovered connection must return a tool response before it
can trigger another automatic recovery. Explicit refresh and credential
rotation remain available. Neither recovery nor status runs a business call.

Regression cases in [registry tests](../tests/mcp-registry.test.ts) and
[Pi integration tests](../tests/agent.test.ts) exercise paged HTTP discovery,
failed authorization and recovery, catalog changes, restricted metadata,
draining connections, revocation, actual direct and codemode declarations,
Worker correlation and owner-to-bearer isolation.

### Email attachments

List metadata first and download only the selected originals. The built-in
Email MCP sends `content_base64` and `file.blob` in structured data and
mirrors both in text. A 381,192-byte file therefore contributes 2,033,024
bytes before framing. Keep the normal MCP message budget. The
[download adapter](../src/email-download.ts) strips these fields from the
JSON or SSE stream, decodes only the structured body and validates the
correlated response, filename and byte count before importing. Other
tools and other servers retain their regular response handling.

The managed catalog, native Pi and headless extension client all return
the same receipt. File or storage errors stay local to the download and
never replay it. Authentication failures retain the normal service policy.
The [fixtures](../tests/email-download.test.ts) exercise both transports,
split fields, overlapping calls, response limits, interrupted transfers and
storage failures. The [Pi test](../tests/agent.test.ts) compares both
copies against the original and checks what reached the next model call.

### Email drafts

Email MCP combines reading and composing in `messages`. Omitting `draft` on
`new`, `reply` or `forward` would attempt immediate delivery. Keep these actions
available for drafts and leave delivery to the user's mail client. Apply the
[email policy](../src/email-mcp.ts) before registering tool descriptions so the
initial catalog, live discovery and message help all describe the same behavior.
Enforce it again on each call, including saved extensions that skip Pi discovery.
For example, an old reply call with `draft: false` must reach the server once
with `draft: true`. A read call should reach it unchanged.

## One model decision per execution

The conversation itself can be the work. The user can talk directly to a
strong model throughout a discussion. Requiring a cheaper model to summarize
every question and answer would lose context and add latency.

| Responsibility | Owner |
| --- | --- |
| Available physical models, supported settings, provider access and credentials | Deployment and ModelPool |
| Persistent default and optional exceptions for voice, triggers (including schedules) and subagents | Runtime |
| An intentional model choice for a specific job or role | Saved task or subagent profile |
| A temporary selection for this invocation | Caller |
| Actual model, reasoning level and reason for selection, including retries | Execution runtime |

For example, the owner can choose a strong default, a low-latency voice
model and a cheaper trigger model. Both QQ and Console text turns follow
the default. A voice turn can request low latency in either client. Adding
a text client requires no new model setting.

Resolve choices in this order, highest priority first.

1. Explicit choice for this invocation.
2. Explicit choice saved on the applicable task or profile.
3. Override for this execution kind.
4. Runtime default.

An omitted choice follows the current settings on the next execution.
A saved choice stays fixed until edited or cleared. A child without a
model uses the subagent override or default. A parent's temporary choice
does not propagate. Keep the resolved choice through tool continuations.
Record any actual fallback separately so the assistant can explain a retry.

Memory work follows its own execution scope. Resolve the current Runtime
default and reasoning level at the start of each reflection or Dreaming
pass. A temporary voice or trigger choice must not become the next
maintenance model. Compaction follows the actual working model, including
any retry that changed the active route. Forward the session cache key.
The summary prompt differs from a chat turn, so verify cache usage before
assuming a hit. Use Pi's registered model runtime for every path so
subscription calls go through account authorization.

With ChatGPT enabled, Recall uses the physical GPT-6 Luna high route.
An OAuth outage must never shift Recall to a metered fallback. Without
the subscription provider, use the deployment default unless it is
DeepSeek Flash, in which case leave Recall unavailable. Seed unpinned
triggers and schedules with Luna high on subscription deployments when
no deployment trigger choice exists. A saved override still wins.

The owner can ask the assistant to inspect, validate, publish, read back
and roll back these settings through Runtime. Show the effective change
before claiming success. A draft has no effect. A published change
survives restart and applies to new executions. Keep provider secrets out
of editable settings. Answer “Which model is replying?” from live execution
state. Memory and a configured default are unreliable evidence of what ran.

## Keep the main Agent available

Use one writer for the principal's conversation. The main Agent handles
discussion and supervision. Native children and Workers run in their own
execution contexts. Dispatch returns an admission receipt and observation
reads the latest facts. The main Agent can record a next check and end
its turn immediately. A terminal result or question schedules a private
review. Progress updates alone require no model call.

### Schedule background work with Pi Durable

The [shared Harness](../src/durable-work.ts) runs one `personal.supervise`
background task per active inbox. A principal has an inbox for private
reviews and each native child has its own. A task drains one phase,
continues when more work is ready, sleeps until a retry deadline or waits
for an inbox signal. A new receipt can wake a delayed task early. Coalesce
signals during an active step and check the inbox again before sleeping.
Publish the next signal key before committing sleep. A callback can arrive
on either side of that commit. The user never waits for a sleeping task.

Keep interactive steering in Pi AgentSession and priority in the principal
mailbox. The existing session supplies the tool policy, MCP registry,
memory projections, streaming reply and compaction hooks. The Harness
owns scheduling and restart recovery. Its only task inputs are addresses.
The standalone fixture runs without Pi dependencies.

The two SQLite files have independent commits. Commit the receipt or
assignment first, then signal its task. On open, reconcile live Durable
tasks with outstanding application rows in both directions. A missing
wake must leave the assignment recoverable. A duplicate wake must be
harmless after the receipt is closed. Capture interrupted Worker claims
when the store opens. A child can claim a new ticket before HTTP starts.
Treating that claim as interrupted at listener startup would schedule it
twice. See the [process exit and signal tests](../tests/durable-work.test.ts)
and [receipt recovery tests](../tests/worker-events.test.ts).

A new message chooses the reply destination when Pi consumes it at a tool
boundary. Keep pending QQ and same-session Console text in arrival order
through the current tool batch. Pi can read the entire burst together.
Remove a cancelled message by identity, including among identical texts.
On an early stop, give any unconsumed inputs a full turn in order. Files
and images retain full-turn validation and their place in the chat. See
[foreground steering](../tests/foreground-steering.test.ts). Preserve earlier delegations
across a steering handoff or a foreground disconnect. Let the model resolve
each intent. A message can withdraw permission to post entries, continue
an attachment investigation and ask for design advice at the same time.

[Work contexts](../src/work-context.ts) keep the original goal, latest
constraints, next check, revision and completion marker. Use the originating
request ID by default. Give independent goals separate IDs and carry the
chosen ID across follow-ups. Scope every lookup to the authenticated
principal. Project live activity, recent results, steering receipts and
pending questions from the execution stores into the current model input.
A private review gets only its linked goal. Keep untrusted observations
outside the authenticated message, saved transcript and stable prompt.

A plan changes the next check. A revision changes the criteria for success.
Record a pause before requesting cancellation. Reject stale effects on the
local execution path and verify in-flight operations separately. A remote
cancel needs confirmation. Resuming requires user authority. A native steer
takes effect only when Pi consumes that exact message. A Worker steer
acknowledges delivery and the main Agent must still verify the result.
Check [cross-turn and restart cases](../tests/work-context.test.ts).

The [shared queue](../src/private-returns.ts) reselects and claims receipts
only on mailbox admission. User input comes first, then ready Worker questions,
ordinary results from either source and exploration. Compare local receipt
times within each class. A delayed retry yields to ready items. Keep the two
durable stores as the sources of truth so a queued wake-up can become a no-op.
This follows the separation between [user steering and pending mail in Codex](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/input_queue.rs#L576-L604).
Codex can append mail to the same input batch. Personal Agent gives a
private review its own delivery because private replies and user answers
have different destinations and tool permissions.

Prefer interactive messages even after a review starts. Follow the
[tool boundary in Codex](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L3470-L3518).
Interrupt inference,
stop starting tools and let in-flight calls finish recording their results.
Release the claims before the foreground turn without spending a retry.
Preserve any side-effect fence. Combine up to four ready first
deliveries of one kind for the same work and revision. Keep questions,
exploration, recovery and truncated Worker reports separate. A failed
receipt write retries just the acknowledgement. A successful completion
commits the work revision and outbox entry together, so a replay remains
silent even after ordinary notification deduplication expires.

## Resume the main conversation on worker returns

The main Agent owns the user request, including corrections made while a
worker runs. On completion, failure, interruption or a request for input,
enqueue a receipt for its immediate supervisor. A main Agent review uses
the normal text route and the current conversation. A child reviews its
own Worker results in isolation. Keep interactive work ahead of queued
results. A private return can wake an idle supervisor.

For example, the user can stop a deployment while a question is under
review. Preserve that question until the Agent denies the exact interaction
or the task ends. Keep the revision at receipt in `receivedRevision` when
known so the model can compare it to later instructions. A steer alone
leaves the question open. A confirmed answer
still applies after another question, a late webhook or a restart.

If A, B and C return while the user adds a file for C, the foreground Agent
can select C by `workId` and `receiptId`. In that delivery, inject the
selected report as untrusted evidence. Multiple reads share the context
budget. Reserve a status marker per receipt before expanding the bodies.
Removing one selection leaves the others intact. A full read followed by a confirmed
fresh resume of the matching work, environment, workspace and thread settles
C. Match the verified task and complete body to the tool output in Pi's
next model input. A CodeMode script can return only the status, lose the
middle of a long result or submit C2 before the model sees C. Each case
leaves C queued, as do a duplicate submission key and a fork. The
Agent can also mark one fully addressed result `handled` explicitly. Keep A
and B pending. Never accept a generic acknowledgement for an approval.
See the [end-to-end scenarios](../tests/supervision.test.ts).

The [MCP boundary](../src/mcp.ts) forces `wait_seconds=0` on Worker
submission and task reads across direct, nested and headless calls. Strip
the local `workId` before transport. For main and supervised submissions, persist
a request key, scoped work reference, episode ID and bounded request and
mandate excerpts before sending. Keep uncertain submissions visible. Check
the remote sessions before considering a retry. Confirm a returned task ID
and its origin together. Resolve them on admission, since a fast callback
may arrive before the MCP response. Preserve a pending question across a
late submission response and protect terminal observations from stale reads.
Use `requestRef` on an authenticated callback or owned task view to match
the exact pending key within the principal, environment and workspace.
Only a structured rejection for that key can clear an unconfirmed attempt
without a task. On a correlated terminal observation, recover a missing
receipt with the same webhook identity and a verified report read.
Keep outstanding reviews visible beyond the recent activity window.
When the original episode has closed, continue in the current one and use
the saved reference to search history. Keep the worker data untrusted. It grants no approval or Runtime
access. Internal replies stay private. Only the main agent can propose
a [user outcome](../src/outcome.ts) through a direct `report_outcome` call.
Check the reason and the pending work again when the turn succeeds. A
follow-up delegation or worker response keeps the turn private. Suppress
`completed` while a linked worker or native child is outstanding or the
current worker requests interaction. Permit `decision_required` when the
main agent cannot resolve a blocker without the user. Disable both tools
for read-only recovery, including nested calls.

The webhook is a wake-up and a bounded preview. For a truncated terminal
report, [read the final answer](../src/worker-report.ts) once per delivery
through the configured Worker, using the locally recorded principal,
environment and task ID. A question or short result needs no extra read.
Use `limit=0` and `wait_seconds=0`. Verify task identity, status, workspace,
thread, turn, byte totals and UTF-8 page offsets. Give all pages six seconds
in total. Redact before inserting the result as untrusted data into the
current model input. Preserve Chinese prose describing the Bearer scheme.
Check the entire line for credentials even after such a description.
Keep the saved turn envelope unchanged.

Reserve reply space, account for current token usage, system prompt, tools
and messages, and conservatively budget one token per additional escaped
UTF-8 byte. Recheck on later tool steps. The runtime sets `worker_report` in
turn metadata. `included` means the complete report was verified.
`context_limit`, `unavailable`, `incomplete`, `mismatch` and `unverified`
leave the preview in place. Never use partial pages to claim completion.
The model may read a necessary page for a verified task when space permits.

For example, while investigating a backup failure, the Agent can check a
worker's diagnosis, compare a second result, then give one answer. If the user
has cancelled the investigation, the Agent can stop silently. Two results in
the same second must both be accounted for. A retry of the same ticket event
reuses its receipt, and distinct interaction IDs each get their own review.
Use the work ID and revision on new submissions. Older origins can still
correlate by request ID.
Task status alone cannot prove that the user goal has been met. The main
agent still checks intent, verification and previous deliveries. A receipt
without a request ID must not block other requests for that principal.

Both webhook routes distinguish admission from successful consumption. A
mailbox wait consumes no attempt. A failed model turn keeps the payload and
its next due time across restarts. New tickets can run during backoff. Record
possible effects before a tool runs. For example, after a timeout following
a worker command, an automatic retry can review the result but cannot notify,
even through codemode. A staged outcome takes effect only at successful
turn end and has a stable outbox deduplication key. Interrupted attempts and explicit resends of
failed tickets also use read-only review. Apply the review tool list after
MCP discovery because Pi can activate codemode during startup. Check every
tool call again at execution and keep review compaction from writing working
state. Restore foreground tools after the turn. Old failed rows have no payload,
so they wait for a matching resend. A completed receipt stays deduplicated.
Only the owning principal in foreground chat can look up delivery status by
task ID. See [recovery cases](../tests/worker-events.test.ts).

## Keep active work and graph maintenance recoverable

Follow the [memory contract](memory.md) for all five sources and the
[Recall and Dreaming paths](memory.md#recall-and-dreaming).
Recall belongs to a single foreground delivery. Inject ready evidence
only at a completed tool boundary so later corrections or a finished
reply cannot receive delayed context. Dreaming uses the same mailbox
preemption as reflection. Its durable queue tracks closed summaries
independently of user jobs and the conversation's idle deadline.

Recent topics and unresolved work often share the same references. Keep
them together in WORKING.md so a change of decision needs one edit.
Let old interests leave the whiteboard while their Markdown Notes and
graph records remain discoverable. Keep every unresolved commitment even
when the related topic has gone quiet. A directory of note links in
MEMORY.md would make the always-loaded cost grow with the archive.

On substantive episode close and context compaction, tell the model the
actual byte usage once WORKING.md reaches 80% capacity. Keep unresolved commitments
and constraints first, and summarize completed details in the episode.
A size target guides editing. The original document remains authoritative
on a stale revision or invalid proposal.

Use Knowledge resolution for names and IDs, and exact collection filters
for queries. The service validates the final merged graph atomically. A
failed batch can be corrected as a unit. An ambiguous transport failure
requires reading the affected records before a retry. Trace only bounded
error codes, operation indexes and per-tool call ordinals. Two writes in
one turn need not be retries of the same operation.

## Preserve independent subagents

Profiles package instructions, skills, allowed tools and an optional model
choice. Keep parallel execution and isolated histories. For example, a
reviewer can receive the proposal and the review question without inheriting
the discussion that convinced the parent. Pass the relevant material
explicitly. Enforce the intersection of profile and caller tool limits.

Use a profile when a task benefits from reusable instructions or scope.
Ordinary chat, voice and webhook inputs need no synthetic roles just to
select a model. Schedules and trigger rules still own when work runs.

### Resume the child that delegated a Worker

The [supervisor](../src/subagent-supervisor.ts) binds Worker submissions to
the child's ID. Codex also [addresses results to the parent thread](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/agent/control/completion.rs#L95-L130)
and [validates stored ancestry on resume](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/agent/control/resume.rs#L38-L88).
Hold unbound callbacks in that environment until outstanding
child submissions settle. Never guess a binding after a transport failure.
Commit the child's handoff and Worker receipt together. A waiting child
releases its Pi slot. Restore the same assignment from its redacted brief,
latest consumed parent corrections, previous handoff and current Worker
observations. Resolve the saved model and verify any pinned profile before
running. A parent correction can wake a waiting child ahead of a result.

The admission transaction also saves the first runnable checkpoint.
Each phase consumes exactly one checkpoint before starting Pi. An
unclaimed assignment survives a restart. A crash after the claim can
leave an external operation in an unknown state. Interrupt that phase
and return the outcome for review. Retry a failed terminal write from
the in-memory result while the writer is alive. Never rerun the model
to reconstruct a failed write.

Keep accepted corrections in order with separate IDs. Include them at
the next Pi boundary, including the initial prompt on recovery. Settle
only corrections in the exact user message that Pi announces. An
instruction accepted as the old prompt closes stays queued for a new
phase. On cancellation record the remaining instructions as unconsumed.

After review, return an unresolved question alone to the main conversation.
Later results still go to the child. Multiple Worker rounds can precede
one terminal child return. On cancellation, failure or loss of the active
execution, route outstanding Worker receipts to the main conversation.
Keep uncertain effects read-only on recovery. A restart can restore a
waiting child without resubmitting its Worker. Preserve this distinction
between a saved handoff and a lost live execution.

### Return a native result to the parent

The authenticated principal owns one main conversation across adapters.
Capture the delegating episode, adapter session, request and original task
before starting Pi. Keep profile instructions and skill bodies out of that
receipt. Address a child correction to its exact execution ID. Exclude
`wait` and `waitTimeoutSeconds` from the tool schema. Normalize old calls
before validation, then return the task ID immediately on admission.
Report capacity rejection directly. Keep the child's own inactivity timeout.

For example, if a user asks for two independent reviews and then cancels
one in QQ, the cancellation request must reach the correct child. The
main conversation can inspect both outcomes. A private return waits for
queued corrections and checks for cancellation before considering a
notification. Never splice it into a streaming answer or treat the child's
text as approval. An unrelated question leaves both tasks intact.

Native children cannot use `notify_user` even with the legacy
`notifyOnComplete:true` flag. That flag now requests private review.
An explicit `returnToParent` wins. A silent task remains searchable.
The terminal write in [the task store](../src/subagents.ts) also selects
the return path. At inference time, expand each claimed result from its
redacted local copy using the same available budget as Worker reports.
Preserve the preview on disk. A small context, missing row and incomplete
source have distinct markers. A partial batch must keep every receipt.

A private turn can be replayed after a crash. Limit it to review, reading
the referenced results and policy-controlled notification.
For missing evidence, the first review of a current, completed task can use
`subagent_verify` once. Persist the original task ID with this independent
check. Limit its tools to the original intersection with user history and
read-only Knowledge queries. Block verification chains and ordinary dispatch.
Record a send in the same transaction as the notification outbox entry.
The parent never automatically repeats work after a crash. Test the
[real Pi loop and recovery](../tests/subagents.test.ts) with a blocked
parent, a queued correction, multiple principals and a failed delivery.

### Choose what reaches the phone

The morning briefing and user-configured external alerts can notify directly.
Free exploration uses the scheduler's stable `explore_push_next` ID. A
routine step returns `[NOOP]` and costs no review. Route a candidate to
the same private parent queue as a native return. Only the main agent
can publish a self-contained `finding`. Two independent topics on the same
day can both be useful. Deduplicate retries by review ID so one topic
cannot suppress another. The main agent keeps repeated conclusions private.
Saved exploration prompts and notes should defer delivery to that review.
Keep the trigger transcript searchable without duplicating the result in
the foreground inbox. A worker diagnosis cannot use the finding route.

A burst of stock alerts must not displace a request for approval. Remove
the shared hourly quota, retain source-specific cooldowns, deduplication
and quiet hours. A single outbox entry targets QQ and Android by default.
Honor explicit lists, including QQ-only alerts. The Console timeline shows
the main Agent's published replies in chat and keeps alerts from all channels.
The [Android client](android-client.md) keeps its
own replay cursor. Ordinary reply completion only reaches the initiating
Console session, with no conversation text or durable notification entry.
Test a reconnect, a second device, a superseded turn and logout in the
[Console fixtures](../tests/console-api.test.ts).

**Single-model check.** Remove the overrides and explicit model choices.
All tasks should run on one default while independent reviews, parallel
work, tool restrictions, delivery and scheduling continue to work.

## Maintenance admission

A local deployment can stop the Agent only after an authenticated loopback
request acquires a short pause. Check active and queued mailbox lanes and
running Pi work including detached subagents on the same event-loop tick.
Refuse the request while busy. Reject new turns and mailbox jobs during the
pause. Release it after 30 seconds if the operator did not stop the service.
The [maintenance fixture](../tests/streaming.test.ts) covers these boundaries.
Only after all writers stop can a [snapshot](runtime-release.md#recovery)
capture the three storage roots.

## Migration notes

[HTTP admission](../src/http.ts) derives foreground access from the existing
trusted LAN admission and pins both clients to the configured principal.
[Console sessions](../src/console-auth.ts) contain no owner flag. Service
bearers keep ordinary access. A rejected bearer cannot fall through to LAN
access. The strict turn schema rejects client-supplied privileges.
When upgrading, keep the original sender allowlist, retire both copies of the
dedicated owner secret and update the [bridge and Agent together](../README.md#owner-managed-runtime-resources).

[Pi](../src/pi.ts) refreshes a session's tools when ownership or the published
resource revision changes. An ordinary turn cannot steer an owner execution.
The principal still owns history and memory, so sharing a principal shares
that data. The private Console form accepts MCP credentials outside the model
context. A QQ turn can then publish the configuration using the same binding.

[Runtime](../src/runtime.ts) imports published versions only and seeds the
first [models.json](../deploy/runtime-models.json) from deployment routes.
On subscription installations, upgrade only the exact old example with
Flash high for triggers, Flash off for voice and Astra high as the main
default. Record the decision once in the same transaction as the Runtime
version so rollback survives restart. Preserve all task pins and custom
settings. Later edits use the same check, submit, read and
rollback operations as profiles. [ModelPool](../src/models.ts) projects the
old route names for clients. A preset named `heavy` or `default` has no
special execution privileges. Existing pins remain references to deployment
presets, so keep those presets available until the pins have been changed.
An invalid saved choice fails visibly. Switch explicitly to an available
model to repair a removed default. Clearing a schedule or rule pin requires
`model: null`. Deleting a profile's model and thinking fields restores
inheritance.

A transient ChatGPT catalog failure can reject a message before inference.
Retry the catalog GET once on network failures, timeouts and transient
server errors. Keep token rotation outside this retry and check model
visibility on success. A persistent failure returns 503. For example, a QQ
photo followed by a catalog 503 and a successful lookup still starts just
one turn. Never replay a turn submission to recover from a lost response.

After a tool returns, a silent ChatGPT request can outlast the entire
turn watchdog. Give Pi a chance to resume from that tool result. Before
text or a tool call starts, abort only the model request after 75 seconds
without Pi stream progress. This leaves room for a retry and the usual
five-second backoff within the installed 180-second idle interval. Keep
the early retry within Pi's existing budget and allow it once per turn.
Explicit cancellation wins. When a reply or tool call has already started,
leave stall detection to the outer watchdog. Test a stalled QQ continuation
with a photo and one completed tool, two silent Console attempts, a manual
stop and a delayed final chunk in [the provider fixture](../tests/chatgpt.test.ts).

The [turn envelope](../src/turn.ts) carries the resolved choice and level.
The SDK router tracks the actual model through retries. Both virtual routers
use the smallest configured context window since the owner can change the
default at runtime. Use the [execution routing rules](#one-model-decision-per-execution)
for foreground and maintenance calls.

## How to review a proposed fix

Trace one request from admission through execution and persistence. For
example, a scheduled task once ran with a model that it could not save
when renewing itself. An exception in the renewal path would leave the
next caller to rediscover the same inconsistency. Identify which component
owns the decision, keep one implementation of that decision, and
keep the authorization and tool checks that protect separate actions.
For staged migrations, name the old read path and when it can be removed.

## Regression scenarios

| Change | Observable result to verify |
| --- | --- |
| Switch from QQ to Console as the same owner | The discussion and published reviewer remain available. AstrBot drops a different sender. Ordinary bearer turns cannot publish even when claiming the same principal. |
| A site lists eight tools across three pages and three configured names have disappeared | Ordinary discovery shows the two permitted tools. Explicit owner discovery identifies all eight and can inspect the six restricted contracts. Calls to the six fail locally even after refresh and reconnect. |
| Rotate one external bearer in a retained owner session | The next turn uses the new credential with the same tool selection. A malformed replacement disables the service until corrected. No business call is replayed. |
| One of three concurrent requests times out | The two peers can finish. A live client keeps its tools on the next turn. A closed owner client gets one verified replacement without repeating the request. |
| Publish more external names under the same credential | Check the published file immediately and the callable set on the next owner turn. Keep the token and destination unchanged. |
| Show a card in Console, then continue on QQ | QQ gets text and Markdown. A forced render fails without emitting a surface. The A2UI protocol guide stays out of the QQ request. |
| Publish an empty Console format override from QQ, then roll back | The next Console delivery uses text only. Rollback restores Markdown and A2UI. The tool revision stays stable. |
| Publish a profile in one verified client, then read and roll it back in the other | Both see the same version history. Invalid submissions leave the active version unchanged. |
| Change the default, then restart | New automatic text turns on both clients use the new model. A pinned task and voice override keep their choices. Clearing the override restores inheritance. |
| Run one turn with a temporary model and force a retry | The assistant reports the actual model. The next automatic turn still follows the saved settings. |
| Renew a pinned schedule | Saving, executing and renewing agree on the model. Verify the next run is scheduled as well as the current run's success. |
| Resume an old interest absent from WORKING.md | Follow the [memory retrieval rules](memory.md#when-to-retrieve). Use notes for background, graph records for entities and history for the owner's words. |
| Run two reviewers on the same model | Each sees its own brief and permitted tools. Neither inherits the other reviewer's transcript. |

Start with the [output format](../tests/output-formats.test.ts), [routing and subagent](../tests/routing-subagents.test.ts),
[provider](../tests/chatgpt.test.ts), [Runtime](../tests/runtime.test.ts)
and [automation](../tests/automation.test.ts) fixtures.
