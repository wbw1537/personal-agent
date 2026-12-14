# Personal Agent development

Start with [system architecture and contract ownership](ARCHITECTURE.md) and
[local setup](README.md#run). For an installed service, use the
[homelab operations index](https://github.com/wbw1537/My_Server/blob/main/OPERATIONS.md#debian-personal-agent).

Use `main` as the base and integration branch. Keep `codex/*` branches
short-lived. Verify the merge on origin before removing a topic branch.

The versioned Agent turn boundary is in `src/contract.ts`. Check the consuming
channel when it changes. The Agent delivers A2UI v1.0 to interactive visual surfaces. The Web Console
uses the shared [A2UI kit](packages/a2ui-kit). HomeView owns its local scenes,
Surface state, and playback. The Voice Gateway owns speech providers. Keep Pi tools explicitly
scoped and run the matching model, MCP, client or audio fixtures.
