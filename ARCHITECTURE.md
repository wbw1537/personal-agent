# Personal Agent architecture

The Personal Agent is the long-running user interaction service on
`debian-notification`. HomeView is its first client. Later channel adapters
can take over the conversations currently served by AstrBot. The Voice
Gateway runs independently on the same host.

```mermaid
flowchart LR
    Client[HomeView or future channel] --> Agent[Personal Agent on Debian]
    Agent --> MCP[Approved HA and Windmill MCP tools]
    Agent -. future delegation .-> Executor[Authorized task executor]
    Agent -->|text, speech intent, Scene| Client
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
- **External executors** can own long-running jobs. A future delegation
  tool returns a job ID, lets the conversation continue, and sends the
  result back into the user's context when available.

## Pi SDK and application responsibilities

Reviewed against the installed Pi SDK packages at version 1.6.0.
[Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) ·
[Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)

| Capability | Pi SDK provides | Personal Agent service owns |
| --- | --- | --- |
| Model and tools | Model catalog, provider auth, streaming transport, typed tools, model/tool loop | Model selection and budget, tool allowlists, argument constraints, approval and audit |
| Conversation | `AgentSession`, persistent JSONL `SessionManager`, compaction, branching and reconstruction | Channel principal mapping, stable conversation IDs, retention and backup |
| Concurrency | Steer, follow-up, abort, idle and settled events within an SDK session | Admission control, request identity, deadlines, retries for side effects and reconnect behavior |
| MCP | Optional embedded MCP extension for discovery and transport | Credential scope, permission checks and treatment of returned data. The initial service has fixed read wrappers |
| Output | Text deltas, tool and lifecycle events, custom tools | Public response contract, channel targeting, speech intent and artifact validation hand-off |
| Skills and execution | Optional skills, extensions and coding tools | Which capabilities may load and who can invoke them. Initial built-ins are explicitly limited |

The currently installed SDK has a native optional MCP extension. It must be
explicitly enabled in SDK sessions. The service currently keeps narrow HA
and Windmill wrappers, with fixed server, tool and arguments, rather than
importing a server's tool inventory. If the native adapter replaces these
wrappers, keep operator-owned allowlists and tool authorization as an
application responsibility.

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
receives timing, usage and metadata when configured.

The initial model is DeepSeek Flash through the Pi catalog, in non-thinking
mode for interactive latency. Provider credentials, Agent client auth and
MCP tokens have separate scopes. The client sends transcript text rather
than audio to Pi. Long-running jobs, multi-user routing and real writes
have separate acceptance gates.
