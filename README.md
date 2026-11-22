# Personal Agent

An independent, Pi SDK-backed personal interaction service. It accepts a
versioned chat or HomeView turn and returns text, optional short speech and
optional Live XML. HomeView owns device state, XML validation, display and
Scene persistence. See [architecture and acceptance](ARCHITECTURE.md).

## Run

Node.js 22.19 or newer is required.

```sh
npm ci
npm run build
npm test
```

Export a dedicated `HOMEVIEW_AGENT_TOKEN` of at least 24 printable characters
and pass the same secret to the Surface Runtime. The Agent serves
`127.0.0.1:4180` by default; `HOMEVIEW_AGENT_PORT` overrides the port. Run
`npm start`. The Surface config points at this origin with `HOMEVIEW_AGENT_URL`.

- For a deterministic local demo, set `HOMEVIEW_AGENT_MODE=fixture`.
- For Pi, set `HOMEVIEW_PI_PROVIDER`, `HOMEVIEW_PI_MODEL`, and
  `HOMEVIEW_PI_API_KEY`. These use Pi's bundled model catalog. To test an
  OpenAI-compatible provider, set `HOMEVIEW_PI_PROVIDER=homeview-compatible`
  and `HOMEVIEW_PI_BASE_URL` to its HTTPS API base or a loopback HTTP base.
- For the Debian pilot, Pi 1.6.0 includes `deepseek` / `deepseek-flash` in
  its catalog. `HOMEVIEW_PI_SESSION_DIR` enables restart-safe Pi transcripts
  in a private, absolute directory owned by the service.
- Optional Windmill reads use `HOMEVIEW_MCP_WINDMILL_URL` and
  `HOMEVIEW_MCP_WINDMILL_TOKEN`. The tool calls only
  `probe_http_target(target="navidrome")`.
- Optional HA reads use `HOMEVIEW_MCP_HA_URL`, `HOMEVIEW_MCP_HA_TOKEN`
  and `HOMEVIEW_MCP_HA_AREA`. The one enabled tool calls `GetLiveContext`
  with the operator-configured area.

The loop exposes `get_surface_state`, `present_scene`, and `speak` plus any
explicitly configured read tools. Project extensions, skills, shell tools and
ambient Pi credentials are outside this service. Without a session directory,
conversation context is bounded and held in memory. The standalone `chat`
request keeps `speak` and any scoped MCP reads and omits Surface tools.
Requests have a deadline and can be cancelled by disconnecting. Concurrent
requests on one session receive a busy response.

## Protocol

`POST /v1/turn` accepts Bearer authentication and JSON with `version: 1`,
`sessionId`, `text`, `request` (`chat`, `temporary` or `preview`), and optional
bounded `state`. The response includes `version: 1`, `text`, optional `speech`,
and optional `scene: { xml, ttlSeconds? }`. The Surface treats scene output
as untrusted and rejects unregistered bindings, commands, and malformed XML.
`GET /healthz` indicates process readiness on the loopback address.

Clients on this service revision can provide `originSurfaceId`, `inputMode`
and `replyModes` per turn. The inline Pi hook supplies delivery context only
for that turn. When `replyModes` explicitly excludes speech, the active
tool list omits `speak`. Older callers can omit the fields.

Set `HOMEVIEW_VOICE_GATEWAY_URL` to the internal Voice Gateway origin and
provide its dedicated `HOMEVIEW_VOICE_GATEWAY_TOKEN` or mounted credential
`homeview-voice-gateway-token`. The existing Agent client bearer protects
`POST /v1/audio/transcriptions` and `POST /v1/audio/speech`. These stateless
routes use a separate request budget and proxy the gateway's JSON, text,
MP3 or WAV subset. Missing or unhealthy upstream speech leaves `/v1/turn`
available.

The tests run the real Pi SDK against a local OpenAI-compatible model fixture
and the MCP SDK against a local read tool. The fixture's conversation and
tool calls require no paid provider or production credentials.

## Package the Debian service

The [Dockerfile](Dockerfile) builds the real Pi entrypoint. The
[Debian Compose template](deploy/debian-notification.compose.yml) publishes
only host loopback `127.0.0.1:4180`. Use the exact tested image and provision
the two bind directories before applying the template. The process runs as
UID/GID 10001. Its session parent must be writable only by that identity.
The credential directory is read-only in the container. Mount only the
service's own credential files and grant the process read access to them.

With `CREDENTIALS_DIRECTORY`, the process reads `homeview-agent-token` and
`homeview-pi-api-key`. When the corresponding MCP connector is configured,
it can read `homeview-mcp-windmill-token` or `homeview-mcp-ha-token`.
Environment-based credentials still work for local testing. The sample
Compose configuration activates no MCP connector by default. The
[private Nginx route](deploy/debian-private-nginx.conf) serves the NodeDeck
text pilot. Deployments, credential provisioning and runtime routes
follow Homelab change control.

The Fedora pilot passed three Agent tests, including a Pi transcript reopen
and independent sessions against local model fixtures. The runtime image
booted its Pi entrypoint under UID 10001 with a read-only root filesystem.
The health check returned 200 and a turn without the service token returned
401. A mocked request verified the native DeepSeek model ID, non-thinking
mode and a 3,000-token output cap.

On 2026-11-22, three synthetic turns sent through the Pi SDK to the public
DeepSeek Flash endpoint passed. A Chinese chat turn and `speak` tool took
1.77 s, a same-session follow-up took 0.45 s, and a generated temporary Live
XML card took 1.34 s including response retrieval and validation. All five
model HTTP requests returned 200. The checks used invented text and no
live tool data.

CR-20261122-006 deployed the real Pi pilot on `debian-notification` at
`127.0.0.1:4180`, on source `d93ca67f4a345fc2ab18de1d7a08e4e2230f0bc7`
and OCI image `sha256:c5d18cb328894f627c31276587a74af7e025b269e9abc7a718738bd802df8c14`.
The service passed readiness, 401 without a bearer, real DeepSeek chat
and `speak` in 1.882 s, then recalled its synthetic session after a
container restart in 0.808 s. An independent session passed in 0.597 s.
Both private JSONL files had mode 0600. The Compose project and state live
under `/opt/homelab/compose/homeview-agent` and `/opt/homelab/data/homeview-agent`.
CR-20261122-008 and A1 connected NodeDeck to this image using dedicated TLS
trust and the service bearer. The deployed Surface sends text turns with
empty provider snapshots. Chromium verified a Chinese reply and a targeted
Live XML card resolved on the initiating Surface.

CR-20261122-009 enabled the dedicated Windmill MCP credential for
`probe_http_target(target="navidrome")`. A live Pi turn used the tool and
received HTTP 200 in 6 ms. NodeDeck continues resolving its own bindings.

CR-20261122-010 activated both loopback audio endpoints on source
`c00faa83c207aeff35f216e2794a5599f9b8ee02`. The
[Debian voice overlay](deploy/debian-voice.compose.yml) joins the independent
Voice Gateway's internal network while retaining the default network for
the model and MCP. Production smoke checks returned a Mandarin transcript
and 24 kHz WAV, and real text still worked with the Gateway stopped.
The existing NodeDeck ingress serves text turns.

## Package the device demo

`npm run build:fixture` creates `dist/fixture-agent.mjs`, a standalone
artifact for the deterministic demo. The build checks that model and MCP
libraries are absent. The NodeDeck [systemd unit](deploy/homeview-agent.service)
runs the fixture release from `/opt/homeview-agent/current` using the Node
binary in the active HomeView release. It reads its local bearer token from a
systemd credential. HomeView pulls the fixture unit in as an optional dependency.

## Local model smoke test

On Fedora, a disposable CPU-only llama.cpp server running Qwen3-1.7B Q4_K_M
was tested through the real Pi SDK and the HomeView browser. With a directed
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
