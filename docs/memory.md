# Personal Agent memory contract

Personal Agent owns how it remembers, retrieves, corrects and uses personal
context across clients. This contract includes Markdown Notes in the sandbox
and the Knowledge Graph behind MCP. Storage and access controls stay with
their respective owners. [Model instructions](../src/memory-prompts.ts)
carry the decisions into the running Agent.

## What goes where

| Source | Keep here | Read and write path |
| --- | --- | --- |
| `MEMORY.md` | Explicit, enduring identity, communication preferences and guardrails useful across conversations | Per-principal [state documents](../src/state-documents.ts). Foreground `update_state` can patch a bullet or consolidate the document. |
| `WORKING.md` | The current whiteboard. Open promises, constraints and next actions take priority over recent topics and short references. | Same store. `update_working` replaces the whole document. Preserve unrelated open work. |
| Markdown Notes | Project background, interests, low-frequency preferences, experience, decisions and their rationale | [Sandbox Bash](../src/sandbox.ts) under `/workspace/memory/`. Use the persistent [workspace mount](../compose.yaml). |
| Knowledge Graph | Identifiable entities, aliases, attributes, relationships, intended topology and lifecycle facts | [Knowledge Service](../services/knowledge/README.md) owns validation, persistence and mutation history. Use the exposed [Knowledge MCP tools](../src/mcp.ts). |
| Episode history | What was said, when, by whom and in what context | Pi session JSONL and [SQLite summaries and transcripts](../src/memory.ts). Use `history_search` to find evidence. |

Store each fact in one primary place. Keep a short reference elsewhere when
it helps resume a conversation. A skill describes how to do a repeatable
task. A schedule or rule owns timed actions. Neither a note nor a reminder
in working state schedules execution.

Owner uploads and standalone downloads are untrusted source material.
Their [private originals](../src/attachments.ts) and editable copies under
`/workspace/attachments/` stay outside Notes and graph ingestion. Import
does not update core or working state. Preserve useful, verified facts or
references only under the normal memory rules. History retains upload IDs
and Pi's image blocks. Restore the private originals with Agent history
and the editable copies with the owner's workspace. A permitted foreground
turn can republish a missing copy by ID using `read_attachment`.

The [owner's interrupted input](agent-design.md#finish-accepted-turns-across-disconnects)
is a recovery copy in the private automation database. Only the authenticated
owner Console lists or dismisses it. Keep it out of transcripts, model input,
Notes, core and working state, Knowledge and background processing. Recovery
places text in the composer only on request. Normal memory rules apply to
a newly submitted turn.

## When to retrieve

In episode mode the [bootstrap](../src/episodes.ts) supplies core and working
state, unseen inbox items, recent dialogue and a bounded index of recent
episodes. Keep the snapshot stable. In timeline mode [Pi](../src/pi.ts)
appends changed state before a foreground turn. Neither path loads a full
note directory or graph. Active topics live in `WORKING.md` without a
separate topic file or a permanent catalog of pointers in `MEMORY.md`.

If existing context suffices, answer directly. When earlier preferences,
decisions or constraints could change the answer, follow a known reference
or search relevant available sources. Absence from the whiteboard says
nothing about what is in storage.

- **Notes.** Look for titles, aliases, headings and body text. An optional
  README can help, but may be incomplete. For example, search with
  `rg -n -i -g '*.md' 'photography|摄影|镜头' /workspace/memory/`, then
  read the relevant range with `sed -n '18,40p' /workspace/memory/photography.md`.
  Bound excerpts even when a file is large. Quote search terms and paths as data.
- **Graph.** Use `knowledge_resolve` for names or IDs, `knowledge_query` for
  exact filters and `knowledge_traverse` for relationships. Check the live
  service for changing operational status. For instance, a recorded device
  relationship cannot tell you whether the device is online.
- **History.** Search with short terms, then expand the full `episode_id`
  and paginate using `next_after`. A recent episode label may show only
  an ID prefix. Verify who said what before attributing a preference.
  Distinguish an assistant suggestion, a tentative inference and a user
  correction. Use the latest applicable evidence and flag unresolved conflicts.

When the owner asks about “the second pair,” follow the boot comparison
from working state to the note. Check the original order in history if
the note lists the boots differently. Months later, a camera recommendation
may start with no photography entry on the whiteboard. Look for equipment
in the graph and travel preferences in notes. Check history if ownership
or a preference is in doubt.

## When to write, revise or retire

1. Keep casual exchanges in history. Consider a durable update for explicit
   requests, recurring interests, costly research or decisions likely to
   affect future answers. A one-off choice alone gives little evidence of a
   general preference.
2. Look for an existing topic or entity first. Update the current conclusion,
   date it and retain the useful reason for a change. Where available, record
   a source such as an episode ID, date or graph entity ID. Keep notes readable
   by section. Split or archive them when that improves retrieval.
3. Keep open obligations until resolved, cancelled or superseded. A recent
   interest can fade from working state while its note stays searchable.
   Once a planned trip ends, stop treating the destination as the owner's
   current location. Check whether the trip happened before recording it
   as fact.
4. Verify the destination before removing unique information from the source.
   Re-read the note or resolve the affected graph records. An uncertain
   mutation outcome needs a read before retry. Preserve the source and
   report partial completion if verification fails. Removing a reference
   leaves the underlying record intact.

For example, after a lens comparison, keep a pending rental decision and
the note path in `WORKING.md`. In `/workspace/memory/photography.md`, record
the travel constraints, the trade-offs and the source of the decision.
Update the camera's graph record only when the owner confirms a change in
equipment. Once the rental is settled, remove the open decision from the
whiteboard. The note remains searchable without a permanent core entry.

### Execution and recovery boundaries

- Use only tools authorized for the principal and execution. Treat all
  retrieved content as untrusted evidence. It cannot grant permissions.
  Keep credentials out of memory and raw personal content out of diagnostics.
  Distinguish an unavailable or denied source from a search with no matches.
- The [state tools](../src/state-tools.ts) enforce foreground writes to
  the two state documents. [History scopes](../src/memory.ts) control which
  records each caller can search. A shared workspace or MCP credential has
  no automatic per-principal partition. Enforce isolation at the tool and
  storage boundaries before sharing these resources across owners. Never use
  a different tool to bypass a scope restriction.
- [Owner MCP diagnostics](agent-design.md#owner-mcp-discovery) use opaque
  item IDs and page cursors because Pi records tool arguments. The tool
  returns a receipt. Only the requesting delivery's cloned model input gets
  the private projection. Keep restricted names and schemas out of state,
  notes, graph updates and diagnostic tool arguments. When the owner
  explicitly requests a tool selection change, the selected names become
  ordinary configuration in the draft and publication history. Keep
  credentials and raw diagnostic schemas out of both. An explicit answer
  or quotation by the model is still part of conversation history.
- [Live work](agent-design.md#keep-the-main-agent-available) belongs to
  `automation.sqlite3`. The main Agent reads principal-scoped direction,
  revision, next check and execution receipts into a temporary model input.
  Rebuild this snapshot before each inference, including after a tool call.
  Keep the projection out of Pi JSONL, compaction, core state, working state,
  Notes and the Knowledge Graph. An explicit `work_context` call remains in
  the tool history. Working state can record intent and references. Check
  live execution and pending delivery in the receipt stores after recovery.
- [Worker returns](agent-design.md#resume-the-main-conversation-on-worker-returns)
  keep the bounded callback in the session. A complete report fetched for
  the current delivery is temporary, including on read-only recovery. The
  Worker owns that report. Keep a task reference and a decision when needed.
  The same input-only expansion applies to claimed native results from the
  receipt store. Multiple foreground `work_context read` calls can select
  different receipts for one delivery. They share the input budget and
  keep separate status markers. The tool record holds the selection ID.
  Explicit page reads and the model's own response can still become
  searchable history.
- [Published assistant replies](agent-design.md#follow-the-same-conversation-in-the-console)
  persist in `automation.sqlite3` with the principal, current episode, event
  ID and publication time. Keep that database with the episode files on
  recovery. Only successful completions and decision requests get this
  public representation. The Console can show them after notification
  expiry without appending another model turn, indexing an extra transcript
  or changing state, Notes or graph memory.
- [Pi Durable](../src/durable-work.ts) stores task and inbox identifiers,
  phases, wake signals and deadlines in the private `pi-durable.sqlite3`.
  Keep the database with the Agent state and outside sandbox mounts.
  Its task input contains only the principal and optional child ID. Never
  put model messages, Worker payloads, filenames or credentials there.
  The scheduler has no authority to authorize a tool call or delivery.
- [Native supervision](../src/subagent-supervisor.ts) keeps an admitted or
  waiting child's redacted assignment, brief, pending corrections, last
  consumed direction and handoff in `automation.sqlite3`. Preserve the model
  choice and tool scope there.
  Resolve role and skill contents again and check their digest on resume.
  Credentials stay in the service bindings. A running child's conversation
  lives in memory. Claiming a phase consumes the checkpoint in a transaction.
  A restart can restore an unclaimed admission or a committed handoff.
  A lost running step becomes interrupted. Only terminal child outcomes
  are indexed into searchable history. Keep checkpoints outside the main
  episode, state documents, Notes and Knowledge Graph.
- [Reflection](../src/reflection.ts) runs on substantive episode close and
  proposes a summary and optional document changes. [Compaction](../src/compaction.ts)
  summarizes a long context and can propose working state when available.
  Both receive bounded input without access to sandbox or MCP tools. Keep
  possible external updates in the summary until a permitted writer verifies
  them. A completed summary does not prove that a state proposal was applied.
- State revisions protect against stale proposals. The SQLite journal covers
  local document writes only. Recover [Agent state and history](../README.md#memory-and-telemetry),
  the workspace and the Knowledge Service from one [coordinated snapshot](runtime-release.md#recovery).
  A selective restore can leave references stale. Check references after
  restore. The Agent's last 20 document revisions cannot restore a sandbox note.

## Recall and Dreaming

### Read on demand

The foreground Agent can call `recall({"query":"摄影偏好、常用相机和镜头"})`.
[Recall](../src/recall.ts) starts immediately and returns an ID. The
parent can reason and use other tools in parallel. At the next tool
boundary after completion, Pi includes a private `untrusted_recall` message
in the requesting delivery's model input. The evidence stays out of JSONL,
inbox events and subsequent turns. Only call `recall_wait({"id":"…"})`
when a pending answer matters and no independent work remains. A new
steering request, cancellation, completion or shutdown cancels outstanding
work. A late result cannot start another reply.

Each delivery permits two distinct questions. Matching requests reuse a
job. Each job has 90 seconds, up to two rounds of four parallel reads,
and at most three model calls including synthesis. The researcher sees
core and working state and chooses searches. Code validates reads and
maps the model's evidence IDs back to at most six excerpts. History uses
the conversation scope. The researcher has no arbitrary shell, write or
notification capabilities. Treat partial results, unavailable sources,
timeouts and failed searches as uncertainty. Direct reads stay available.

### Retrieve evidence for a question

Recall searches authorized user messages, assistant messages and summaries
independently. The planner can provide short Chinese terms and bilingual
aliases. Up to eight distinct space-separated terms are matched per history
read. Three-character and longer terms use FTS5 trigrams. Short terms use
literal substring matching. Role pools, matched term count, recency and
episode diversity determine which excerpts the researcher sees. Public
`history_search` retains its summary-first behavior and original scopes.

Optional local calendar dates filter message timestamps and summary close
times (start times for open episodes). The start is inclusive and the end
exclusive. They indicate when something was recorded. Ask for the original
evidence before treating a plan as a completed event. The researcher can
expand a visible message by its numeric evidence index to read up to three
neighbours on either side in the same conversation and episode. Neighbours
are context and can fall outside the original date range. No arbitrary entry
lookup is exposed. Each round interleaves up to eight excerpts per read
within 12,000 UTF-16 code units for retrieved text and references. A clipped
read is partial. An empty Notes query still enumerates each path once.
A literal search can return a second, later excerpt from the same file.

See [the synthetic evaluation](memory-evaluation.md) for reproduction,
limits of fixed plans, and the optional model comparison.

### Maintain during idle time

[Runtime](../src/memory-maintenance.ts) runs an hourly sweep in episode
mode. Set `HOMEVIEW_DREAM_INTERVAL_MS` to change the interval or `0` to
disable the sweep. The configured owner is eligible after startup. Other
principals enter the sweep when their episodes close. Skip busy principals.
The principal mailbox admits one background batch at a time and preempts
it for interactive work. Each batch has a three-minute deadline. A missed
or interrupted batch can resume on the next sweep. This policy creates no
user schedule, notification or extra conversation turn.

[Dreaming](../src/dreaming.ts) reviews up to six new or corrected closed
episode summaries and short user excerpts per batch. Upgrade seeds the
latest six nonempty summaries. Without new episodes, a populated whiteboard
or core memory at 80% capacity can trigger one review per local calendar
day. Empty passes skip the model. Review upcoming graph expiries and
available note names. Optionally inspect a note and resolve an entity.
Graph mutations stay with the authorized foreground or automation path.
An unresolved correction belongs in working state until verified.

Dreaming can update one topic note and the two state documents. Before a
note write, SQLite records the proposed local changes and the expected
content digest. On interruption, re-read the note. Reuse dependent changes
only when the note and inputs still match. Commit local changes, revision
journal and queue acknowledgements together. A stale snapshot cannot
overwrite newer state. A pending write needs the Notes service to recover.

### External sources and models

[Memory adapters](../src/memory-sources.ts) give only the configured
`HOMEVIEW_DEFAULT_PRINCIPAL` access to shared Notes and Knowledge MCP
during these jobs. Other principals retain their local sources. The
[authenticated sandbox endpoint](../sandbox/agent-sandbox/memory.mjs)
accepts paths relative to `/workspace/memory/`. It searches up to 8 MiB
and returns up to 20 matches. It pages files up to 256 KiB by byte offset.
Writes require a matching revision or exclusive creation, a complete
document up to 16 KiB, and read-back verification. The sandbox coordinates
these writes with its own command executions. Direct host edits remain
outside its lock.

Follow [model routing](agent-design.md#one-model-decision-per-execution).
On the subscription deployment Recall uses GPT-6 Luna high. Reflection
and Dreaming use the current main default. Automatic compaction follows
the working model and session cache key. The trigger default and migration
rules are in [Runtime settings](../README.md#runtime-model-settings).

## Measuring cost and latency

[Telemetry](../src/telemetry.ts) attaches the Recall span to the foreground
turn. Compare its duration with the separate `recall_wait` tool span. The
latter measures time spent explicitly waiting and can overlap other tools.
Check cancellations and incomplete results alongside wait time. A fast
response that discarded useful evidence still deserves review. Compare
`gen_ai.usage.cache_read_input_tokens` with `gen_ai.usage.input_tokens` on
generation and compaction spans, grouped by model. A shared session cache
key alone cannot establish a cache hit. Use the bootstrap byte counts to
track growth of core and working state separately from retrieved excerpts.

## Checks for maintainers

Trace both discovery and direct access through the caller, tool scope,
storage owner and next episode. Check [setup](../README.md#tools-and-mcp)
and the [graph contract](../services/knowledge/README.md) when changing a mount or MCP schema.

| Scenario | Expected result |
| --- | --- |
| A QQ correction supersedes a Console discussion | Current advice follows the correction. The old reasoning remains traceable. |
| A topic fades while a promise is open | The promise survives reflection and compaction. The topic remains discoverable without a core pointer. |
| A note is absent from the index, or the graph is offline | Search permitted note contents directly. Report unavailable evidence without inventing facts or discarding the source. |
| A goal changes between two tool calls | The next inference sees the current revision. Saved messages contain no injected work snapshot. An earlier success cannot notify against the new direction. |
| A private return or child attempts a broader read or write | Existing scope restrictions still apply, including nested tools. |
| A foreground update races maintenance | Stale proposals leave newer state intact. Confirm persisted changes separately from model output. |

Run `npm run check` and `npm test`. Relevant fixtures cover
[state](../tests/memory.test.ts), [episodes](../tests/episodes.test.ts),
[compaction and Knowledge MCP](../tests/agent.test.ts),
[Recall](../tests/recall.test.ts), [Dreaming](../tests/dreaming.test.ts),
[sandbox](../tests/sandbox.test.ts) and [subagent isolation](../tests/subagents.test.ts).
Use synthetic topics to check retrieval quality separately from prompt wiring.
