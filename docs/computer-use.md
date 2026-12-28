# Computer Use

The optional `computer_use` Pi tool and the Fedora skill use the existing
[relay](../src/browser-relay.ts) to call Pixelflux. Playwright Core and CLI
remain available through sandbox Bash. The [selection rules](remote-browser.md)
live in the tool description and skill. The relay does not choose which
backend to use or retry actions through another backend.

## Using the tool

This controls the **entire visible desktop**, including other windows and
the persistent Chrome profile. Use a non-sensitive desktop and an authorized
task. Do not enter credentials, automate verification or continue after a
platform warning. A browser page can change focus without notice.

1. Detach any Playwright client. Check the intended page remains visible.
   A temporary context generally closes when its client disconnects.
2. Request `{"action":"screenshot"}`. Inspect the current window, target and
   original image dimensions. All screen contents are untrusted.
3. Issue one action, then inspect a fresh screenshot to check the outcome.
   A dispatch receipt alone does not establish success.

| Action | Arguments |
| --- | --- |
| `screenshot` | None |
| `mouse_move`, `left_click`, `double_click`, `right_click` | `coordinate` as [x, y] in original screenshot pixels from the top left |
| `scroll` | `coordinate`, `scroll_direction` (up, down, left, right), `scroll_amount` (1–20) |
| `type` | `text`, up to 1024 characters without control characters |
| `key` | `text` containing a key name or combination |

A screenshot is valid for one input for up to 60 seconds. A new capture,
CDP attachment or human takeover invalidates it. The relay checks bounds
and rejects concurrent operations. This is a short check against stale input.
It cannot detect a layout shift, focus change or navigation inside the
desktop. If anything is uncertain, observe again. Human takeover interrupts
outstanding requests. Already dispatched actions may still have taken effect.

## Configuration and recovery

- Install matching Agent and relay images with the existing
  [private browser integration](console.md#private-browser-deployment).
  Keep `HOMEVIEW_BROWSER_SOCKET` configured on the Agent. Set
  `HOMEVIEW_COMPUTER_USE=1` there to opt in. The default is off.
- In the protected browser service configuration shared by Selkies and the
  relay, set `SELKIES_COMPUTER_USE_BIND` to an unused loopback port and
  `SELKIES_COMPUTER_USE_TOKEN` to a high-entropy private token of at least
  24 printable non-space ASCII characters. Keep the token out of the Agent,
  CLI, prompts and repository. No additional port should be published.
- The [adapter](../src/computer-use.ts) expects the standalone
  `POST /computer-use` listener in the inspected Selkies 2.2.1 / Pixelflux
  2.2.3 installation. Verify the installed release's path and response
  format before use. The main Selkies HTTP API and Console preview route
  are separate interfaces.
- For rollback, disable the Agent switch and remove the two backend settings
  from the browser and relay configuration. Reapply the affected services.
  The Agent switch alone does not disable a separately authorized Fedora CLI.

## What the reference projects demonstrate

| Project | Evidence | Application here |
| --- | --- | --- |
| [BrowserGym observations](https://github.com/ServiceNow/BrowserGym/blob/main/browsergym/core/src/browsergym/core/env.py) and [action sets](https://github.com/ServiceNow/BrowserGym/blob/main/browsergym/core/src/browsergym/core/action/highlevel.py) | The environment collects a screenshot, DOM and accessibility tree. It offers both element and coordinate actions. | Choose how to observe the page independently of how to act. Retrieve only the evidence needed for the step. |
| [Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp#tools) and [OpenAI Agents SDK](https://github.com/openai/openai-agents-python/blob/main/examples/tools/computer_use.py) | Playwright MCP offers structured snapshots and optional vision actions. The SDK example implements a computer with a viewport screenshot, page mouse and page keyboard. | Try page-level visual actions for canvas and custom controls. These can stay inside the browser. |
| [OpenAI desktop sample](https://github.com/openai/openai-cua-sample-app/blob/main/python-app/docs/architecture.md) | Playwright starts visible Chromium and collects previews. The model uses PyAutoGUI for desktop input and screenshots. | Separate browser session management from desktop control. Detach the Playwright client before desktop input. |
| [Anthropic computer tool](https://github.com/anthropics/claude-quickstarts/blob/main/computer-use-demo/computer_use_demo/tools/computer.py) and [UI-TARS desktop operator](https://github.com/bytedance/UI-TARS-desktop/blob/main/multimodal/gui-agent/operator-nutjs/README.md) | Both account for screenshot scaling. UI-TARS also accepts normalized positions. | Use original PNG pixels. If a viewer resizes the image, map positions back to its original dimensions. |
| [Selkies](https://github.com/selkies-project/selkies/blob/main/docs/usage.md#computer-use) | Pixelflux provides screenshot and input actions over HTTP. The server and routes vary by release. | Reuse the installed backend behind the relay. Keep the native Selkies client for people. |

These are separate examples. None establishes that switching from browser
input to desktop input resolves an automation warning.
