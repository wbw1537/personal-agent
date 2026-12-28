# Personal Agent development

Start with [system architecture and contract ownership](ARCHITECTURE.md) and
[local setup](README.md#run). For an installed service, use the
[homelab operations index](https://github.com/wbw1537/My_Server/blob/main/OPERATIONS.md#debian-personal-agent).

For memory, prompts, episodes, compaction, sandbox or Knowledge MCP changes,
read the [memory contract](docs/memory.md). Trace the affected reads, writes,
permissions and recovery across core state, working state, Markdown Notes,
the Knowledge Graph and history. Keep the contract, [model instructions](src/memory-prompts.ts)
and relevant fixtures in sync. Check the external owner before changing a
storage or tool boundary.

For channel, identity, Runtime, model or subagent changes, read the
[design decisions and regression scenarios](docs/agent-design.md). Trace
the decision from the caller to execution and change it where it belongs.
If two paths decide the same thing, consolidate them and test both paths.
When changing a design decision, update its rationale and examples with the code.

Use `main` as the base and integration branch. Keep `codex/*` branches
short-lived. Verify the merge on origin before removing a topic branch.

The versioned Agent turn boundary is in `src/contract.ts`. Check the consuming
channel when it changes. The Agent delivers A2UI v1.0 to interactive visual surfaces. The Web Console
uses the shared [A2UI kit](packages/a2ui-kit). HomeView owns its local scenes,
Surface state, and playback. The Voice Gateway owns speech providers. Keep Pi tools explicitly
scoped and run the matching model, MCP, client or audio fixtures.
