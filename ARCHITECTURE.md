# Personal Agent architecture

The Personal Agent is the long-running user interaction service on
`debian-notification`. HomeView is its first client. Later channel adapters
can take over the conversations currently served by AstrBot. The Voice
Gateway runs independently on the same host.

```mermaid
flowchart LR
    Client[HomeView or future channel] --> Agent[Personal Agent on Debian]
    Agent --> MCP[HA Assist and Windmill MCP]
    Agent --> Executor[Codex orchestration MCP]
    Executor -->|L1 trigger webhook| Agent
    Agent --> Search[Configured web search API]
    Agent --> Sandbox[Sandbox exec daemon]
    Sandbox --> Proxy[Public HTTP and HTTPS egress proxy]
    Agent -->|text, speech intent, Scene| Client
    Agent -->|L3 proactive event stream| Client
    Agent -->|STT and TTS HTTP routes| Voice[Voice Gateway on Debian]
    Voice --> Providers[Configured speech engines]
```

## Service boundaries

- **Personal Agent** owns conversation routing, the Pi loop, model settings
  and tool policy. It accepts text or a transcript and returns text, short
  speech intent and an optional Scene from one turn. Plain chat works
  without HomeView or a Voice Gateway.
- **Surface Runtime** owns live signals, the presentation destination,
  validated XML, the scene registry and device commands. A shared Agent
  session does not change which Surface receives its own response.
- **Voice Gateway** owns provider selection, voice mapping and upstream
  credentials. Clients send audio or short speech text to the two
  OpenAI-compatible routes on the Agent HTTP service. The routes forward
  to the private gateway without entering the Pi loop. Playback and stop
  belong to the client.
- **Codex orchestration** owns long-running delegated tasks. The agent
  submits an authorized objective, scope and verification criteria, then
  can use the returned job ID to check progress.

## Pi SDK and application responsibilities

Reviewed against the installed Pi SDK packages at version 1.6.0.
[Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) ·
[Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)

| Capability | Pi SDK provides | Personal Agent service owns |
| --- | --- | --- |
| Model and tools | Model catalog, provider auth, streaming transport, typed tools, model/tool loop | Model selection and budget, tool allowlists, argument constraints, approval and audit |
| Conversation | `AgentSession`, persistent JSONL `SessionManager`, compaction, branching and reconstruction | Channel principal mapping, `EpisodeManager`, episode metadata, retention and backup |
| Concurrency | Steer, follow-up, abort, idle and settled events within an SDK session | Admission control, request identity, deadlines, retries for side effects and reconnect behavior |
| MCP | Native discovery, transport and cancellation | In-memory endpoint and bearer config, explicit namespace allowlist, treatment of returned data |
| Output | Text deltas, tool and lifecycle events, custom tools | Public response contract, channel targeting, speech intent and artifact validation hand-off |
| Skills and execution | Optional extensions, codemode and pluggable Bash operations | Project extensions and local Pi tools disabled. Bash operations execute remotely when configured |

The service explicitly loads MCP and optional codemode in SDK sessions. The
system prompt is fixed. Direct tool declarations are frozen across all
principals after the first discovery window. Tool execution uses the current
session's connection. Codemode uses a static declaration and discovers its callable
inventory when a script runs. A tool-call guard covers model and nested
calls, and active turn cancellation propagates to remote operations.

`EpisodeManager` owns foreground episode files and idle deadlines. A new
episode appends one hidden snapshot before the first user message. Pi owns
the subsequent model, reasoning and tool-result entries. The principal
mailbox lets interactive work preempt idle reflection. Episode close,
state revisions and the document write journal commit together in SQLite.
Restart catch-up can close an older episode while the foreground continues
and applies document updates only when its state revision is current.

## Acceptance increments

1. **Local Agent.** Keep the versioned `POST /v1/turn` contract and existing
   Surface variants. Accept `chat` with Surface state and Scene delivery
   disabled at tool execution time.
   Use Pi file-backed sessions when explicitly configured. The same
   conversation key restores the prior turn in a fresh runner. A different
   key has independent history. The local NodeDeck fixture remains usable.
2. **Debian pilot.** Use the production Pi entrypoint in a separate
   container with host loopback binding, private state and file-mounted
   credentials. Verify DeepSeek Flash chat and tool calls, restart and
   follow-up, then exercise a narrowly scoped Windmill MCP read. Start with
   one trusted application. Multi-user access needs validated channel
   principals and application-owned conversation routing.
3. **HomeView integration.** Enable a private authenticated HTTPS route
   from the Surface Runtime. Use a configured conversation key for the
   single-user kiosk. Verify one live read, a valid transient Scene and
   a follow-up. Service interruption should leave the clock and the
   deterministic Surface data usable.
4. **Real interaction and migration.** Add channel adapters and translate
   SDK events into versioned application progress, text, short speech
   intent and Scene proposals. Route long jobs through explicitly
   authorized executors. Establish retention, write confirmation, resume
   and recovery, then evaluate AstrBot channel-by-channel in parallel.

## Storage and trust

The Agent's HTTP bearer token identifies a trusted application. An
end-user-facing adapter must authenticate callers and assign their principal
IDs server-side. The principal mailbox owns serialization and deadlines.
The originating Surface still receives its own output. The model sees the
same system prompt and tool declarations for each turn, while the user
message carries the turn's source, time and delivery modes.

Use a single Agent process for one session volume. Pi persists JSONL and
checkpoints model context with a personal timeline summary. Per-principal
SQLite stores hold durable memories and a full-text index of turns recorded
since Phase 1, and a bounded Markdown profile holds core information.
Persisted conversation, memory and tool results are personal data. Langfuse
receives timing, usage, tool names and schema argument keys when configured.
Argument values are redacted. MCP server catalogs and scopes are operator
configured. MCP, shell and search results are treated as untrusted data.

Phase 4 stores schedules, trigger rules, the attention policy, trigger audit
and the notification outbox in a mode-0600 SQLite database under the memory
directory. Pi exposes a fixed automation tool set. It reads current automation
only when tools run or when the Agent constructs a background trigger turn.
The dedicated L1 bearer authenticates event producers. Deterministic rule
admission keeps observed and rejected events out of the model loop. Schedule
advancement and audit insertion commit together before dispatch. A restart
does not re-run a claimed occurrence. A crash between that commit and mailbox
submission can lose the turn.

The L2 tool enforces quiet hours and the rolling budget before committing a
notification. Speech synthesis has its own deadline. L3 wakes live subscribers
after the outbox commit and uses the persisted sequence for reconnects.
HomeView retains ownership of Scene validation, presentation and playback.

The initial model is DeepSeek Flash through the Pi catalog, in non-thinking
mode for interactive latency. Provider credentials, Agent client auth, MCP
tokens and the web search API key have separate scopes. The client sends
transcript text to Pi. Web search credentials stay in the Agent process.

The sandbox daemon and proxy run as separate unprivileged containers with
read-only roots and resource limits. Commands start in a verified workspace
directory, receive a minimal environment, and run in a process group that
the daemon kills on timeout or client disconnect. The sandbox workspace is
shared by commands across Agent principals. The only credential mounted in
the sandbox container is its own exec token. Commands share the daemon UID,
which can read that mounted token. Agent, model, search and MCP credentials
are outside the sandbox container.

The proxy accepts absolute HTTP requests and HTTPS CONNECT on ports 80 and
443. It checks every DNS answer against private and special-use ranges and
dials the validated address directly. The Docker internal network restricts
the sandbox's direct network reach to its peers. The Agent remains protected
by its separate bearer on that network.
