# Personal Agent Console

## On a phone

Tap the model name to select a model or preset and reasoning level. The
ellipsis opens remote browser access and account tools when available. Enter
adds a newline on touch devices. Use Send to submit, or Stop with an empty
draft to cancel. A new message during generation can interrupt the reply.
Text drafts stay in session storage for this tab. Explicit logout clears them.

Tap **+** (添加图片或文件), paste or drop files onto the composer. A paste
of at least 2,000 characters or 50 lines becomes a UTF-8 text file. This
also happens when a paste would overflow the message field. The draft
stays intact. Tap a file card to preview text or **×** to remove it.
Send up to nine attachments totalling at most 20 MiB per message.
Unsent attachments stay in memory and disappear on reload.

Files and pictures appear above the message bubble. Download original files
from their cards. Ask the Agent to read text, code, CSV, PDF with a text
layer, DOCX, PPTX or XLSX in the current conversation. Other files can
be stored and downloaded but may have no readable text. Choose a vision
model for PNG, JPEG, WebP or GIF photos. Tap a sent thumbnail to enlarge it.
Attachment messages queue while a reply is in progress.

The page opens at the latest message as pictures and cards load.
Scrolling away from the end pauses automatic following. Tap the down arrow
to catch up. The page follows the visual viewport as the keyboard opens.
After the server accepts a message, locking the phone or closing the page
leaves the turn running. The Console checks for the final result on return.
A new page shows saved history and waits for outstanding requests to finish.
If a reply ends without an answer, the Console shows an interruption or
failure notice alongside the available progress and tool calls.
If connectivity failed before acceptance, check the last message before
resubmitting a task with side effects.

## QQ and background messages

The Console updates when a QQ turn finishes for the same owner. After a
delegated task, the main Agent's final answer or question appears in chat
with Markdown and the usual speech controls. Private reviews stay hidden.
The page can reconnect automatically after a service restart and catch up
on missed conversation changes without resending the prompt. After upgrading
an already open tab, reload it once to load the new client.

Opening or reconnecting the page also recovers background notifications, including
QQ alerts, from the Agent's last 200 notifications per owner. Use 加载更早对话
to see alerts from earlier conversations. The time on each 后台通知 is when
the Agent issued it. Delivery to QQ can happen later. Messages sent directly
by other bots outside the Agent are unavailable here.

## Completion notifications

In the signed Android app from version 1.1.0, use **更多 → 系统通知**
for both proactive alerts and reply completion. The native
[background connection](android-client.md#system-notifications) uses the
private Console origin. Other browsers use the Web Push flow below.

Open **更多 → 回复完成通知** and grant notification permission on the
device where you send messages. Use a secure origin with Web Push support.
On iPhone, add the Console to the Home Screen and open it there first.
Use the same switch to unsubscribe. The notification opens the Console
and contains no conversation text. It requires an active Console session
at completion. Closing the tab preserves the session. Explicit logout
revokes it. The Console rebinds an existing browser subscription on sign-in.

Serve the root files `/console-push.js`, `/manifest.json` and `/agent.svg`
alongside the Console build. Forward the request ID header on `/v1/turn`
and allow GET, POST and DELETE under `/v1/console/`. The Agent generates
a VAPID key pair on first use in the private memory directory
(`console-vapid.json`). Without persistent storage the keys last for one
process. Preserve this file across deployments. Only the public key goes
to the browser.

Push delivery is best effort. The Agent needs outbound HTTPS to the
browser's push provider. The allowed services are FCM, Mozilla Push,
Apple Web Push and Windows Push. The provider sees the Console origin as
the VAPID contact, a random delivery identifier and delivery timing. The
encrypted payload carries only that identifier. A failed delivery logs
`console_push_failed` and leaves the answer available in history.

## Diagrams

Fresh installations enable both diagram formats for Console text replies.
Upgrading preserves published Runtime settings. Read `formats.json` and
add `svg` and `mermaid` to the effective Console list through Runtime
check, submit and readback. Keep any existing overrides. Before downgrading
to a binary that predates these formats, publish a compatible list.

Ask for a diagram in natural language. For example, ask for a vertical
sequence diagram showing how a phone opens a remote tab. Ask for XML
or a plain text code block to see literal source. Tap a diagram to enlarge,
use the zoom controls or native pinch, and pan. SVG source and download
controls appear only in the enlarged view. Source and copy remain
available when the renderer cannot display a diagram.

* Use a single idea, a short text takeaway and direct labels. A 340-unit
  wide viewBox, 14-unit labels, 12-unit notes, 8-unit corners and one
  accent are good starting points. Place the main shapes first. Keep
  adjacent text clear of connectors. Use vertical layouts on phones.
* A fenced `svg` begins with a viewBox. The incremental parser accepts
  title, desc, g, rect, circle, ellipse, line, polygon, polyline, path,
  text and tspan. For fill and stroke use ink, muted, surface, line, soft,
  accent, success, warning or none. Console resolves semantic colors
  before export. Limit a diagram to 480 elements, 12 levels and 48,000
  characters. No scripts, styles, URLs, external fonts, HTML or events.
* A fenced `mermaid` supports flowcharts, sequences, state, class and ER
  diagrams through beautiful-mermaid. Avoid custom styles, directives,
  links and HTML. Layout starts at the closing fence. The worker limits
  each graph to 160 lines, 12,000 characters and six seconds. Rendered
  output is sanitized and displayed as an image. Source is always text.
* Interactive forms and controls continue to use the A2UI v1.0 catalog.

## Private browser deployment

See [Remote Browser](remote-browser.md) for choosing a client, connecting
Playwright and resuming safely after manual control. Optional
[Computer Use](computer-use.md) sends desktop images to the active vision
model through a separate private operation. Console previews stay separate.

The browser link opens the native Selkies desktop for the persistent Chrome profile.
The Agent keeps using the Playwright CDP relay. The private HTTPS origin
serves the desktop at `/browser/` and the preview API at `/v1/console/browser`. No browser
password, remote desktop login, CDP URL or additional listener is sent
to the phone. This gives Console users access to the logged-in profile.
Only enable the integration on an origin restricted to trusted devices.

The two Compose files are overlays for **different projects**. Use the
same pinned Personal Agent release image for both. The matching
[standalone browser project](https://github.com/wbw1537/My_Server/tree/main/services/agent-browser)
must already exist. Preserve its profile, environment, egress proxy and
internal network. The host needs a private socket directory. For the
standard UID mapping, install the following tmpfiles.d rule and create the
directory before starting either project.

```text
d /run/homeview-browser 0700 10001 10001 -
```

1. Add [agent-browser-console.compose.yml](../deploy/agent-browser-console.compose.yml)
   last in the standalone browser project. It runs the new relay in Chrome's
   network namespace, retaining internal CDP port 9223 and removing the
   LAN mapping on 4187. Use Compose with `!reset` support. Keep the
   existing protected CUSTOM_USER and PASSWORD in the browser project.
   Only the local relay uses them to reach Selkies on loopback port 3000.
   Keep them out of the Agent service and the client.
2. Follow [site integrations](runtime-release.md#site-integrations) to join
   the sandbox to the browser network and mount the socket read-only in
   the Agent. The Agent runs without browser UI when `HOMEVIEW_BROWSER_SOCKET`
   is unset. Legacy installations use the [browser overlay](../deploy/debian-browser-console.compose.yml).
3. On the private Console site, forward WebSocket upgrades only at
   `/browser/api/websockets`. Preserve the Origin, Cookie, Host override and
   forwarded scheme used by the Console proxy. See the
   [private Nginx site](https://github.com/wbw1537/My_Server/blob/main/services/homeview-agent/nginx/homeview-agent-private.conf).
4. Validate both projects with `docker compose config --quiet` and the site
   with `nginx -t`. Check socket access, absence of external CDP and 4187
   mappings, and a working Console session. Roll out the relay, Agent and
   site together. To revert, restore the previous site, selectors and overlays.

Use the **远程浏览器** card or **更多 → 远程浏览器** to open a new tab.
The `/browser` entry establishes the Console session and navigates to
`/browser/`. Selkies controls display size, keyboard, mouse and touch.
Use Chrome's own tabs and address bar. While connected, the desktop has
exclusive access. Existing automation connections are disconnected and the
relay blocks new attachments and previews. Close the desktop tab to resume
automation. Interrupted operations may need a retry. Site scripts and
unrelated tools continue running. Only grant access to trusted devices.
Desktop access includes the browser profile and the container desktop.

The Agent verifies the Console session and the WebSocket Origin. Static
assets and streams travel through the existing private Unix socket. The
preview API additionally requires a same-origin POST with an allowed Origin.
A live Playwright or CDP command and recent relay activity
since that command started are both required for an inline card.
History and mentions in text never trigger previews. Common password,
login, OTP, payment and embedded frames are suppressed heuristically. Sensitive content on other pages can still
appear. Previews stay in client memory for up to two minutes. Manual
control suppresses automatic previews. No frames, form input or
browser credentials enter conversation history, telemetry or model context
through this feature.
