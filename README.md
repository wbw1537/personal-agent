# Personal Agent

A Pi SDK-backed personal interaction service for [HomeView](https://github.com/wbw1537/homeview), the bundled
Web Console SPA, and channel adapters such as [AstrBot Personal Agent Bridge](https://github.com/wbw1537/astrbot_plugin_personal_agent_bridge).
Start with the [system architecture and contract map](ARCHITECTURE.md) for
component ownership, trust boundaries and cross-repository contracts.

## Current capabilities

- **Multi-channel turns & streaming:** `POST /v1/turn` (JSON & SSE) with per-principal `PrincipalMailbox` serialization, `interrupt: true` steering, activity watchdogs, and 5s/10s/30s transient model-error retries.
- **Bundled Web Console & A2UI v1.0:** Pure-white React SPA (`web/`) with `token` or opt-in `trusted-lan` same-origin auth, plus the shared `@homeview/a2ui-kit` Light DOM renderer (`packages/a2ui-kit`) used by both the Web Console and HomeView.
- **Multi-model routing & parallel subagents:** Physical model catalog (`catalog`), Runtime default with optional voice, trigger and subagent overrides, automatic fallback, manual/auto compaction (`POST /v1/compact` & `compact_context`), and isolated parallel execution with immediate `spawn_subagent` receipts and private callbacks.
- **[Personal memory](docs/memory.md)** combines core and working state, searchable episode history, sandbox Markdown Notes and the Knowledge Graph. Idle reflection runs after substantive episodes and yields to interactive work.
- **Hybrid MCP, sandbox & speech:** Direct Home Assistant Assist MCP + frozen `codemode` for Windmill, [Worker Orchestrator](https://github.com/wbw1537/worker-orchestrator-mcp) (`codex`/`agy`/`pi`), Colab, Knowledge and Email; built-in DeepSeek `web_search`; hardened `agent-sandbox` + SSRF-blocking `egress-proxy` (with optional CDP browser attachment); stateless audio proxy to [Voice Gateway](https://github.com/wbw1537/voice-gateway).
- **Proactive automation:** Self-managed `automation.sqlite3` schedules (`once`/`interval`/`cron`), L1 trigger ingress (`POST /internal/v1/triggers`), attention/quiet-hours policy, and L3 channel-filtered SSE outbox (`GET /v1/events/stream`, `GET /v1/events/:id/audio`).

For rendered pages and browser interaction, see the [Remote Browser usage
guide](docs/remote-browser.md) for tool selection, Playwright connections,
profile isolation and manual takeover. The optional [Computer Use tool](docs/computer-use.md)
controls the shared desktop and defaults off.

## Development

`main` is the single long-lived branch. Start short-lived branches such as
`codex/<topic>` from the latest `main`, then merge them back after checks pass.
Use the deployed commit recorded in the operations index for production diagnostics.

## Related repositories

| Repository | Active branch | Role |
| --- | --- | --- |
| [wbw1537/personal-agent](https://github.com/wbw1537/personal-agent) | [`main`](https://github.com/wbw1537/personal-agent/tree/main) | This repository: Pi SDK agent, Web Console SPA, `@homeview/a2ui-kit`, `agent-sandbox`, `egress-proxy` and [Knowledge Service](services/knowledge/) |
| [wbw1537/homeview](https://github.com/wbw1537/homeview) | [`codex/homeview-p1`](https://github.com/wbw1537/homeview/tree/codex/homeview-p1) | Vue kiosk, local Surface Runtime, pinned Live XML scenes, A2UI v1.0 overlays and audio playback |
| [wbw1537/voice-gateway](https://github.com/wbw1537/voice-gateway) | [`main`](https://github.com/wbw1537/voice-gateway) | Stateless STT/TTS gateway (OpenRouter Qwen cloud speech with SenseVoice/Kokoro local fallback) |
| [wbw1537/worker-orchestrator-mcp](https://github.com/wbw1537/worker-orchestrator-mcp) | [`main`](https://github.com/wbw1537/worker-orchestrator-mcp) | Multi-backend coding worker MCP (`codex`, `agy`, `pi`) with SQLite task store and webhooks |
| [wbw1537/astrbot_plugin_personal_agent_bridge](https://github.com/wbw1537/astrbot_plugin_personal_agent_bridge) | [`main`](https://github.com/wbw1537/astrbot_plugin_personal_agent_bridge) | AstrBot plugin bridging selected personas to Personal Agent turns and L3 proactive notifications |
| [wbw1537/My_Server](https://github.com/wbw1537/My_Server) *(private)* | [`main`](https://github.com/wbw1537/My_Server) | Site configuration, Nginx ingress, `homeview-wake`, `agent-browser`, `colab-mcp-proxy`, `email-mcp`, `agy-acp-bridge`, `pi-worker`, Windmill/HA triggers and operations runbooks |

## Run

Node.js 22.19 or newer is required.

```sh
npm ci
npm run build
npm test
```

Build the React Web Console separately before opening `http://127.0.0.1:4180/`.

```sh
npm --prefix web ci
npm run check:web
npm --prefix web test
npm run build:web
```

Keep install scripts enabled in both projects. A2UI 0.18.0 still uses the
Zod 3 schema API. Both lockfiles select Zod 4.6.7 and
[the install step](scripts/prepare-a2ui.mjs) routes A2UI through `zod/v3`.
That compatibility build lacks the early collection limits from
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
The step backports the limit checks and tests both module formats. Review
the pins and remove the overrides and patch when A2UI supports Zod 4 natively.

The Console build writes `dist/web`. Set
`HOMEVIEW_ALLOWED_ORIGINS=http://127.0.0.1:4180` for local same-origin Console
requests. The default `token` mode uses the service token for ordinary
access. A private single-user installation can enable
`HOMEVIEW_CONSOLE_AUTH_MODE=trusted-lan` with an explicit allowed origin.
This opens the Console directly as the default principal with
[Runtime access](#owner-managed-runtime-resources) when Runtime is enabled.
Restrict the listener and all proxies to trusted devices first.

Export a dedicated `HOMEVIEW_AGENT_TOKEN` of at least 24 printable characters
and pass the same secret to the Surface Runtime. The Agent serves
`127.0.0.1:4180` by default; `HOMEVIEW_AGENT_PORT` overrides the port. Run
`npm start`. The Surface config points at this origin with `HOMEVIEW_AGENT_URL`.

- For a deterministic local demo, set `HOMEVIEW_AGENT_MODE=fixture`.
- For Pi, set `HOMEVIEW_PI_PROVIDER`, `HOMEVIEW_PI_MODEL`, and
  `HOMEVIEW_PI_API_KEY`. These use Pi's bundled model catalog. To test an
  OpenAI-compatible provider, set `HOMEVIEW_PI_PROVIDER=homeview-compatible`
  and `HOMEVIEW_PI_BASE_URL` to its HTTPS API base or a loopback HTTP base.
- `HOMEVIEW_PI_SESSION_DIR` enables restart-safe Pi transcripts in a private,
  absolute directory owned by the service. Pi 1.10.0 includes
  `deepseek` / `deepseek-flash` in its catalog. The Agent pins Pi Durable
  to the same version for background delegation and callback scheduling.
- For per-turn model routing, configure
  `HOMEVIEW_PI_MODELS` (JSON) or `HOMEVIEW_PI_MODELS_FILE` (JSON file path)
  with optional top-level `contextWindow` (or `HOMEVIEW_PI_CONTEXT_WINDOW` to
  cap every model's compaction window), a physical `catalog`, named settings
  under `models`, and optional `routes` (`voice`, `text`, `trigger`, `subagent`).
  `HOMEVIEW_PI_ROUTES` overrides this initial route map. Managed installations
  import it once into [Runtime model settings](#runtime-model-settings).
  A turn can select a preset or physical ID with a `thinkingLevel`. Pi keeps
  continuations on the selected model. Retries follow configured preset
  fallback chains, with foreground retries limited to the same provider.
  Automatic compaction uses the working model, including subscription turns.
- Manual context compaction is available both via `POST /v1/compact` (Bearer
  authenticated with `HOMEVIEW_AGENT_TOKEN`, serialized per principal through
  the mailbox, accepting optional `principalId`, `sessionId`, `instructions`,
  `model`, and `keepRecentTokens`) and via the `compact_context` tool (which
  schedules post-turn compaction on the active working model).
- [Worker returns](#worker-returns) resume the Agent that delegated the task.
- Other background triggers (`POST /internal/v1/triggers`, accepting any validated
  source matching `^[a-z][a-z0-9_-]{0,31}$` except reserved `schedule`) and
  `spawn_subagent` run in isolated in-memory subagents. Each accepted
  delegation immediately returns a receipt. The main Agent can keep talking
  to the user while independent tasks run. A delegated task can carry a
  `contextBrief` of up to 4,096 UTF-8 bytes. [Native background completions](#native-subagent-returns) resume
  the parent privately. Trigger notifications still enter the foreground
  inbox. Silent trigger maintenance stays in audit and transcript history,
  with `[NOOP]` outcomes omitted.

Each turn supplies its delivery settings in a `<turn_meta>` header inside
the user message. In chat, `get_surface_state` returns an empty object.
`speak` works only for turns that permit speech. Foreground and background
turns have no limit based on the number of tool calls; execution is bounded by
per-tool timeouts, inactivity watchdogs and cancellation. Project extensions,
skills and local Pi shell and filesystem tools are disabled.

## ChatGPT plan on the private Debian deployment

Set `HOMEVIEW_CHATGPT_DIR` to a private, persistent directory owned by the
Agent (0700) outside the workspace. The `chatgpt` provider uses the existing OAuth account and its
dynamic model catalog. The `openai` provider can independently use an API key.
Use `chatgpt/gpt-6.3-astra` or `chatgpt/gpt-6-luna` for subscription selections
when the account lists them. The
Debian container must have a private Linux network namespace for its abstract
admin socket. Keep the directory out of source control, exports and logs.

Use `node scripts/chatgpt.mjs login` from Fedora with an existing verified SSH
route to Debian. For a headless Fedora host forward TCP 14753 to its loopback
over SSH and run `node scripts/chatgpt.mjs login --headless` on that host.
Enter `http://127.0.0.1:14753` in the forwarded browser within ten minutes.
Check the app and workspace, consent to plan access and close the callback
page when it confirms the connection. This login only connects the provider.

The helper forwards the callback to the Agent over SSH. Debian validates
PKCE flow state, the signed ID token, nonce and permission. It saves the
issued registration, verified subject, host ID and rotating credentials in
one atomic 0600 file. The Agent alone renews the grant. Reauthorization
reuses this registration and requires the same account. The helper supports
one account. Keep using the existing Codex login separately.

- `status` checks the account catalog. `test` also requests a synthetic OK from
  GPT-6.3 Astra when listed and consumes a small amount of plan allowance.
  `test-background` probes Astra through the background router with synthetic
  input without writing to the personal timeline.
- `logout` stops local plan access and attempts revocation. If remote revocation
  is unconfirmed disconnect the app in ChatGPT settings. The host and registration
  mapping remain for reauthorization. Never paste the callback URL or tokens.

To add Astra to the existing `models` map, use the following entry alongside
the existing default such as `text`. Leave endpoint, token and model limits to
the provider. The global context cap applies.

```json
{ "heavy": { "provider": "chatgpt", "model": "gpt-6.3-astra", "thinkingLevel": "high" } }
```

Authenticated clients share the same model catalog. Console sessions and
Bearer clients can select subscription models by alias or physical ID.
Subagents, roles, schedules, trigger rules and extension escalations can use
the same configured presets and physical IDs. A schedule can renew its choice
while the browser is closed.

These calls spend plan allowance and send task context and tool results
to OpenAI. Foreground selections may include shared timeline and memory.
Review the data shared by each channel. In the Debian configuration, choose
`text` to return a job to DeepSeek. Runtime controls the default.
Astra has no configured fallback. DeepSeek can still start and serve other
requests during logout or catalog outages. Subscription maintenance calls
use the same OAuth adapter as interactive requests. Automatic compaction
uses the active working model and session cache key. Reflection and
Dreaming use the current Runtime default. Recall uses GPT-6 Luna high
when the subscription provider is configured. An unavailable subscription
does not cause a retry on a metered provider.

The model picker refreshes its five-minute cache from the account-specific
[models endpoint](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
on demand. Invisible models stay hidden. Server additions without known Pi
metadata get basic text support. Astra 6.3 uses the Responses transport and
low through max reasoning with the deployment's context cap.
[Manage usage](https://chatgpt.com/settings/usage) for subscription limits.

## Tools and MCP

| Capability | URL variable | Token variable | Mounted credential |
| --- | --- | --- | --- |
| Home Assistant Assist | `HOMEVIEW_MCP_HA_URL` | `HOMEVIEW_MCP_HA_TOKEN` | `homeview-mcp-ha-token` |
| Windmill | `HOMEVIEW_MCP_WINDMILL_URL` | `HOMEVIEW_MCP_WINDMILL_TOKEN` | `homeview-mcp-windmill-token` |
| Worker orchestration | `HOMEVIEW_MCP_CODEX_URL` | `HOMEVIEW_MCP_CODEX_TOKEN` | `homeview-mcp-codex-token` |
| Colab | `HOMEVIEW_MCP_COLAB_URL` | `HOMEVIEW_MCP_COLAB_TOKEN` | `homeview-mcp-colab-token` |
| Knowledge | `HOMEVIEW_MCP_KNOWLEDGE_URL` | `HOMEVIEW_MCP_KNOWLEDGE_TOKEN` | `homeview-mcp-knowledge-token` |
| Email | `HOMEVIEW_MCP_EMAIL_URL` | `HOMEVIEW_MCP_EMAIL_TOKEN` | `homeview-mcp-email-token` |
| Sandbox Bash | `HOMEVIEW_SANDBOX_URL` | `HOMEVIEW_SANDBOX_TOKEN` | `homeview-sandbox-token` |
| Web search | `HOMEVIEW_WEB_SEARCH_URL` | `HOMEVIEW_WEB_SEARCH_API_KEY` (optional; `deepseek` falls back to `HOMEVIEW_PI_DEEPSEEK_API_KEY`) | `homeview-web-search-api-key` (or `homeview-pi-deepseek-api-key`) |

Native Pi MCP discovers tools exposed by the configured endpoints. The
endpoint tokens control access. Default `HOMEVIEW_MCP_EXPOSURE=hybrid` exposes
Home Assistant directly and the other MCP entries via `codemode`. Each MCP
server has a default tool timeout (`ha`, `knowledge`, `email`: 30s;
`windmill`, `codex`: 60s; `colab`: 120s) overridable via
`HOMEVIEW_MCP_<SERVER>_TIMEOUT_SECONDS` (5–300s). Use
`direct` for `mcp__<server>__<tool>` declarations or `codemode` for a fixed
declaration that discovers tools during script execution. Tool definitions
follow the current service catalog at turn boundaries. Owner foreground
sessions use the [managed MCP catalog](#inspect-and-refresh-mcp)
and can refresh a single service without restarting the Agent. Native
children spawned by the owner inherit the callable external MCP tools
through codemode. A role or task allowlist can narrow this set. Each
child checks the grant against the current publication, credentials and
available names. Runtime management stays in the owner conversation.

The built-in Email MCP saves new messages, replies and forwards as drafts.
For example, `mcp__email__messages` with `action: "reply"` saves a reply in
the account's Drafts folder. The Agent sets `draft: true` for all three
actions, including calls from saved extensions. Review and send the draft
in your mail client. Search, reading and mailbox management remain available.

For an attachment, call `mcp__email__attachments` with `action: "list"`,
the account, folder and message UID. Filter the results by filename and
size, then use `action: "download"` with the exact filename for each
selected file (up to 20 MiB each). The configured owner receives a receipt
in `structuredContent` with the original ID, name, size and either
`sandboxPath` or `sandboxError`. Process the file at the verified path
with sandbox tools. The Agent keeps the original in the same private
store as conversation uploads. Listing leaves the file on the mail server.
The [attachment adapter](src/email-download.ts) consumes inline bytes
before the response reaches Pi, codemode or a saved extension.

To find a previous worker conversation, the Agent can call
`mcp__codex__worker_sessions` with an environment, a short query such as
`浏览器`, and an optional workspace alias. The Worker Orchestrator searches
saved task prompts and final answers, including intermediate tasks in a
resumed thread. The Agent can continue an identified owned thread with
`worker_submit` using its workspace and thread ID. If several threads fit,
the Agent asks which one to use. Read-only browsing of native Codex titles
and previews requires the operator to enable specific workspace aliases
in the [Worker Orchestrator](https://github.com/wbw1537/worker-orchestrator-mcp).
Upgrade the worker endpoint first and restart the Agent to refresh discovery.

Sandbox Bash runs in `/workspace` through a private HTTP or HTTPS endpoint.
With no Sandbox URL the `bash` tool is absent. For web search, setting
`HOMEVIEW_WEB_SEARCH_PROVIDER=deepseek` selects DeepSeek's Search API
(`https://api.deepseek.com/v1/tools/search`, falling back to
`HOMEVIEW_PI_DEEPSEEK_API_KEY` / `homeview-pi-deepseek-api-key` if
`HOMEVIEW_WEB_SEARCH_API_KEY` is unset), `HOMEVIEW_WEB_SEARCH_PROVIDER=anysearch`
selects AnySearch's default endpoint, and `HOMEVIEW_WEB_SEARCH_URL` can
override either. For a generic JSON service, set the URL alone or use
`HOMEVIEW_WEB_SEARCH_PROVIDER=json`. The generic endpoint accepts a POST body
with `query` and `limit`, and returns a `results` array with `title`, `url` and
`snippet` fields. Search output is bounded and marked untrusted.
[AnySearch Search API](https://www.anysearch.com/docs/api-endpoints/v1-search)

Each principal has one active Pi run. Other requests for that principal queue
by priority and arrival order and receive their own outputs. Waiting foreground
turns take precedence over scheduled and webhook turns. The service runs up to four
principals concurrently and admits up to eight queued requests per principal
and 32 waiting principals. JSON turns (`HOMEVIEW_JSON_TURN_TIMEOUT_MS`, 120
seconds by default, valid range 10,000–300,000 ms) and SSE turns
(`HOMEVIEW_SSE_TURN_TIMEOUT_MS`, 90 seconds by default, 180 seconds in the
Debian Colab Compose configuration, valid range 10,000–300,000 ms) both use an
inactivity watchdog that starts when execution begins, after queueing
(`POST /v1/compact` retains the `HOMEVIEW_JSON_TURN_TIMEOUT_MS` deadline).
Turn output, status changes, and internal Pi model and tool activity reset it.
An idle interval that reaches the threshold ends the turn with a `timeout`
error (HTTP 504 for JSON or a `timeout` error event for SSE). SSE keepalive
comments leave the watchdog running.
For ChatGPT, 75 seconds of model inactivity before any text or tool call
can trigger one Pi continuation per turn within its existing retry budget.
The continuation keeps completed tool results. The outer inactivity limit
still applies, including during tools and after output starts.
The server continues accepted work across client disconnects, including queued
turns. An explicit stop, an execution error, a stall or server shutdown can
still end a turn. A full mailbox returns HTTP 429 for
JSON and a `capacity` error event for SSE.

Spawned subagents and trigger subagents use their own inactivity watchdog.
Set `HOMEVIEW_SUBAGENT_TIMEOUT_MS` to change the threshold (180 seconds by
default, valid range 10,000–600,000 ms). Pi model and tool activity reset it,
so an active run can span multiple intervals. Individual tools retain their
own timeouts.

Foreground Pi turns, spawned subagents, and trigger subagents allow up to
three retries for transient model errors, with delays of 5s / 10s / 30s. Pi
resumes at the failed model response and can use a configured fallback model.
Retry waits extend the inactivity watchdog by the planned delay. Cancellation
or shutdown ends the wait immediately. Capacity, invalid model selections, and
HTTP 400 provider responses are terminal.

With `interrupt: true`, an active Pi run can accept a steering request.
When Pi delivers the steering message, later tool calls use that request's
delivery settings and the next answer belongs to the interrupting caller.
The original caller receives its accumulated output, or
`Turn superseded by a newer request.` if it had none. A replaced QQ follow-up settles at its next handoff. When Pi accepts an interrupt, it cancels pending
speech for the original SSE stream and sends its `done` with `superseded: true`
when the steering message takes effect. Interrupts that arrive before Pi can
steer use the queue. QQ and same-session Console text can accumulate
in order while a tool batch runs. Pi can read the entire burst together.
Files and images take a full turn ahead of later text in the same chat. Other
clients can steer once per run. A new reply destination leaves accepted
delegations running. A foreground message takes priority over private reviews
even when the client omits `interrupt`.

## Protocol

`POST /v1/turn` accepts Bearer authentication and JSON with `version: 1`,
`sessionId`, `text`, `request` (`chat`, `temporary` or `preview`), and optional
bounded `state`. The response includes `version: 1`, `text`, optional `speech`,
and optional `a2ui` messages. A2UI v1.0 is the Agent’s dynamic UI protocol.
`GET /healthz` indicates process readiness on the loopback address.

A turn can include `images`, an ordered array of one to nine objects with
`mimeType`, standard padded base64 `data` and an optional original `name`. Accepted types are PNG, JPEG,
GIF and WebP. Supply at most 20 MiB of decoded data in total and configure
the private ingress for 28 MiB on this endpoint. Text-only turns retain the
128 KiB request limit. A picture without a caption gets a short placeholder.
Pi normalizes attachments and stores them in the private session. The
selected model must support images. The Agent rejects unsupported choices
and stops if Pi omits an attachment. Image turns queue when a turn is active.

An owner chat turn can also include `files`, an array of objects with
`name` and padded base64 `data`. Pictures and files share the nine-item
and 20 MiB budgets. Use a Console session or the trusted LAN ingress, as
the sender-checked QQ bridge does. A service bearer alone permits image
input but cannot upload documents or promote pictures to workspace files.
The history API returns document IDs, names and sizes. The Console downloads
originals via `GET /v1/console/files/{episodeId}/{fileId}` after a branch check.
If private storage fails before inference, HTTP and SSE report
`attachment_unavailable`. The Console restores the draft when the composer
is still empty. Let the user decide when to send it again.

All owner channels use the same [attachment store](src/attachments.ts).
Back up the private `.attachments` directory under the session root with
history, including the original picture bytes. Installations with only a
memory root use that directory instead. In-memory sessions use temporary
storage. With `HOMEVIEW_DEFAULT_PRINCIPAL` and the matching sandbox enabled,
the Agent also copies each original directly to
`/workspace/attachments/<id>/<safe-name>`. The owner's authorized Bash
tools can process these copies across conversations. Other principals
cannot use the owner's Bash workspace. Keep this volume private to one owner.
Monitor disk usage and remove unwanted copies and originals separately.

The model sees `sandboxPath` after verification, or `sandboxError` on
failure. For an older upload on the active branch or an unavailable copy,
use `read_attachment` with its ID and `sandbox=true`. Restore preserves edits
and reports a conflict if the target differs. Move the edited copy aside
before retrying. Omit `sandbox` to read bounded text from the private original.
The sandbox includes `file`, `unzip`, Poppler and Python 3 with `openpyxl`.
Inspect archive member paths, links and total expanded size before extracting.
Preserve encrypted files. Keep passwords out of command arguments and logs.

Clients can provide `originSurfaceId`, `inputMode`, `replyModes`, `principalId`,
`timezone` and `interrupt` per turn. Clients that omit `replyModes` still
permit text and speech. A valid `timezone` takes precedence over
`HOMEVIEW_TIMEZONE`, with `Asia/Shanghai` as the final fallback.
`principalId` selects the conversation and memory. When it is absent,
`test-*` and `synthetic` session IDs remain isolated. Other session IDs use
`HOMEVIEW_DEFAULT_PRINCIPAL` when configured and otherwise use the session ID.

Send `Accept: text/event-stream` to stream a turn. After request validation,
the Agent opens the stream with HTTP 200. Each event has a named `event` field
and a JSON `data` field. `meta` carries the turn ID, principal, session and
resolved reply modes. `status` reports queueing, thinking and tool activity.
`tool_preamble` carries a short progress message before selected foreground
tools run. Clients can display this separately from the answer. The text uses
predefined descriptions and excludes tool arguments. Tool execution is subject
to the turn watchdog and cancellation. Foreground and background turns have
no limit based on the number of tool calls.
`text_delta`, `a2ui` and `speech_override` deliver model and tool output as
it arrives. The stream ends with `done`, which includes the final turn output,
`turnId` and model token usage when available, or an `error` with a category
and message. A keepalive comment is sent every 15 seconds while the stream is
open.

The [Web Console](docs/console.md#completion-notifications) sends a random
32-character lowercase hexadecimal `X-Console-Request-Id` on each turn.
Authenticated Console clients can check `GET /v1/console/turns/<id>` for
`pending`, `done` or `error` and send `DELETE` to stop pending work. The
latest episodes page includes pending request IDs while work is outstanding.
The server keeps the latest 32 results in memory for up to 15 minutes and
rejects duplicate IDs with HTTP 409 during that window. Pi history remains
the long-term record. This does not provide crash recovery for in-flight work.

QQ private delivery uses SSE internally with complete `commentary` events
carrying `{ "text": "…" }` and one final `done.text`. The Pi runner suppresses
QQ token deltas and fixed tool descriptions. The bridge sends progress as
up to two ordinary QQ messages, reserving one reply for typing and one for
the final. A text follow-up in the same private chat can steer while Pi is
thinking or using tools. Each correction takes effect after the current tool
batch and permits another correction. Once answer text starts, follow-ups
queue for a separate reply. The bridge suppresses superseded results.
Upgrade the Agent and ingress before the bridge. See the
[QQ regression cases](docs/agent-design.md#qq-progress-and-pictures).

The console discovers A2UI v1.0 and its basic catalog ID from
`GET /v1/console/bootstrap`. For interactive requests, supply the
client’s `originSurfaceId` such as `web-console` or `desk-main`. The
[output formats](#runtime-output-formats) resolved for this delivery must
include `a2ui`. An action cannot override the channel or published settings.
Triggers and subagents cannot render surfaces. Each successful `render_a2ui` call emits an
`a2ui` event with `{ messages }`. The JSON turn response and SSE `done` include
the accepted messages in `a2ui`, in delivery order. Console episode history
replays these messages from the assistant's saved tool results.
Live validation state is held in memory for up to 16 principals and 16 surfaces
per principal. Each surface can accumulate up to 256 KiB of state. Data-model
update paths can contain up to 38 segments.

Send a renderer action as `a2uiAction: { version: "1.0", action: { name,
surfaceId, sourceComponentId, timestamp, context?, userMessage? } }` on
`POST /v1/turn`. The turn uses `userMessage` or the action name when `text` is
empty or omitted. Cookie-authenticated turn requests require an allowed Origin.

The Console uses the framework-agnostic [A2UI kit](packages/a2ui-kit).
Call `registerA2uiSurfaceElement()` once and import the kit’s `styles.css`.
Assign an `A2uiSurfaceModel` to the Light DOM element’s `surface` property.
Use `data-theme="console"` for inline conversation views or
`data-theme="homeview"` to inherit the kiosk’s theme tokens. A client can
call `A2uiStore.sync` with chronological assistant messages or
`applyOverlay` with the cumulative message log for a temporary visual.
Pass the store’s action callback back to the turn endpoint and call
`dispose()` when the store is no longer used. In Vue, keep the store and its
models outside deep reactivity using `shallowRef` or `markRaw`. Both the Web
Console and [HomeView (`codex/homeview-p1`)](https://github.com/wbw1537/homeview/tree/codex/homeview-p1)
consume this shared kit.

With speech enabled and a Voice Gateway configured, the Agent synthesizes
cleaned text in sentences with two requests in flight. Each `audio_chunk`
carries `seq`, `text`, `mime` and base64-encoded audio `data`. Sequence
numbers start at zero, and a failed synthesis leaves a gap. If no text
chunk produces audio, the Agent can synthesize the `speech_override` once.
Disconnecting cancels outstanding synthesis.

Set `HOMEVIEW_VOICE_GATEWAY_URL` to the internal Voice Gateway origin and
provide its dedicated `HOMEVIEW_VOICE_GATEWAY_TOKEN` or mounted credential
`homeview-voice-gateway-token`. The existing Agent client bearer protects
`POST /v1/audio/transcriptions` and `POST /v1/audio/speech`. These stateless
routes share six concurrent proxy slots. The speech endpoint forwards MP3 or
WAV as it arrives, up to 4 MiB, with a 25-second deadline. Missing or unhealthy
upstream speech leaves `/v1/turn` available.

The tests run the real Pi SDK against local model, Streamable HTTP MCP,
sandbox and search fixtures. Proxy tests use deterministic DNS and local HTTP
and TLS fixtures.

## Following work across messages

The main Agent interprets each part of a follow-up. For example, “hold the
ledger update, continue the file investigation and let's talk about the UI”
can change two existing goals and start a discussion in one turn.

Each delegation has an execution ID and a local `workId`. Siblings share the
originating request ID by default. Pass the same `workId` to `spawn_subagent`
or `worker_submit` to continue a goal in another turn. The direct foreground
tool `work_context` is scoped to the authenticated principal. To continue
work from an older release, use the request ID on a known receipt. The
first explicit continuation imports its original goal.

| Action | Use |
| --- | --- |
| `inspect` | Read current and recent observations. Supply a `workId` for one goal and follow `nextCursor` with `cursor` for more. |
| `read` | Select a queued terminal result by `workId` and `receiptId`. Multiple selections share the current delivery's context budget. Each gets an `<untrusted_result>` with the report or a reason for a limited view. Reading leaves the receipt queued. |
| `handled` | Retire just that result after fully addressing it. Requires both IDs. Answer Worker questions separately with the exact interaction ID. |
| `open` | Give a separate goal in `text` for independent work in the same message. Use the returned `workId` when delegating. |
| `plan` | Save the next check or completion condition in `next` and end the turn. The private returns will wake the main Agent. |
| `revise` | Replace the constraints with the full direction in `text`. Send the clarification to the affected executors. |
| `pause` | Withdraw local authority and request native cancellation. For remote jobs, call `worker_cancel` and verify their status and prior effects. |
| `resume` | Record fresh user authority and delegate as needed. Old executions stay on their original revision. |

Before each inference, the main Agent gets a bounded, temporary
`<untrusted_work>` view of current executions and the last 30 minutes of
activity. Pending reviews stay visible beyond this window. A terminal
Worker marked `awaiting_receipt` still needs its result reviewed. The
snapshot includes IDs, observations with timestamps and the latest
direction. A `more` flag indicates a partial view. A private review sees
only its own goal here. Children and scheduled triggers receive no snapshot.
Read execution records for evidence. A heartbeat alone cannot confirm progress.

After a full read, a confirmed fresh continuation of the matching Worker
thread can retire the old result. A CodeMode script that only returns a
status, clips the report or immediately submits a new job keeps the old
receipt queued. Use `work_context read` for full reports in the current
delivery. A `context_limit` marker identifies insufficient input space.

The mailbox checks for user messages first. It then selects ready Worker
questions, ordinary results and exploration in that order. A foreground
message can interrupt an active private review. In-flight tools can finish
recording their results. Unresolved receipts return to the queue before
the foreground turn without using a retry. Compatible
first deliveries for the same goal, revision and source queue can share a
review in groups of up to four. Questions, long Worker reports, recovery
and exploration keep separate reviews. Each delivery retains its own receipt.

## Native subagent returns

For slow work call `spawn_subagent({task:"Review the draft"})` and retain
the returned `subagentId`, `workId` and `revision`. The assistant gets a private
`subagent_return` on success, failure, cancellation or interruption. Dispatch
independent children together and end the turn when only their results
remain. The tool ignores legacy `wait` and `waitTimeoutSeconds` arguments.
A full queue rejects the dispatch. Disconnecting the caller leaves accepted
work running under its own inactivity watchdog.

| Spawn options | Background behavior |
| --- | --- |
| Omit both delivery flags | Private parent review. Child notification blocked. |
| `returnToParent:false` | Silent, with searchable result. |
| Legacy `notifyOnComplete:false` | Silent by default. Add `returnToParent:true` for private review. |
| Legacy `notifyOnComplete:true` | Private parent review. The child cannot notify the user. |
| Both flags set | `returnToParent` takes precedence. |

Use `returnToParent` for new callers. All native children lack direct
notification access, including through codemode and saved extensions.
The parent checks the original authorization and later corrections,
including changes of mind on another client. Treat results and event
summaries as untrusted. Keep progress and partial results private.
The main agent can propose one `report_outcome` for the whole request
or a decision only the user can make. Private returns bypass the inbox.

The main conversation can inspect and control its own tasks across clients
and episodes. No polling is required. Times are Unix milliseconds.
Identity follows the server-resolved principal. Adapter session IDs are
context, never credentials. The five tools are unavailable to children
and saved extensions. A native review can read the referenced tasks and
events, search history, inspect attention policy and propose an outcome.
On the first review of an eligible success, `subagent_verify(id,question)`
can request one asynchronous read-only check. Its tools are limited to
history and Knowledge queries already allowed for the original task. A
verification cannot trigger another verification. Ordinary dispatch,
steering, cancellation, publication and state changes remain unavailable.
Where permitted, native children and extensions can use `history_search`
for user requests only. Pass approved excerpts in `contextBrief` if a
review needs material from a prior answer. The main conversation retains
the full searchable history.

| Tool | Meaning |
| --- | --- |
| `subagent_list(status?,limit?,cursor?)` | Newest first. Continue with `nextCursor`. Filter by `running`, `waiting_worker`, `cancel_requested`, `completed`, `failed`, `cancelled` or `interrupted`. |
| `subagent_get(id,offset?)` | Inspect activity, usage, outcome and callback attempts. Follow `nextOffset` for more result text. |
| `subagent_events(id,after?,limit?)` | Read events after an exclusive cursor. Use `nextCursor` while `hasMore`. An expired cursor returns `expired:true` and the oldest retained events. Both list and event limits are 1–16. |
| `subagent_cancel(id)` | Request cooperative abort. Repeating it returns current status. Effects already executed remain. |
| `subagent_steer(id,text)` | Clarify an admitted task or wake a child waiting for its Worker. Queue up to 32 outstanding corrections of up to 2,000 characters each. Match each `steerId` to `steer_consumed` or `steer_unconsumed`. Consumption means Pi added it to the live conversation. |

When a child submits a Worker task, `supervisorId` identifies that child.
It can finish its current step, release its Pi slot and enter `waiting_worker`.
A parent correction or a Worker callback resumes it with the original
assignment, redacted brief, latest consumed direction and previous handoff.
It can continue its own Worker thread across multiple rounds. An unresolved
approval goes to the main conversation while the child retains later results.
The child's terminal result follows its original return policy. Stopping a
child leaves remote cancellation to the parent.

Use the existing single writer and private `HOMEVIEW_MEMORY_DIR` or
`HOMEVIEW_PI_SESSION_DIR` for restart durability. Without either, storage is
in memory. [Pi Durable](docs/agent-design.md#schedule-background-work-with-pi-durable)
stores background task addresses, checkpoints, signals and retry deadlines in
`pi-durable.sqlite3`. The automation database holds `work_context`, `subagents`,
`subagent_events`, `subagent_waiting` and `subagent_directions`. Pending
corrections survive a restart and are delivered in order. A waiting task
holds no live Pi session or model slot.
The main mailbox prioritizes queued user turns. The private return includes
the original request and task as excerpts of up to 2,048 and 1,024 UTF-8
bytes. Check `origin.requestTruncated` and `origin.taskTruncated`, then
recover missing context through `history_search`. Saved callback previews
use at most 1,024 UTF-8 bytes. The reviewing model sees the complete stored
answer when space permits. A `context_limit` or `unavailable` marker keeps
the preview visible. A `source_limit` marker means the original output
exceeded the 64,000-character cap. Use `subagent_get` for pages of up to
4,096 UTF-8 bytes.
Each task retains 128 events with at most 768 bytes of JSON per event.
Pruning on startup and admission keeps 200 recent settled, indexed jobs per
principal for up to 30 days. Pending deliveries are protected. Admission
stops at 256 outstanding or retained rows. The separate searchable transcript
uses `subagent:<id>` and follows normal history retention.

One receipt per task records the terminal outcome and return decision
atomically. A queued turn spends no attempts. A started return has up to
three attempts with 1s and 2s backoffs. Inspect `callback.status` and
`callback.error` for exhausted deliveries. Restart restores unclaimed
admissions and waiting checkpoints. It interrupts orphaned live children without running their
tools again. A crash after the parent acts
but before acknowledgement can replay that private turn. The notification
outbox guards repeat sends for that task. External effects have no
exactly-once guarantee. Retrieve the saved result by ID.
If a terminal write fails, the scheduler retries the write from the
in-memory result. A process exit before commit can lose that output.
The next writer marks the claimed phase `interrupted`. An unrecoverable
Harness failure stops new child admissions and returns 503 on `/healthz`.

Before upgrading, drain old in-memory children. Historical inbox entries
are not replayed as callbacks. Before rollback, drain waiting children and
pending returns, keep a consistent private backup and revert the code.
Older versions cannot resume a child from its waiting checkpoint.

## Worker returns

The Agent enforces `wait_seconds=0` on `worker_submit` and `worker_task` for
direct calls, codemode and saved extensions. It consumes `workId` locally.
Before an interactive submission leaves the process, the Agent records a
`request_key` in `worker_submissions`. Confirmation replaces it with the
task ID in `worker_origins`. Treat an unconfirmed key as an uncertain
submission. Inspect `worker_sessions` before any retry and reuse a key
only for the identical, still-authorized request.

Configure the orchestrator webhook for
`http://personal-agent:4180/internal/v1/worker-events`
using the existing trigger bearer. The previous `/internal/v1/triggers` URL
routes the same worker tickets directly to the same queue before rule matching.
Upgrade the Worker endpoint first for full report reads with `worker_task(limit=0)`.

The Agent accepts `ticket.completed`, `ticket.failed`, `ticket.interrupted` and
`ticket.interaction_required` from `codex`, `agy`, `acp` and `pi`. Supply
`payload.env`, `payload.taskId` and, for an interaction, `payload.interactionId`.
The final segment of the worker actor must match the delegating principal.
An omitted principal uses the configured default. The response reports
`queued_main` or `deduped` and a receipt ID. The legacy name `queued_main`
acknowledges local admission. The delegation record selects the supervisor.
There is no worker cooldown.
Existing worker ticket rules stay on disk for rollback and are inactive.

The main conversation reviews its pending results after foreground work.
If the submit reply is lost, the Agent can match a later authenticated
callback or owned task view by `requestRef`, principal, environment and
workspace. The Worker can also explicitly reject a key that has no task.
A timeout alone leaves it unconfirmed. A verified terminal task read can
queue a missed return once. These recovery paths require a Worker version
that includes `requestRef` and `webhookSource` in task views.

An authorized foreground continuation can read one queued result early.
After a complete read, a fresh confirmed resume in the same work, environment,
workspace and thread retires only that prior result. A status check, partial
read or duplicate submission key leaves it queued. A Worker steer leaves
an open question pending until the interaction is answered or the task ends.
When a terminal callback contains a truncated report for a known submission,
the Agent retrieves the final answer directly from the Worker. If it fits,
the current model input gets the verified, redacted answer with
`worker_report: included`. If context is tight or the read cannot be verified,
the model gets the preview and an explicit reason. It can read a needed page
with `worker_task(env, task_id, limit=0, wait_seconds=0, cursor=0)`, then
use `result.nextFinalTextCursor` for the next page. No event scan is needed.

The Agent can continue authorized work or finish silently. As with native children, the main agent can call
`report_outcome` directly during a private review. Use `completed` after
verifying the entire request or `decision_required` for a concrete blocker.
Delivery waits for a successful turn. Continuing the work suppresses a
staged report. Related pending returns prevent a completion announcement.
The runtime checks linked work and commits completion once per goal
revision in the notification transaction. A later correction invalidates
earlier results for completion. Check older, unlinked submissions manually.
The Console shows the main Agent's published decision request or completion
as an assistant message in the episode where it was published. Internal
exchanges stay private. The main Agent can search its decision later
with `history_search`.

With persistent storage, pending callbacks survive restart in
`automation.sqlite3`. After a failed turn the queue retries after 15 and 90
seconds, letting other results through in between. A possible write or an
interrupted execution limits recovery to a private read-only review. A
failed receipt can be explicitly redelivered for one such review under
its original ID. Pending and completed duplicates are acknowledged without
another turn. Failed payloads are retained until success or receipt eviction.
The Agent keeps the latest 500 settled receipts and 500 terminal or
legacy submission contexts per principal. Active contexts stay available.
In foreground chat, `history_search({worker_task_id: "…"})`
returns delivery metadata only. Use `worker_task` for the actual result.

## Automation and notifications

- **L1 trigger ingress.** Set `HOMEVIEW_TRIGGER_TOKEN` or mount
  `homeview-trigger-token` in the Agent credential directory. With that
  credential, send JSON to `POST /internal/v1/triggers` with
  `Authorization: Bearer <trigger-token>`. For ordinary automation events send `source` and
  `kind` (or `eventType`), with optional `principal` (or `principalId`),
  `dedupeKey`, `priority`, `summary`, `timestamp` and a JSON object
  `payload` of up to 8192 serialized bytes. Actor IDs use their final
  colon-separated segment. The fallback is `HOMEVIEW_DEFAULT_PRINCIPAL` or
  `wbw1537`. Use credential-free event payloads. The response reports the
  admission decision and audit ID. `accepted: true` means `queued_auto`.
  The background turn can finish after the response. Retry logs include the
  run type, retry number, and delay. A final trigger failure logs the audit ID
  and error category.
- **Agent-managed automation.** Ask the Personal Agent to create or edit
  schedules, pause them, inspect trigger history, or tune rules and attention
  settings. Schedules start empty. The initial HA rule is editable. Cron accepts numeric five-field expressions with
  wildcards, lists, ranges and steps in the schedule's IANA timezone. An
  overdue recurring schedule fires once, then advances to the next future
  occurrence. A matching rule for `schedule.fired` can change admission.
  Schedules, rules, policy and recent history live in `automation.sqlite3`
  in the memory directory, or in SQLite memory for ephemeral operation.
- **Autonomous exploration.** The `explore_push_next` schedule can propose
  an independent finding for private main-agent review. Routine checks and
  partial results should return `[NOOP]`. Use `report_outcome` with `finding`
  only for a new conclusion useful on its own. Each review can send once.
  Separate topics have no daily cap. Morning briefings, other schedules and
  external event rules retain their own delivery decisions.
- **L2 notification delivery.** `notify_user` defaults to `astrbot` and
  `android`. An explicit channel list replaces that default. Add or select
  `surface` for the HomeView screen and optional speech. An explicit empty
  `speakText` requests silence. A `dedupeKey` reuses the prior receipt for
  the same principal and key. `dedupeWindowSeconds` defaults to six hours and
  accepts `0` to disable the lookup. The Agent has no shared hourly quota.
  Trigger cooldowns and platform delivery limits still apply.
  Quiet hours preserve text, suppress non-critical speech and mark quiet
  Android alerts. Equal quiet-hour endpoints disable the quiet window.
  Resetting the policy deletes overrides and restores defaults.
- **L3 event stream.** Use the Agent bearer on `GET /v1/events/stream`.
  Select a principal with `?principal=<id>` or use the default principal.
  Filter delivery with `?channel=surface` or `?channels=surface,astrbot`.
  Connections without a cursor receive live events. Reconnect with
  `Last-Event-ID` (or `?after=<seq>`) to replay newer events from the last
  200 notifications. Each `proactive` event carries its sequence, text,
  channels and an `audioRef` when audio is available. Fetch that URL with the
  same authentication to receive `{ "mime": "...", "data": "<base64>" }`.
  Replay and audio fetches both honor current quiet hours.
  The Console uses `?history=1` without a channel filter. It receives
  published assistant replies through episode history and an unnumbered
  `history` event. This keeps one copy on screen. Channel subscribers
  still receive the corresponding `proactive` events.
  The [Android app](docs/android-client.md#system-notifications) connects
  to the same origin with `?channel=android&replies=1`. Record the initial
  `X-PA-Latest-Seq` header before waiting for alerts. A `reply` event carries
  only the successful request ID and time for the matching Console session.
  It has no stream ID and never advances the proactive cursor.

## Memory and telemetry

See the [memory contract](docs/memory.md) for what the Agent keeps in
context, how it finds older material and how to verify changes. To make
all five sources available across restarts, persist the session and memory
directories, mount the [sandbox workspace](compose.yaml)
including `/workspace/memory/`, and configure [Knowledge MCP](#tools-and-mcp)
with a durable [Knowledge Service](services/knowledge/README.md).
Include all three storage locations in recovery planning.

[Recall and Dreaming](docs/memory.md#recall-and-dreaming) use the configured
owner's Knowledge MCP and authenticated sandbox `/v1/memory` endpoint.
Upgrade the [sandbox image](sandbox/agent-sandbox/Dockerfile) together with
the Agent. An older sandbox leaves Notes unavailable to these jobs.
Recall searches asynchronously on foreground turns. Dreaming processes up
to six changed episodes per idle sweep, plus daily review when needed.
`HOMEVIEW_DREAM_INTERVAL_MS` defaults to `3600000` in episode mode. Set it
to `0` to pause maintenance without removing queued work. Timeline mode
does not run Dreaming. Langfuse spans for both jobs include status, usage
and counts. They omit the query, excerpts and document bodies.

`HOMEVIEW_LIFECYCLE=episode` is the default. Pi writes each foreground
episode to `episodes/<principal>/<episodeId>.jsonl` under
`HOMEVIEW_PI_SESSION_DIR`. The first episode-mode startup moves existing
flat timeline files into `.legacy-sessions/`. A separate migration marker
keeps later starts from archiving rollback timelines again.

`HOMEVIEW_LIFECYCLE=timeline` uses the single `<principal>.jsonl` timeline.
On first use it copies an available archived timeline to that path. Both
modes share the principal's state documents and searchable history.

`HOMEVIEW_EPISODE_IDLE_MS` sets how long an episode stays open after a
foreground turn settles. The default is `1500000` (25 minutes). A light
episode closes with a short recent conversation tail and no model call.
Substantive episodes use one reflection request through the principal
mailbox. Interactive requests abort pending reflection and reuse the open
episode. On restart, a recent episode resumes from JSONL. A stale episode
supplies the new episode's recent tail while its reflection runs in the
background. State revision checks protect newer work from stale updates.

`HOMEVIEW_MEMORY_DIR` selects an absolute, service-owned directory with mode
0700. It defaults to the `memory` subdirectory of `HOMEVIEW_PI_SESSION_DIR`.
Each principal has a SQLite database and a private subdirectory with
`MEMORY.md` (6,144 UTF-8 bytes) and `WORKING.md` (4,096 UTF-8 bytes). With
neither directory set, state lasts for the life of the process. The
foreground `update_state` tool edits individual memory bullets, consolidates
core memory or replaces the working state. SQLite keeps the last 20 revisions
of each document. At 80% of the working-state limit, episode reflection
and context compaction request a complete replacement targeting 3,000 bytes.
Unresolved commitments take priority over the target. Oversized proposals leave the previous document intact.

`history_search` looks up episode summaries and original transcript text,
including turns Pi later compacts. Expanding an episode returns chronological
messages. Use `next_after` as `after` to continue. Compaction saves a timeline
summary and can refresh working state. New episodes receive one hidden
bootstrap with core memory, working state, unseen inbox items, recent
dialogue and an optional index of recent episodes in that order. Inbox
items that arrive during an episode wait for the next bootstrap.
On upgrade, a working-state notice
points to archived legacy records that still need review.

Tool results above 16 KiB of UTF-8 text retain a 6 KiB head and 4 KiB tail,
with the original output written to a private spill file. `HOMEVIEW_SPILL_DIR`
overrides the path. The default is `spill` under `HOMEVIEW_PI_SESSION_DIR`,
or `/var/lib/homeview-agent/spill` when no session directory is set.

Set `HOMEVIEW_LANGFUSE_URL` to the Langfuse OTLP HTTP traces endpoint and
provide `HOMEVIEW_LANGFUSE_AUTH` or the mounted
`homeview-langfuse-auth` credential. The value can be `public-key:secret-key`
or a complete Basic Authorization header. The exporter sends turn metadata,
token usage, timing and redacted tool arguments asynchronously.

## Package the Debian service

Use the [runtime release guide](docs/runtime-release.md) for a clean install,
migration from the previous overlays, backups and recovery. The root
[compose.yaml](compose.yaml) includes the Agent, Console, sandbox, egress
proxy and [Knowledge Service](services/knowledge/README.md). Only the Agent
listens on host loopback. Provision ingress and optional external integrations
at the site. Keep credentials and mutable data outside the bundle.

## Local release build and plan

With Python 3.11+, Node 22.19+, npm, Git, Docker Compose and Buildx installed,
prepare the [Knowledge test environment](services/knowledge/README.md#local-development).
Run from a checkout containing the revision being packaged.

```sh
export KNOWLEDGE_PYTHON="$PWD/services/knowledge/.venv/bin/python"
python3 scripts/release.py package --revision HEAD --output /tmp/personal-agent-bundle
```

The package command checks the exported commit before building a Linux amd64
bundle. Run `check --revision HEAD` for tests alone. Use `plan --site SITE
--bundle BUNDLE` for offline validation. The older `--profile`, `--compose-dir`
and `--expect-current` planner is available for inspection of legacy Agent
selectors only. It cannot migrate a service.

## Package the device demo

`npm run build:fixture` creates `dist/fixture-agent.mjs`, a standalone
artifact for the deterministic demo. The build checks that model and MCP
libraries are absent. Send a temporary or preview turn with an
`originSurfaceId` to receive the fixture A2UI air overview. The NodeDeck [systemd unit](deploy/homeview-agent.service)
runs the fixture release from `/opt/homeview-agent/current` using the Node
binary in the active HomeView release. It reads its local bearer token from a
systemd credential. HomeView pulls the fixture unit in as an optional dependency.

## Historical local model smoke test

On Fedora, a disposable CPU-only llama.cpp server running Qwen3-1.7B Q4_K_M
was tested through the real Pi SDK and the HomeView browser before the A2UI
migration. With a directed
request, Pi emitted a strict Live XML scene and the browser rendered the
bound fixture CO₂ reading in 11.9 s. A less specific request failed to
produce a validated scene within the turn deadline. The model container used
about 1.73 GiB at the final sample with a 3-CPU and 2-GiB cap. Treat this as
a compatibility check for the OpenAI-style endpoint.

The container was pinned to llama.cpp digest
`sha256:ae28f5c2046de51dfd00c9116a36fe44b5e8703ef730d0aea69082781eecb1f7`.
Its model was [Qwen3-1.7B Q4_K_M](https://huggingface.co/ggml-org/Qwen3-1.7B-GGUF/blob/daeb8e2d528a760970442092f6bf1e55c3b659eb/Qwen3-1.7B-Q4_K_M.gguf)
with SHA-256 `d2387ca2dbfee2ffabce7120d3770dadca0b293052bc2f0e138fdc940d9bc7b5`.
The temporary local server used a 4096-token context with reasoning disabled.

## Owner-managed runtime resources

Set `HOMEVIEW_RUNTIME_PROXY` to the site HTTP CONNECT proxy. Enable the
sandbox and codemode, set `HOMEVIEW_DEFAULT_PRINCIPAL`, mount
`CREDENTIALS_DIRECTORY` and use a persistent private memory directory.
ChatGPT is optional. The private Console and QQ share one admission policy.

- **Console** — configure `trusted-lan` and the exact private HTTPS origin in
  `HOMEVIEW_ALLOWED_ORIGINS`. Opening the Console gives immediate access to
  foreground tools, profiles, skills, external MCP and Runtime publication.
- **QQ** — configure `owner_qq_sender_id` in the
  [AstrBot bridge](https://github.com/wbw1537/astrbot_plugin_personal_agent_bridge).
  Use the exact QQ Official sender ID, the Agent's default principal and the
  same private origin. AstrBot verifies private sender and persona before
  forwarding. Groups, other senders, quotes and forwards are skipped.
  Keep the service token for audio and proactive subscriptions.

**Network reachability is the trust boundary.** Any client that can reach
this private ingress can supply the allowed Origin and access the default
principal's full foreground tools. Origin and Fetch Metadata protect browser
requests against cross-site use. Never expose this mode to untrusted clients.
Ordinary service bearer requests and token-mode Console sessions remain
outside Runtime. Triggers and children retain their own tool restrictions.

Upgrade both programs together. Retire the old owner token files and
`owner_token_file` setting. The Console has no second login. ChatGPT OAuth
only connects the provider. Keep external MCP credentials out of chat.

The owner can ask the foreground agent to edit a draft under `/workspace/.agent/`.
The `runtime` tool takes an action and relative path. Use `status` to list published
versions, `read` for the live files and `check` for a preview. A draft is mutable
and has no effect on its own. **`submit` reads the draft again, validates that
snapshot and publishes it immediately.** It does not wait for a second human or
model decision. Inspect the result with `read`. Tool catalog changes load on the next owner
turn in the same episode. Use `rollback` to restore the preceding published
version directly. Neither action rewrites the draft.

| Path | Contents |
| --- | --- |
| `formats.json` | [Default reply formats and optional channel overrides](#runtime-output-formats). |
| `models.json` | [Default model and optional execution overrides](#runtime-model-settings). |
| `mcp.json` | Complete map such as `{"servers":{"docs":{"url":"https://example.org/mcp","auth":"bearer"}}}`. Omit auth for public HTTPS. Omit `tools` to follow the server catalog or set `"tools":["search"]` to restrict access. Set `enabled` to false to disconnect. |
| `skills/report/SKILL.md` | YAML front matter with name matching folder and description, followed by Markdown. The catalog includes metadata. Load instructions on demand with runtime read. |
| `agents/reader.json` | `{"description":"Read reports","instructions":"Summarize evidence","allowedTools":["history_search"],"skills":["report"]}`. Optional `model` (physical ID or preset) and `thinking` with a model. Call `spawn_subagent` with `agent` set to `reader`. Task restrictions further narrow the role. |
| `extensions/filter` | manifest.json and handler.js (QuickJS async function body). Use kind tool or handler, description and exact allowedTools. Check and activation run an isolated smoke test with empty input and mocked effects. Existing handlers keep their KV and schedule associations. |

Each submission is limited to 48,000 serialized bytes. Keep secrets and token-bearing
URLs out of files, tool arguments, prompts and metadata. For a new bearer, use
the **MCP 凭据** key icon in the trusted Console. Enter the server name,
exact public HTTPS URL and token. Retry `submit` after supplying missing
credentials. Changing tools on the same server and URL reuses the token.

For a site-managed connection use a reference such as
`{"servers":{"docs":{"credential":"docs"}}}`.
The matching `runtime-mcp-docs.json` under `CREDENTIALS_DIRECTORY` holds
only `url` and `token`. The Agent reads it outside the sandbox. The site
reserves the name and destination. HTTPS on port 443 goes through the proxy
with redirects, shell transports and automatic OAuth fallback disabled.
Read the [credential migration notes](docs/runtime-release.md#external-mcp-credentials)
before upgrading an existing deployment.

For both connection types, an omitted `tools` field trusts the service to
add tools. A nonempty list limits registration to the selected names.
Existing lists keep their meaning. Review the upstream account's permissions
before enabling the whole catalog. For example, use a read-only account
when the Agent should only read data.

Runtime publication verifies enabled MCP connections and tests extension code
in isolation before activation. These checks can reject invalid changes. They
cannot assess whether an otherwise valid script expresses the user's intent.
The Runtime tool is the only publisher in managed mode. Direct extension
activation in unmanaged mode no longer takes a model-supplied confirmation flag.
The manifest, forbidden tools and caller restrictions still constrain execution.

On first use, Runtime copies active and previous versions from `runtime_changes`
to `runtime_versions` in the same SQLite database. Unpublished drafts and
delegated review grants stay inert in the old journal. New publications keep up to
20 previous versions per path. Older binaries only read the old journal, so use
a consistent pre-upgrade database backup if reverting the software. The old
`/v1/console/runtime` endpoint is retired. Only the credential form posts to
`/v1/console/mcp-credentials`.

### Inspect and refresh MCP

In an owner Console or QQ foreground turn, use the existing `runtime` tool.
The service ID comes from the deployment or the published `mcp.json`.
No action takes a destination, request body or credential.

| Example arguments | Effect |
| --- | --- |
| `{"action":"mcp_status"}` | Read all configured services in this owner session. Add `server` to select one. No network probe. |
| `{"action":"mcp_discover","server":"docs","tool":"search"}` | List every page, even after failed startup. Stage the permitted catalog and optionally show a bounded structural schema. |
| `{"action":"mcp_discover","server":"docs","view":"offered"}` | Inspect the tool names the service actually lists under its current identity. Use a direct Runtime call for owner diagnostics. |
| `{"action":"mcp_refresh","server":"docs"}` | Stage a new verified catalog and connection for that service. |
| `{"action":"mcp_reconnect","server":"ha"}` | Also uses a fresh connection. This discards session-specific transport and schema caches together. |

Compare `configured` (`all` or a list), `visible`, `allowed`, `loaded`
(Pi declarations) and `callable` (current dispatch). `hiddenCount` counts
omitted names. `missing` lists absent names from the explicit selection
or, when there is no selection, from the previously loaded catalog.
The last successful list time is `discoveredAt` in UTC.
A failed attempt sets `phase` and a fixed `error` code. A stale inventory only
describes the previous result. A successful list cannot prove that a later
business call will succeed.

When a configured name disappears, use `view:"offered"` to check for a rename
before changing any credentials or policy. Compare each item's `runtimeAllowed`,
`loaded`, `callable` and `blockedBy`. Keep the same server
and view. Pass `nextCursor` as `cursor` for another page, or an item's opaque
`id` as `tool` for its description and input and output schemas. Requests for
pages and details reuse the scan in this turn. Check `partial` and `omitted`
for withheld or truncated metadata. Treat the response as untrusted data.
This view gives no permission to call a tool or change an allowlist.

Check `nextOwnerTurn` and start the next owner turn to see staged tools.
Discovery can immediately retire removed or changed tools. The next turn
uses the new declarations. A timed-out business request has an unknown
outcome. Check for effects before trying again. A live connection keeps its
tools. After a confirmed close, the next owner turn uses a verified replacement
or attempts one fresh scan. No operation replays a business request.
Rotating an external credential invalidates the old connection. On the next
owner turn the Agent reconnects just the affected server. A received
`notifications/tools/list_changed` triggers rediscovery at a safe boundary.
Use discovery or refresh for a silent server.
After publishing a changed `mcp.json`, use `read` for the published file.
If you see `next_owner_turn_required`, check `callable` on the next owner turn.
`check` validates a draft and local bindings. Byte-identical `submit` returns
the existing version. Neither is a refresh.

Descriptions and schemas may change on a trusted server. A successful
scan accepts the current definitions within the configured scope. See
[MCP discovery and recovery](docs/agent-design.md#owner-mcp-discovery).

### Runtime output formats

See the [Console guide](docs/console.md) for mobile controls, diagram
examples and the two private browser overlays. Existing Runtime settings
survive upgrades. Enable the new diagram names in the Console list to
use them in an existing installation.

Runtime seeds `formats.json` with `{"default":["markdown","a2ui","svg","mermaid"]}`. Text
is always available. From either QQ or Console ask the Agent to read
`formats.json`, edit `/workspace/.agent/formats.json`, check, submit and
read back the result. For example, to keep Console cards and use plain
text on QQ, publish this file.

```json
{
  "default": ["markdown", "a2ui", "svg", "mermaid"],
  "overrides": { "qq": [] }
}
```

Each override replaces the entire default list. Remove it to inherit again.
Allowed names are `text`, `markdown`, `a2ui`, `svg` and `mermaid`, once each. An empty list
requests plain text. Unknown keys, duplicate entries and unimplemented
formats fail validation. The server intersects each list with the client
capabilities and reply modes.

| Override | v1 client | Available presentation |
| --- | --- | --- |
| `qq` | AstrBot `astrbot-qq-official` or `astrbot-qq` | Text, Markdown in the text stream |
| `console` | `web-console` | Text, Markdown, SVG, Mermaid, A2UI v1.0 |
| `homeview` | HomeView group on temporary/preview turns, desktop surfaces and legacy actions | Text, A2UI overlay |

`runtime status` shows published `formats`, the `supportedFormats` matrix
and this turn's `current.channel` and `current.formats`. Submit or rollback
takes effect on the next delivery, including in the same conversation.
Requesting A2UI on QQ cannot enable it. Markdown is a writing preference.
The Agent keeps code and literal text intact. A2UI is checked at execution.
Speech delivery excludes Markdown. A mixed text and speech delivery can
still show a separate HomeView overlay. A voice message answered in QQ
text can use Markdown. See the [design rationale](docs/agent-design.md#resolve-presentation-per-delivery).

### Runtime model settings

On first use, Runtime converts the deployment's text route to `default` and
retains differing routes as overrides. The subscription provider registers
GPT-6 Luna for cold starts and seeds `trigger` with Luna high unless the
deployment specifies its own trigger route or preset. After that, the published `models.json`
in the Runtime database wins on restart. The deployment still owns provider
access, model limits, credentials and available presets. The Console's
`routes` field is a derived compatibility view.

For example, ask the owner Agent in QQ or Console to read `models.json`, use
`runtime status` to check available IDs and levels, and publish the
[example settings](deploy/runtime-models.json) as `/workspace/.agent/models.json`.

```json
{
  "default": { "model": "chatgpt/gpt-6.3-astra", "thinking": "high" },
  "overrides": {
    "voice": { "model": "deepseek/deepseek-flash", "thinking": "off" },
    "trigger": { "model": "chatgpt/gpt-6-luna", "thinking": "high" }
  }
}
```

This example spends ChatGPT allowance on ordinary text, unpinned children
and unpinned automations.
Speech input or speech delivery selects `voice`. Schedules and event rules
use `trigger`. Add `overrides.subagent` for a separate child default. Remove
any override to resume inheritance. A selection replaces the whole choice,
including its thinking level. Use a configured preset to keep its fallback
chain. Physical IDs use their own supported levels. Discovery-only models
must be added to the deployment catalog before they can be saved.

On upgrade, Runtime checks once per owner for the exact previous example
with Astra high as the default, DeepSeek Flash off for voice, DeepSeek Flash
high for triggers and no other overrides. With subscription support enabled,
it publishes the new example above, preserving the previous version for
`runtime rollback`. A rollback survives restart. Custom settings and model
pins on existing rules and schedules stay intact.

An explicit invocation wins over a profile or saved job, then the matching
override, then the default. Omitting a job's `model` during an edit retains
its pin. Pass `null` to clear it. Each new execution resolves its own choice.
Publishing during a tool call leaves that turn on its current model.
`runtime status` reports both the selected and current model. If a saved
provider is unavailable, explicitly choose an available model and edit or
roll back `models.json`. See the [design decisions](docs/agent-design.md).
