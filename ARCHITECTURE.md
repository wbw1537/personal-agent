# Personal Agent system architecture

Personal Agent owns the conversation and tool loop. HomeView on NodeDeck, the
bundled Web Console, and the AstrBot bridge are clients of this service. The
Voice Gateway handles speech independently. This guide is the starting point
for changes that span repositories. Find install targets, site configuration,
and accepted release identities in the [private homelab operations index](https://github.com/wbw1537/My_Server/blob/main/OPERATIONS.md#debian-personal-agent).

## Design direction

Read [Personal Agent design decisions](docs/agent-design.md) alongside this
implementation map. It explains why the same owner should have the same
authority across clients, how Runtime defaults interact with explicit model
choices, and why isolated subagents still matter with a single model.
The decision record covers migration and regression scenarios across callers.

## Repositories and dependencies

| Repository | Active branch | Owns | Connects to |
| --- | --- | --- | --- |
| [wbw1537/personal-agent](https://github.com/wbw1537/personal-agent) | [`main`](https://github.com/wbw1537/personal-agent/tree/main) | Pi SDK loop, multi-model routing, principal mailbox, episodes/memory, automation, Web Console SPA, `@homeview/a2ui-kit`, `agent-sandbox`, `egress-proxy` and [Knowledge Service](services/knowledge/) | Its client channels, Voice Gateway, model/search providers, MCP servers and sandbox/browser |
| [wbw1537/homeview](https://github.com/wbw1537/homeview) | [`codex/homeview-p1`](https://github.com/wbw1537/homeview/tree/codex/homeview-p1) | Vue kiosk, local Surface Runtime, pinned Live XML scenes, A2UI v1.0 overlays, device state and audio playback | Personal Agent for turns, speech and proactive events (`audioRef`); optional local bindings for Home Assistant and Navidrome |
| [wbw1537/voice-gateway](https://github.com/wbw1537/voice-gateway) | [`main`](https://github.com/wbw1537/voice-gateway) | Stateless speech transcription and synthesis, cloud/local provider selection (OpenRouter Qwen + SenseVoice/Kokoro fallback) and bounded queues | Personal Agent's audio proxy and configured cloud or local speech engines |
| [wbw1537/worker-orchestrator-mcp](https://github.com/wbw1537/worker-orchestrator-mcp) | [`main`](https://github.com/wbw1537/worker-orchestrator-mcp) | Durable multi-backend job execution (`codex`, `agy`, `pi`), SQLite task store and completion/approval webhooks | Personal Agent via MCP and [worker callbacks](README.md#worker-returns), plus remote Codex/AGY/Pi worker endpoints |
| [wbw1537/astrbot_plugin_personal_agent_bridge](https://github.com/wbw1537/astrbot_plugin_personal_agent_bridge) | [`main`](https://github.com/wbw1537/astrbot_plugin_personal_agent_bridge) | Persona-scoped channel routing, SSE streaming turn forwarding, voice transcription and `?channel=astrbot` L3 proactive delivery | Personal Agent via authenticated HTTPS and SSE |
| [wbw1537/My_Server](https://github.com/wbw1537/My_Server) *(private)* | [`main`](https://github.com/wbw1537/My_Server) | Site configuration, Nginx TLS ingress, [`homeview-wake`](https://github.com/wbw1537/My_Server/tree/main/services/nodedeck/wake), [`agent-browser`](https://github.com/wbw1537/My_Server/tree/main/services/agent-browser), [`colab-mcp-proxy`](https://github.com/wbw1537/My_Server/tree/main/services/colab-mcp-proxy), [`email-mcp`](https://github.com/wbw1537/My_Server/tree/main/services/email-mcp), [`agy-acp-bridge`](https://github.com/wbw1537/My_Server/tree/main/services/agy-acp-bridge), [`pi-worker`](https://github.com/wbw1537/My_Server/tree/main/services/pi-worker), Windmill/HA triggers, `homelab-cc-agent` and change history | NodeDeck, `debian-notification` and `fedora-dev` installations |

Branch from `main` for Agent changes and merge back after validation.
Use the operations index
to resolve the exact source revision for a deployed service. Public default
branches and homelab release revisions can differ. In a local checkout, the
Agent, Voice Gateway and Worker Orchestrator may appear as `homeview-agent`,
`homeview-voice-gateway` and `codex-orchestrator-mcp`.

## Release ownership

One [Compose definition](compose.yaml) and [release CLI](scripts/release.py)
cover the Agent with the bundled Console, sandbox, egress proxy and
[Knowledge Service](services/knowledge/README.md). Each image has its own build
context and runs under a separate UID. Only the Agent joins both private
networks. The sandbox cannot mount the graph or Agent state. The graph owns
validation, SQLite + FTS5 and its append-only mutation history. Keep MCP
authorization and reader/writer scopes intact when changing packaging.

The site owns credentials, external network names, model enrollment, storage
and ingress. See [installation and recovery](docs/runtime-release.md) before
moving an existing writer. For legacy installations the operations index still
identifies the active Compose project and last accepted release.

## Contracts and change routing

| Change | Contract owner | Check with |
| --- | --- | --- |
| Memory placement, recall, maintenance or recovery | [Personal Agent memory contract](docs/memory.md) and [model instructions](src/memory-prompts.ts) | [Sandbox workspace](src/sandbox.ts), [Knowledge MCP](src/mcp.ts), episode and history consumers |
| Owner uploads and downloaded files | [Agent private originals](src/attachments.ts) and [binary sandbox import](sandbox/agent-sandbox/attachments.mjs) | [Channel access and recovery](docs/agent-design.md#owner-attachments-across-channels), [Pi tools](src/pi.ts) and [history](src/console-episodes.ts) |
| Text, response streaming, model selection or channel routing | [Agent turn schema](src/contract.ts) and [HTTP handlers](src/http.ts) | HomeView's Agent client, AstrBot bridge, or the Web Console client in [web/src](web/src), depending on the changed fields |
| Kiosk scenes and local state | [HomeView Surface protocol](https://github.com/wbw1537/homeview/blob/main/docs/PROTOCOL.md) | HomeView's parser, runtime and Vue client. The kiosk consumes Live XML and resolves its live bindings locally |
| Reply presentation | [Output formats](src/output-formats.ts) and [Runtime preferences](README.md#runtime-output-formats) | Match the v1 adapter to its renderer. Use the same per-delivery selection for the [turn header](src/turn.ts), Runtime status and [A2UI execution](src/pi.ts). |
| Dynamic UI generated by the Agent | [A2UI validation](src/a2ui.ts), [turn schema](src/contract.ts), and [shared A2UI kit](packages/a2ui-kit) | Check tool output, SSE updates, history replay or overlay state, and the `a2uiAction` roundtrip |
| Capture, speech or hands-free interaction | [Agent audio proxy](src/http.ts), [Voice Gateway request contract](https://github.com/wbw1537/voice-gateway#readme), and HomeView's loopback `/internal/voice/*` endpoints | For NodeDeck, check the [wake client](https://github.com/wbw1537/My_Server/blob/main/services/nodedeck/wake/daemon.py) and the HomeView runtime together. Clients own playback and interruption |
| Webhooks, proactive delivery or MCP | [Agent HTTP handlers](src/http.ts), [automation store](src/automation.ts), and [MCP configuration](src/mcp.ts) | Check the affected event producer, the admission and delivery path, and any client subscribing to `/v1/events/stream` |

The Web Console is a React build in this repository. It shares the Agent's
`/v1/turn` service with HomeView and AstrBot. The Console consumes A2UI v1.0
surfaces inline, including interactive actions and replay from episode history.
A2UI v1.0 is the Agent’s only dynamic UI protocol. The shared kit (`@homeview/a2ui-kit`)
provides transcript (`console` theme) and temporary overlay (`homeview` theme)
rendering; both the Web Console and HomeView (`codex/homeview-p1`) consume it.
HomeView continues to own local pinned scenes and state.
For [QQ progress and pictures](docs/agent-design.md#qq-progress-and-pictures),
the Bridge groups private messages and delivers completed updates. The Agent
preserves Pi image blocks and distinguishes commentary from the final answer.
Surface IDs identify delivery targets. Agent principals identify conversation
and memory ownership.

With optional browser access, `agent-sandbox` executes
`bash` commands behind the SSRF-filtering `egress-proxy` and can attach via
[Playwright Core or CLI](docs/remote-browser.md#connect-from-personal-agent)
to the isolated Chrome CDP relay (`agent-browser`). The optional
[`computer_use` tool](docs/computer-use.md) uses the private relay socket
for desktop capture and input. Built-in
`web_search` uses DeepSeek Search (or configured AnySearch/JSON providers).
Foreground turns, asynchronous `spawn_subagent` executions,
and trigger subagents use activity watchdogs with 5s/10s/30s transient
model-error retries and no tool-call count ceiling.

Audio clients use the Agent's authenticated `/v1/audio/transcriptions` and
`/v1/audio/speech` routes. Those requests proxy to the Voice Gateway outside
the Pi loop. NodeDeck's wake daemon does local capture, wake detection and
streaming transcription for captions. The daemon can send a local transcript
or submit audio for final transcription through HomeView. With a configured
cloud finalizer, local fallbacks are handled by the speech path. Kiosk text
and deterministic scenes can operate independently of the Voice Gateway.

## Agent state and trust

[ModelPool](src/models.ts) resolves physical IDs and aliases for both Pi
routers. Authenticated channels share one catalog. The
[ChatGPT adapter](src/chatgpt-models.ts) checks provider availability
and the existing OAuth account remains the sole credential writer.
[HTTP admission](src/http.ts) maps trusted LAN turns to the default
principal. The Console and the sender-checked AstrBot bridge use this same
private origin. Network reachability grants foreground Runtime access.
Provider login remains independent.
[Runtime](src/runtime.ts) publishes validated snapshots and restores previous
versions directly. The Console handles private MCP credential entry separately.
The [execution boundary](docs/agent-design.md#publish-directly-and-enforce-limits-where-actions-run)
retains tool scope checks across direct and nested calls.
Runtime owns the published `models.json`. ModelPool resolves an explicit
choice, a saved task or profile, a kind override or the default in that
order. A child starts with an isolated history. It can share the default
with its parent even when the parent chose a different model for one turn.

The Pi SDK owns the model and tool loop, streaming, and persistent JSONL
sessions. The Agent owns principal resolution, admission, tool exposure and
the application protocol. Native MCP declarations freeze after discovery.
The [owner foreground registry](src/mcp-registry.ts) switches verified
per-service connections and declarations at the next owner turn.
Delegated native children can use the owner's callable external MCP names
within their role and task restrictions. Each child revalidates the
published bindings and contracts in its own session. Runtime management
stays with the owner.
Hybrid exposure keeps Home Assistant direct and exposes configured Windmill,
worker, Colab, Knowledge and Email tools through codemode.
The tool guard applies to direct and nested calls. Tool results and provider
data enter as untrusted inputs.

`EpisodeManager` owns foreground episode files and idle deadlines. A new
episode appends a hidden snapshot before the first user message. Foreground
work can preempt reflection. SQLite commits episode closure, state revisions
and the document journal together. The [memory contract](docs/memory.md)
also covers Markdown Notes in the sandbox and the bundled Knowledge Graph.
Personal Agent owns how it uses those sources alongside `MEMORY.md`,
`WORKING.md` and searchable history. Each store retains its own journal or files.
The [release operator](docs/runtime-release.md#recovery) coordinates snapshots
and recovery across all three storage roots.
[Recall](src/recall.ts) runs a read-only search within one foreground
delivery. [Runtime](src/memory-maintenance.ts) schedules incremental
[Dreaming](src/dreaming.ts) through the principal mailbox. Both use the
[scoped adapters](src/memory-sources.ts) for sandbox and graph access.

[Pi Durable](src/durable-work.ts) schedules background work for each native
assignment and each principal's private reviews. Its Harness owns the task
lifecycle, signals and retry deadlines in `pi-durable.sqlite3`. The
principal mailbox controls access to the conversation. Pi AgentSession
continues to own streaming, tools and the model loop. The automation store
owns the authorized work, its single-use claims and delivery receipts.
Opening both databases and reconciling outstanding claims recovers a
missed signal without replaying an uncertain external write.

[Worker callbacks](src/worker-events.ts) queue a private receipt for the
immediate supervisor. [Worker calls](src/worker-calls.ts) record the same
delegation context across direct calls, codemode and saved extensions.
The legacy trigger URL also routes Worker tickets to this queue.
[Native supervisors](src/subagent-supervisor.ts) release their Pi slot
while waiting for a Worker. A callback or parent correction resumes the
same assignment from a checkpoint. Only the main Agent can report a
delegated outcome to the user.

[Native subagent receipts](src/subagents.ts) use the same private SQLite
connection and principal mailbox. Each job commits its result and private
return decision together. Pi owns live abort and steering capabilities.
The [parent tools](src/subagent-tools.ts) check the active delivery and
principal before reading or controlling work. The [private return queue](src/private-returns.ts)
selects after interactive turns and lets new input preempt a review at a
safe tool boundary. [Work contexts](src/work-context.ts)
link existing receipts across messages and project observations into the
current model input. The original stores own execution and recovery. See the
[delivery rules and recovery limits](README.md#native-subagent-returns).

The automation store holds schedules, trigger admission rules, attention
policy, audit and notification outbox. A dedicated credential authenticates L1
trigger producers, rules decide whether to dispatch background work, and
delivery policy gates notifications. [Main-agent review](src/outcome.ts)
keeps private returns out of the outbox until a verified outcome or a
user decision. L3 subscribers use a persisted cursor to recover notifications.
The opt-in [Android service](android/NotificationService.java) shares the
Console origin and listens directly for alerts and session-local reply signals.
A claimed schedule advances before background dispatch,
so a crash in that interval can lose the run. Clients retain ownership of
presentation and playback.

Service API clients use Bearer authentication. The Web Console uses its
same-origin session and Origin checks. Its default token mode accepts the
service token for ordinary access. Opt-in trusted LAN gives full foreground
access to clients on the private network without a login. A channel adapter authenticates
its caller and selects the principal server-side. Deploy a single Agent writer
per session volume. Sessions, state documents and tool spill files are
private application data. When enabled, telemetry receives usage, timing and
redacted tool metadata.

## Local verification

Start with the [Agent quickstart](README.md#run), then run the checks for the
contract being changed. `npm test` covers the Agent's HTTP and model/tool
fixtures. For Console changes, run `npm run check:web`, `npm --prefix web test`,
`npm --prefix packages/a2ui-kit test`, and `npm run build:web`. For HomeView changes, use its runtime and browser
checks against the local Agent fixture. For speech changes, use the Voice
Gateway's model-free tests and the Agent audio proxy tests before testing
with real speech providers.
