# Remote Browser entry points

Follow the [same selection rules](remote-browser.md#shared-routing-guidance)
in both clients. Playwright handles most web interaction. Use Computer Use
for permitted interactions on sites known to have a mainland China operator.
Both clients stop at access restrictions and yield to human control.

| Entry | Playwright | Computer Use |
| --- | --- | --- |
| Personal Agent | Existing sandbox Bash with Playwright Core or CLI | Native [Pi tool](../src/computer-tool.ts) over the private browser socket |
| Fedora `remote-browser` skill | Existing `browser.cjs` over SSH, temporary context by default | `computer-use.cjs` over verified SSH to the [relay CLI](../src/computer-cli.ts) |

## Personal Agent

[Pi](../src/pi.ts) exposes the opt-in tool for authenticated foreground
chat by the default owner with an image-capable model. Console access or
trusted Runtime access supplies authority. A caller-provided principal
alone is insufficient. Background jobs, private returns and subagents
cannot use the tool. A tool call rechecks the active delivery.

The current delivery holds the frame reference. A screenshot enters the
next model input as a PNG. Pi stores a text receipt in the conversation.
Visible content goes to the model provider. Typed text and key names can
appear in stored tool arguments, so use only non-sensitive test data.
The Console continues to use its existing separate preview route.

## Fedora

See the [installed skill source](https://github.com/wbw1537/My_Server/blob/main/.agents/skills/remote-browser/SKILL.md)
for CLI instructions. `browser.cjs` and its one-call page lifetime stay
unchanged. The desktop helper requires permission to run the fixed relay
command over SSH and the matching relay image. It passes JSON on stdin.
The target container name follows the standalone Compose project.

The CLI saves a screenshot only at a new private path and returns its
dimensions and a short-lived frame reference. Supply that reference on
stdin with the next input. A busy desktop returns 75, human control 76
and an SSH failure 255. On an uncertain result, inspect before doing
anything else. Never replay a batch automatically.

## Coordination and tests

The [relay](../src/browser-relay.ts) excludes desktop actions while
external CDP clients are attached and rejects new attachments during an
active desktop request. It does not reserve a session between calls.
A newer screenshot replaces the previous one across clients. Independent
Playwright scripts still need coordination. The Fedora Playwright helper
lock only serializes other helper calls.

[Relay fixtures](../tests/computer-use.test.ts) exercise takeover, CDP
contention and stale input. The [Pi fixture](../tests/chatgpt.test.ts)
checks tool selection and screenshot retention. Before a live rollout,
exercise a non-sensitive desktop, the actual SSH target and a manual
takeover. Confirm the original Playwright connection still works after
release. See [configuration and recovery](computer-use.md#configuration-and-recovery).
