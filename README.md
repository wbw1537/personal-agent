# HomeView Agent

An independent local service for the HomeView Surface. It accepts a versioned
turn, runs the Pi SDK, and returns text, optional speech, and optional Live XML.
The Surface owns display, XML validation, device state, and persistence.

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
- Optional Windmill reads use `HOMEVIEW_MCP_WINDMILL_URL` and
  `HOMEVIEW_MCP_WINDMILL_TOKEN`. The tool calls only
  `probe_http_target(target="navidrome")`.
- Optional HA reads use `HOMEVIEW_MCP_HA_URL`, `HOMEVIEW_MCP_HA_TOKEN`
  and `HOMEVIEW_MCP_HA_AREA`. The one enabled tool calls `GetLiveContext`
  with the operator-configured area.

The loop exposes `get_surface_state`, `present_scene`, and `speak` plus any
explicitly configured read tools. Project extensions, skills, shell tools and
ambient Pi credentials are outside this service. Session IDs maintain
bounded in-memory conversation context. Requests have a deadline and can be
cancelled by disconnecting. Concurrent requests on one session receive a
busy response.

## Protocol

`POST /v1/turn` accepts Bearer authentication and JSON with `version: 1`,
`sessionId`, `text`, `request` (`temporary` or `preview`), and bounded
`state`. The response includes `version: 1`, `text`, optional `speech`,
and optional `scene: { xml, ttlSeconds? }`. The Surface treats scene output
as untrusted and rejects unregistered bindings, commands, and malformed XML.
`GET /healthz` indicates process readiness on the loopback address.

The tests run the real Pi SDK against a local OpenAI-compatible model fixture
and the MCP SDK against a local read tool. The fixture's conversation and
tool calls require no paid provider or production credentials.

## Package the device demo

`npm run build:fixture` creates `dist/fixture-agent.mjs`, a standalone
artifact for the deterministic demo. The build checks that model and MCP
libraries are absent. The NodeDeck [systemd unit](deploy/homeview-agent.service)
runs the fixture release from `/opt/homeview-agent/current` using the Node
binary in the active HomeView release. It reads its local bearer token from a
systemd credential. HomeView pulls the fixture unit in as an optional dependency.
